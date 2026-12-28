/*
 * Trellis public gardens core — P2 (board #617 Phase 2, #720).
 *
 * Pure service logic shared by the gardens Lambda handler and
 * tests/gardens-backend.test.cjs. No AWS SDK imports: persistence
 * goes through an injected store (DynamoDB in the handler, an
 * in-memory fake in tests), so every authz/moderation rule below
 * is exercised headlessly against the same code that ships.
 *
 * Publish is a COPY, never a view into private data: the client
 * sends a space snapshot, this module whitelists public-safe
 * fields into PublicGarden/PublicNote/PublicEdge/SearchToken
 * records, and guests only ever read those copies through the
 * browse/search/get custom queries. ownerId/spaceId live on the
 * internal garden record for ownership/moderation checks and are
 * stripped from every guest/owner projection (admin projection
 * is the one exception, behind the Admins group).
 *
 * Status machine: published -> hidden-auto (3 distinct reports)
 * or hidden-admin (admin hide / publisher ban); only an admin
 * restore returns a garden to published, and restore clears the
 * report rows so a restored garden is not one report from
 * re-hiding. Re-publishing a hidden garden updates its snapshot
 * but never unhides it (moderation evasion), including a hide
 * or ban that lands mid-republish: the final write is
 * conditioned on the status/updatedAt it re-read (retrying on
 * a concurrent change) and preserves the current moderation
 * status, and moderation transitions update only
 * status/browseKey/updatedAt so they never revert a concurrent
 * republish's manifest. A leftover
 * 'publishing' claim (crashed first publish) completes to
 * 'published' on the owner's retry. Unpublish deletes
 * the public records only; the private space is untouched.
 * A publisher ban hides every published garden the owner has,
 * not only the named one. SearchToken cleanup survives a
 * crash mid-republish: the incoming postings not already in
 * the row's manifest are stored as pendingTokenDeltaJson
 * before replaceTokens runs, so a
 * retry (or unpublish) deletes the crashed attempt's postings
 * as well as the committed manifest's, and search only counts
 * postings listed in the garden's committed manifest, so an
 * orphaned posting row is never searchable. A retry first
 * pre-deletes the prior attempt's pending-only postings that
 * neither the committed manifest nor the new snapshot keeps,
 * before overwriting the pending delta, so a second crash
 * after that store cannot orphan the first attempt's rows.
 */

import { createHash } from 'node:crypto';
import { codedError } from './ops-core.mjs';

export const MAX_GARDENS_PER_ACCOUNT = 10;
export const MAX_PUBLISHES_PER_DAY = 20;
export const MAX_REPORTS_PER_DAY = 20;
export const REPORT_AUTO_HIDE_AT = 3;
export const MAX_SNAPSHOT_BYTES = 512 * 1024;
export const MAX_GARDEN_NOTES = 500;
export const MAX_GARDEN_EDGES = 2000;
export const MAX_NOTE_TITLE = 1000;
export const MAX_NOTE_BODY = 20000;
export const MAX_TIE_NOTE = 1000;
export const MAX_GARDEN_TITLE = 120;
export const MAX_BLURB = 500;
export const MAX_DISPLAY_NAME = 60;
export const MAX_TAGS = 10;
export const MAX_POSTINGS_PER_GARDEN = 3000;
// tokenPostingsJson rides on the PublicGarden row, so its byte
// size is bounded well under DynamoDB's 400KiB item limit (the
// rest of the row is ~2KiB of capped meta): postings past the
// bound are dropped lowest-signal-first, never written, so the
// manifest always matches the SearchToken rows that exist.
export const MAX_TOKEN_MANIFEST_BYTES = 256 * 1024;
// The pending delta (incoming postings not in the row's current
// manifest, stored before replaceTokens for crash cleanup)
// rides on the same garden row as the committed manifest, so
// it gets its own smaller budget: 256KiB manifest + 96KiB
// delta + ~2KiB of capped meta stays under DynamoDB's 400KiB
// item limit. Postings past the delta budget are trimmed
// lowest-signal-first, never written, so every written posting
// is always named by the committed manifest or the delta.
export const MAX_PENDING_TOKEN_DELTA_BYTES = 96 * 1024;
export const MAX_POSTINGS_PER_TOKEN = 200;
export const MAX_SEARCH_RESULTS = 50;
export const MAX_BROWSE_RESULTS = 50;
export const MAX_QUERY_TOKENS = 8;
// Derived edge ids (JSON tuple [kind, fromId, toId], board
// #751) are the PublicEdge sort
// key; DynamoDB caps sort keys at 1024 UTF-8 bytes, and two
// 200-char multibyte note ids can exceed that, so the bound is
// validated in sanitizeSnapshot, before any publish writes.
export const MAX_EDGE_KEY_BYTES = 1024;

const NOTE_COLORS = ['leaf', 'dew', 'petal', 'butter', 'lilac', 'clay'];
const REPORT_REASONS = ['spam', 'abuse', 'copyright', 'other'];
const RESERVED_SLUGS = new Set([
  'admin', 'api', 'browse', 'search', 'garden', 'gardens', 'trellis',
  'support', 'www', 'new', 'edit', 'login', 'signup', 'help', 'about',
]);

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'if',
  'in', 'into', 'is', 'it', 'its', 'of', 'on', 'or', 'so', 'that',
  'the', 'their', 'then', 'there', 'these', 'they', 'this', 'to',
  'was', 'will', 'with', 'you', 'your',
]);

function isString(v, max) {
  return typeof v === 'string' && v.length <= max;
}

export function validateSlug(slug) {
  if (
    typeof slug !== 'string' ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(slug) ||
    slug.includes('--')
  ) {
    throw codedError(
      'BAD_REQUEST',
      'slug must be 3-63 chars of lowercase letters, digits and single hyphens'
    );
  }
  if (RESERVED_SLUGS.has(slug)) {
    throw codedError('BAD_REQUEST', 'slug is reserved');
  }
  return slug;
}

export function normalizeTags(tags) {
  if (tags === undefined || tags === null) return [];
  if (!Array.isArray(tags) || tags.length > MAX_TAGS) {
    throw codedError('BAD_REQUEST', 'tags must be an array of at most ' + MAX_TAGS);
  }
  const out = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') {
      throw codedError('BAD_REQUEST', 'each tag must be a string');
    }
    const tag = raw.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(tag)) {
      throw codedError('BAD_REQUEST', 'tag "' + raw + '" is not a valid tag');
    }
    if (!out.includes(tag)) out.push(tag);
  }
  return out;
}

function validatePublishMeta({ title, blurb, displayName }) {
  if (!isString(title, MAX_GARDEN_TITLE) || !title.trim()) {
    throw codedError('BAD_REQUEST', 'title is required (max ' + MAX_GARDEN_TITLE + ' chars)');
  }
  const cleanBlurb = blurb === undefined || blurb === null ? '' : blurb;
  if (!isString(cleanBlurb, MAX_BLURB)) {
    throw codedError('BAD_REQUEST', 'blurb is at most ' + MAX_BLURB + ' chars');
  }
  if (!isString(displayName, MAX_DISPLAY_NAME) || !displayName.trim()) {
    throw codedError('BAD_REQUEST', 'displayName is required (max ' + MAX_DISPLAY_NAME + ' chars)');
  }
  // Display name only, never an email address or link (board #617):
  // public pages must not carry the owner's email.
  if (displayName.includes('@') || /https?:\/\//i.test(displayName)) {
    throw codedError('BAD_REQUEST', 'displayName must not be an email address or URL');
  }
  return {
    title: title.trim(),
    blurb: cleanBlurb.trim(),
    displayName: displayName.trim(),
  };
}

function entriesOf(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return Object.values(value);
  return null;
}

/*
 * Whitelist-copy a client space snapshot (contract v1 shape:
 * notes/links as maps or arrays) into public-safe note/edge
 * records. Anything not named here — owner ids, emails, device
 * ids, tombstones, timestamps, unknown extras — cannot reach
 * the public tables because it is never copied.
 */
export function sanitizeSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw codedError('BAD_REQUEST', 'snapshot must be a space object');
  }
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot)).length;
  if (bytes > MAX_SNAPSHOT_BYTES) {
    throw codedError('BAD_REQUEST', 'snapshot exceeds ' + MAX_SNAPSHOT_BYTES + ' bytes');
  }
  const rawNotes = entriesOf(snapshot.notes);
  if (!rawNotes || rawNotes.length === 0) {
    throw codedError('BAD_REQUEST', 'snapshot must contain at least one note');
  }
  if (rawNotes.length > MAX_GARDEN_NOTES) {
    throw codedError('BAD_REQUEST', 'a garden holds at most ' + MAX_GARDEN_NOTES + ' notes');
  }
  const notes = [];
  const noteIds = new Set();
  for (const raw of rawNotes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw codedError('BAD_REQUEST', 'each snapshot note must be an object');
    }
    if (!isString(raw.id, 200) || !raw.id) {
      throw codedError('BAD_REQUEST', 'each snapshot note needs an id');
    }
    if (noteIds.has(raw.id)) {
      throw codedError('BAD_REQUEST', 'duplicate note id in snapshot: ' + raw.id);
    }
    noteIds.add(raw.id);
    const title = raw.title === undefined ? '' : raw.title;
    const body = raw.body === undefined ? '' : raw.body;
    if (!isString(title, MAX_NOTE_TITLE)) {
      throw codedError('BAD_REQUEST', 'note title exceeds ' + MAX_NOTE_TITLE + ' chars');
    }
    if (!isString(body, MAX_NOTE_BODY)) {
      throw codedError('BAD_REQUEST', 'note body exceeds ' + MAX_NOTE_BODY + ' chars for publishing');
    }
    notes.push({
      id: raw.id,
      title,
      body,
      x: Number.isFinite(raw.x) ? raw.x : 0,
      y: Number.isFinite(raw.y) ? raw.y : 0,
      color: NOTE_COLORS.includes(raw.color) ? raw.color : null,
      pinned: raw.pinned === true,
      collapsed: raw.collapsed === true,
    });
  }
  const rawLinks = entriesOf(snapshot.links ?? snapshot.edges) || [];
  if (rawLinks.length > MAX_GARDEN_EDGES) {
    throw codedError('BAD_REQUEST', 'a garden holds at most ' + MAX_GARDEN_EDGES + ' edges');
  }
  const edges = [];
  const edgeKeys = new Set();
  for (const raw of rawLinks) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw codedError('BAD_REQUEST', 'each snapshot link must be an object');
    }
    if (raw.kind !== 'branch' && raw.kind !== 'opposition') {
      throw codedError('BAD_REQUEST', 'link kind must be branch or opposition');
    }
    if (!noteIds.has(raw.fromId) || !noteIds.has(raw.toId) || raw.fromId === raw.toId) {
      throw codedError('BAD_REQUEST', 'link endpoints must be distinct notes in the snapshot');
    }
    const tieNote = raw.tieNote === undefined ? '' : raw.tieNote;
    if (!isString(tieNote, MAX_TIE_NOTE)) {
      throw codedError('BAD_REQUEST', 'tieNote exceeds ' + MAX_TIE_NOTE + ' chars');
    }
    // Opposition endpoints are undirected: store sorted so the
    // same tie cannot be published twice in mirror image.
    let { fromId, toId } = raw;
    if (raw.kind === 'opposition' && fromId > toId) [fromId, toId] = [toId, fromId];
    // The stored edgeId is the JSON tuple itself, not
    // kind:fromId:toId: note ids may contain colons, so the
    // colon-joined form collides (a:b->c vs a->b:c) and would
    // submit duplicate DynamoDB sort keys in one batch.
    // Nothing parses edgeId back apart (fromId/toId are stored
    // as their own fields), and replaceEdges deletes rows
    // whose key is not in the new set, so pre-existing
    // colon-form rows are replaced on the next publish.
    const edgeId = JSON.stringify([raw.kind, fromId, toId]);
    if (edgeKeys.has(edgeId)) continue;
    edgeKeys.add(edgeId);
    if (new TextEncoder().encode(edgeId).length > MAX_EDGE_KEY_BYTES) {
      throw codedError(
        'BAD_REQUEST',
        'derived edge key exceeds ' + MAX_EDGE_KEY_BYTES + ' UTF-8 bytes'
      );
    }
    edges.push({
      id: edgeId,
      kind: raw.kind,
      fromId,
      toId,
      tieNote,
    });
  }
  return {
    notes,
    edges,
    rootId: noteIds.has(snapshot.rootId) ? snapshot.rootId : null,
  };
}

/*
 * Blocklist: terms are operator-configured (GARDEN_BLOCKLIST env
 * in the handler), matched case-insensitively on word boundaries
 * for single words and as substrings for phrases. The error never
 * names the matched term.
 */
export function checkBlocklist(texts, blocklist) {
  const terms = (blocklist || [])
    .map((t) => String(t).trim().toLowerCase())
    .filter(Boolean);
  if (!terms.length) return;
  const haystack = texts.join('\n').toLowerCase();
  for (const term of terms) {
    const hit = /^[a-z0-9]+$/.test(term)
      ? new RegExp('\\b' + term + '\\b').test(haystack)
      : haystack.includes(term);
    if (hit) {
      throw codedError('BLOCKED_CONTENT', 'garden content contains a blocked term');
    }
  }
}

export function tokenize(text) {
  if (typeof text !== 'string') return [];
  const tokens = [];
  const seen = new Set();
  for (const match of text.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    const token = match[0];
    if (token.length < 2 || token.length > 32 || STOPWORDS.has(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

/*
 * SearchToken postings for one garden, highest-signal fields
 * first so the per-garden cap drops body tokens before titles.
 * postingKey is the SearchToken sort key: gardenId#field#noteId.
 */
export function buildPostings(garden, notes) {
  const postings = [];
  const seen = new Set();
  function add(text, field, noteId, weight) {
    for (const token of tokenize(text)) {
      const postingKey = garden.id + '#' + field + '#' + (noteId || '');
      const dedupe = token + '|' + postingKey;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      postings.push({ token, postingKey, gardenId: garden.id, noteId: noteId || '', field, weight });
      if (postings.length >= MAX_POSTINGS_PER_GARDEN) return;
    }
  }
  add(garden.title, 'title', '', 10);
  for (const tag of garden.tags || []) add(tag, 'tag', '', 8);
  add(garden.blurb, 'blurb', '', 3);
  add(garden.displayName, 'displayName', '', 2);
  for (const note of notes) {
    add(note.title, 'noteTitle', note.id, 5);
    if (postings.length >= MAX_POSTINGS_PER_GARDEN) break;
  }
  for (const note of notes) {
    add(note.body, 'noteBody', note.id, 1);
    if (postings.length >= MAX_POSTINGS_PER_GARDEN) break;
  }
  return postings.slice(0, MAX_POSTINGS_PER_GARDEN);
}

/*
 * Trim postings (buildPostings order is highest-signal first, so
 * trimming from the tail drops body tokens before titles) until
 * the serialized {token, postingKey} manifest fits maxBytes.
 * Long note ids make postingKeys long, so the count cap alone
 * cannot keep the garden row under DynamoDB's item limit.
 */
export function boundPostingsByManifestBytes(postings, maxBytes) {
  return boundPostingsForPublish(postings, maxBytes, new Set(), Infinity).kept;
}

/*
 * Publish-time bound: keep postings (highest-signal first)
 * while both the committed manifest and the pending delta —
 * kept postings whose key is not in baseKeys, the manifest
 * currently on the garden row — fit their byte budgets. A
 * posting that fits the manifest but not the delta is skipped
 * (a later, shorter entry may still fit); postings already in
 * the base manifest cost no delta bytes. Returns the kept
 * postings and the delta entries to store as pending.
 */
export function boundPostingsForPublish(postings, maxBytes, baseKeys, pendingMaxBytes) {
  const encoder = new TextEncoder();
  const kept = [];
  const pending = [];
  let bytes = 2; // '[' + ']'
  let pendingBytes = 2;
  for (const posting of postings) {
    const entry = { token: posting.token, postingKey: posting.postingKey };
    const entryBytes = encoder.encode(JSON.stringify(entry)).length;
    const manifestCost = entryBytes + (kept.length ? 1 : 0); // comma
    if (bytes + manifestCost > maxBytes) break;
    const isDelta = !baseKeys.has(posting.token + '|' + posting.postingKey);
    const pendingCost = isDelta ? entryBytes + (pending.length ? 1 : 0) : 0;
    if (pendingBytes + pendingCost > pendingMaxBytes) continue;
    bytes += manifestCost;
    pendingBytes += pendingCost;
    kept.push(posting);
    if (isDelta) pending.push(entry);
  }
  return { kept, pending };
}

/*
 * Rank search candidates from per-token posting lists: a garden
 * must match every query token (intersection, board #617), score
 * is the summed field weights with each token's contribution
 * capped so keyword stuffing one term cannot dominate.
 */
export function rankSearch(perTokenPostings) {
  const byGarden = new Map();
  perTokenPostings.forEach((postings, tokenIndex) => {
    const perGarden = new Map();
    for (const posting of postings.slice(0, MAX_POSTINGS_PER_TOKEN)) {
      let entry = perGarden.get(posting.gardenId);
      if (!entry) {
        entry = { score: 0, matchedNoteIds: new Set() };
        perGarden.set(posting.gardenId, entry);
      }
      entry.score += posting.weight;
      if (posting.noteId) entry.matchedNoteIds.add(posting.noteId);
    }
    for (const [gardenId, entry] of perGarden) {
      let total = byGarden.get(gardenId);
      if (!total) {
        total = { gardenId, score: 0, tokensMatched: 0, matchedNoteIds: new Set() };
        byGarden.set(gardenId, total);
      }
      total.score += Math.min(entry.score, 25);
      total.tokensMatched += 1;
      for (const id of entry.matchedNoteIds) total.matchedNoteIds.add(id);
      void tokenIndex;
    }
  });
  return [...byGarden.values()]
    .filter((entry) => entry.tokensMatched === perTokenPostings.length)
    .sort((a, b) => b.score - a.score);
}

export function publicGarden(garden) {
  return {
    id: garden.id,
    slug: garden.slug,
    title: garden.title,
    blurb: garden.blurb,
    tags: garden.tags || [],
    displayName: garden.displayName,
    rootId: garden.rootId || null,
    noteCount: garden.noteCount,
    edgeCount: garden.edgeCount,
    publishedSeq: garden.publishedSeq,
    publishedAt: garden.publishedAt,
    updatedAt: garden.updatedAt,
    status: garden.status,
  };
}

function clampLimit(limit, fallback, max) {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return fallback;
  return Math.min(Math.floor(limit), max);
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

// AppSync reports identity.sourceIp as an array for
// identity-pool IAM (guest) requests; only the last entry is
// the observed peer (earlier entries can be client-controlled
// forwarded-for values). The handler normalizes before calling
// in, and this repeats it so a raw array can never reach
// sha256 (which throws on non-strings) or mint a reporter
// identity from a spoofable earlier entry. Missing/empty/
// non-string is '' — one shared bucket.
function normalizeCallerIp(ip) {
  const last = Array.isArray(ip) ? ip[ip.length - 1] : ip;
  return typeof last === 'string' ? last : '';
}

// Token manifest fields are JSON arrays of {token, postingKey}.
// A malformed/absent manifest reads as empty rather than
// crashing publish/unpublish/search cleanup paths.
function parsePostings(json) {
  try {
    const parsed = JSON.parse(json || '[]');
    return Array.isArray(parsed)
      ? parsed.filter((p) => p && typeof p.token === 'string' && typeof p.postingKey === 'string')
      : [];
  } catch {
    return [];
  }
}

// Union of posting lists, deduped by SearchToken key: a batch
// delete carrying the same key twice is a DynamoDB validation
// error, and committed/pending manifests overlap by design.
function unionPostings(...lists) {
  const byKey = new Map();
  for (const list of lists) {
    for (const posting of list) {
      byKey.set(posting.token + '|' + posting.postingKey, posting);
    }
  }
  return [...byKey.values()];
}

function isAdmin(caller) {
  return Boolean(caller && Array.isArray(caller.groups) && caller.groups.includes('Admins'));
}

function requireAdmin(caller) {
  if (!isAdmin(caller)) {
    throw codedError('FORBIDDEN', 'admin group required');
  }
}

/*
 * Store interface (all async):
 *   getGarden(id), createGarden(garden) -> bool claimed,
 *   putGardenIfUnchanged(garden, expected) -> bool written
 *     (conditional on expected ownerId/status/updatedAt),
 *   updateGardenStatus(id, status, updatedAt, expectedStatus?)
 *     -> bool updated (touches only status/browseKey/updatedAt;
 *     expectedStatus, when given, must still match),
 *   updateGardenPendingTokens(id, pendingJson) -> bool updated
 *     (field-only pendingTokenDeltaJson; row must exist),
 *   deleteGarden(id),
 *   listPublished(limit), listByOwner(ownerId),
 *   listAllGardens(limit, startKey?) -> { items, nextKey }
 *     (one scan page; nextKey null when the scan is done),
 *   replaceNotes(gardenId, notes), listNotes(gardenId), deleteNotes(gardenId),
 *   replaceEdges(gardenId, edges), listEdges(gardenId), deleteEdges(gardenId),
 *   replaceTokens(gardenId, postings, oldPostings), deleteTokens(postings),
 *   queryToken(token, limit),
 *   addReport(report) -> bool created, listReports(gardenId),
 *   deleteReports(gardenId), countReportsByReporter(reporterKey, sinceIso),
 *   incrementPublishQuota(ownerId, day, limit) -> bool allowed,
 *   isBanned(ownerId), setBanned(ownerId, banned)
 * getSpace(spaceId) / getHeadSeq(spaceId) read the private P1
 * tables for the ownership check and publishedSeq stamp only.
 */
export function createGardenService({ store, getSpace, getHeadSeq, now, blocklist, quotas }) {
  const limits = Object.assign(
    {
      gardensPerAccount: MAX_GARDENS_PER_ACCOUNT,
      publishesPerDay: MAX_PUBLISHES_PER_DAY,
      reportsPerDay: MAX_REPORTS_PER_DAY,
      autoHideAt: REPORT_AUTO_HIDE_AT,
    },
    quotas || {}
  );
  const clock = now || (() => new Date());

  async function publishGarden(caller, args) {
    if (!caller || !caller.userId) {
      throw codedError('FORBIDDEN', 'sign-in required to publish');
    }
    if (!caller.emailVerified) {
      throw codedError('FORBIDDEN', 'a verified email address is required to publish');
    }
    if (await store.isBanned(caller.userId)) {
      throw codedError('FORBIDDEN', 'this account may not publish gardens');
    }
    const slug = validateSlug(args.slug);
    const meta = validatePublishMeta(args);
    const tags = normalizeTags(args.tags);
    if (typeof args.spaceId !== 'string' || !args.spaceId) {
      throw codedError('BAD_REQUEST', 'spaceId is required');
    }
    // Ownership is checked against the private Space row (owner =
    // Cognito sub); the snapshot itself is client-supplied copy
    // material, so a caller can only ever publish under a space
    // they own, and only whitelisted fields leave this function.
    const space = await getSpace(args.spaceId);
    if (!space || (space.owner !== caller.userId && space.ownerId !== caller.userId)) {
      throw codedError('FORBIDDEN', 'caller does not own this space');
    }
    const snapshot = sanitizeSnapshot(args.snapshot);
    checkBlocklist(
      [
        meta.title, meta.blurb, meta.displayName, tags.join(' '),
        ...snapshot.notes.flatMap((n) => [n.title, n.body]),
        ...snapshot.edges.map((e) => e.tieNote),
      ],
      blocklist
    );
    const existing = await store.getGarden(slug);
    if (existing && existing.ownerId !== caller.userId) {
      throw codedError('SLUG_TAKEN', 'slug is already in use');
    }
    if (!existing) {
      const mine = await store.listByOwner(caller.userId);
      if (mine.length >= limits.gardensPerAccount) {
        throw codedError(
          'QUOTA',
          'at most ' + limits.gardensPerAccount + ' published gardens per account'
        );
      }
    }
    const at = clock();
    const publishedSeq = await getHeadSeq(args.spaceId);
    const garden = {
      id: slug,
      slug,
      spaceId: args.spaceId,
      ownerId: caller.userId,
      title: meta.title,
      blurb: meta.blurb,
      displayName: meta.displayName,
      tags,
      rootId: snapshot.rootId,
      noteCount: snapshot.notes.length,
      edgeCount: snapshot.edges.length,
      publishedSeq,
      publishedAt: existing ? existing.publishedAt : at.toISOString(),
      updatedAt: at.toISOString(),
      // Re-publish never unhides: moderation state survives. A
      // leftover 'publishing' claim (crashed first publish) is
      // not moderation: a successful retry publishes it.
      status:
        existing && existing.status !== 'publishing' ? existing.status : 'published',
      browseKey:
        existing && existing.status !== 'published' && existing.status !== 'publishing'
          ? 'hidden'
          : 'published',
      tokenPostingsJson: '[]',
      // Cleared in the same final put that commits the new
      // manifest: pending only ever names an in-flight attempt.
      pendingTokenDeltaJson: '[]',
    };
    // Cleanup set is the committed manifest plus any pending
    // delta a crashed attempt left behind: its postings may
    // already be written even though the garden row never
    // committed them, and the old manifest alone would orphan
    // every posting the crashed snapshot added.
    const committedPostings = existing ? parsePostings(existing.tokenPostingsJson) : [];
    const priorPendingPostings = existing
      ? parsePostings(existing.pendingTokenDeltaJson)
      : [];
    const oldPostings = existing
      ? unionPostings(committedPostings, priorPendingPostings)
      : [];
    // The pending delta stored before replaceTokens is measured
    // against the manifest the row will hold at that moment:
    // the committed manifest on a republish, or this attempt's
    // own manifest on a first publish (the claim row below
    // already carries it, so the delta is empty). Bound the
    // kept postings by both budgets so the row never exceeds
    // DynamoDB's item limit mid-publish.
    const baseKeys = new Set(
      committedPostings.map((p) => p.token + '|' + p.postingKey)
    );
    const bounded = boundPostingsForPublish(
      buildPostings(garden, snapshot.notes),
      MAX_TOKEN_MANIFEST_BYTES,
      existing ? baseKeys : new Set(),
      existing ? MAX_PENDING_TOKEN_DELTA_BYTES : Infinity
    );
    const postings = bounded.kept;
    // Prior pending-only postings this attempt does not keep:
    // named by neither the committed manifest (which survives
    // until the final put) nor the new pending delta (kept
    // postings outside the committed manifest), so overwriting
    // pendingTokenDeltaJson would drop the only durable record
    // of them. They are pre-deleted below, before that store.
    const keptKeys = new Set(postings.map((p) => p.token + '|' + p.postingKey));
    const stalePriorPending = priorPendingPostings.filter((p) => {
      const key = p.token + '|' + p.postingKey;
      return !baseKeys.has(key) && !keptKeys.has(key);
    });
    garden.tokenPostingsJson = JSON.stringify(
      postings.map((p) => ({ token: p.token, postingKey: p.postingKey }))
    );
    const pendingDeltaJson = existing ? JSON.stringify(bounded.pending) : '[]';
    if (!existing) {
      // Claim the slug conditionally before writing the copy: two
      // owners racing for one slug cannot both pass the existence
      // check above and overwrite each other. The claim row is
      // hidden ('publishing') until the final put below; a crash
      // mid-publish leaves a hidden row the owner completes by
      // re-publishing, never a half-visible garden.
      const claimed = await store.createGarden(
        Object.assign({}, garden, { status: 'publishing', browseKey: 'hidden' })
      );
      if (!claimed) throw codedError('SLUG_TAKEN', 'slug is already in use');
    }
    const day = at.toISOString().slice(0, 10);
    if (!(await store.incrementPublishQuota(caller.userId, day, limits.publishesPerDay))) {
      if (!existing) await store.deleteGarden(slug);
      throw codedError('QUOTA', 'publish limit reached for today');
    }
    // Snapshot records first, garden record last: browse/search
    // only surface the garden once its copy is complete, and the
    // garden row is the commit point for updatedAt/publishedSeq.
    await store.replaceNotes(slug, snapshot.notes);
    await store.replaceEdges(slug, snapshot.edges);
    // Pre-delete the prior attempt's stale pending-only
    // postings before overwriting its delta: a crash after the
    // store below but before replaceTokens deletes the
    // committed+pending union would otherwise orphan them
    // (unsearchable via manifest reconciliation, but never
    // deleted by a later retry/unpublish). A crash or failure
    // during this delete leaves the old delta on the row, so
    // the retry/unpublish cleanup still names every row that
    // may exist; deleting an already-deleted key is a no-op.
    // These postings are outside the committed manifest, so
    // removing them cannot change what search returns.
    if (stalePriorPending.length) {
      await store.deleteTokens(stalePriorPending);
    }
    // Persist this attempt's pending delta before touching
    // SearchToken rows (field-only, so a moderation transition
    // that landed during the copy is untouched; a row deleted
    // mid-publish fails here instead of collecting token rows).
    // A crash after replaceTokens then leaves the delta behind
    // for the retry/unpublish cleanup above, instead of
    // orphaning this snapshot's postings.
    const pendingStored = await store.updateGardenPendingTokens(
      slug, pendingDeltaJson
    );
    if (!pendingStored) {
      throw codedError('CONFLICT', 'garden changed during publish; retry');
    }
    await store.replaceTokens(slug, postings, oldPostings);
    // Preserve current moderation state at the final write: an
    // admin hide, report auto-hide or publisher ban that landed
    // while the snapshot copy was being replaced must not be
    // overwritten back to 'published' by the status captured
    // before those writes. The put is conditioned on the
    // status/updatedAt just re-read, so a moderation change
    // landing between that re-read and the put fails the
    // condition instead of being overwritten; retrying re-reads
    // and preserves the new status. A 'publishing' claim row
    // completes to 'published'; a row deleted mid-publish
    // (concurrent unpublish) is not resurrected.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await store.getGarden(slug);
      if (!current || current.ownerId !== caller.userId) {
        throw codedError('CONFLICT', 'garden changed during publish; retry');
      }
      garden.status =
        current.status === 'publishing' ? 'published' : current.status;
      if (garden.status === 'published' && (await store.isBanned(caller.userId))) {
        // Ban landed during the copy (its hide only applies to a
        // row that was already published when the ban was set).
        garden.status = 'hidden-admin';
      }
      garden.browseKey = garden.status === 'published' ? 'published' : 'hidden';
      if (await store.putGardenIfUnchanged(garden, current)) {
        if (garden.status === 'published' && (await store.isBanned(caller.userId))) {
          // Ban flag landed after the check above but its hide
          // saw a not-yet-published row and skipped: hide now,
          // touching only the moderation fields. If a concurrent
          // transition already changed the status, it wins.
          const hidden = await store.updateGardenStatus(
            slug, 'hidden-admin', clock().toISOString(), 'published'
          );
          if (hidden) {
            garden.status = 'hidden-admin';
            garden.browseKey = 'hidden';
          }
        }
        return publicGarden(garden);
      }
    }
    throw codedError('CONFLICT', 'garden changed during publish; retry');
  }

  async function unpublishGarden(caller, { slug }) {
    validateSlug(slug);
    const garden = await store.getGarden(slug);
    if (!garden) throw codedError('NOT_FOUND', 'no such garden');
    if (!caller || (garden.ownerId !== caller.userId && !isAdmin(caller))) {
      throw codedError('FORBIDDEN', 'only the owner or an admin may unpublish');
    }
    // Non-public first, children second: a field-only status
    // transition takes the garden out of browse/search/get
    // before any snapshot record is deleted, so a mid-delete
    // failure never leaves a published garden with an
    // incomplete snapshot guest-visible. The row (with its
    // token manifest) survives the failure in 'unpublishing',
    // and a retry re-runs this same sequence to completion;
    // re-publish preserves the non-public status meanwhile.
    // Public records only; the private space/op log is untouched.
    const hidden = await store.updateGardenStatus(
      slug, 'unpublishing', clock().toISOString()
    );
    if (!hidden) throw codedError('NOT_FOUND', 'no such garden');
    await store.deleteNotes(slug);
    await store.deleteEdges(slug);
    // Committed plus pending delta: a crashed republish's
    // postings are deleted too, not left searchable after
    // unpublish.
    await store.deleteTokens(
      unionPostings(
        parsePostings(garden.tokenPostingsJson),
        parsePostings(garden.pendingTokenDeltaJson)
      )
    );
    await store.deleteReports(slug);
    await store.deleteGarden(slug);
    return { slug, deleted: true };
  }

  async function browseGardens({ tag, limit } = {}) {
    const wanted = tag ? normalizeTags([tag])[0] : null;
    const candidates = await store.listPublished(200);
    // The browse GSI is eventually consistent: a stale index row
    // can still surface a garden that was just hidden or
    // unpublished. Recheck every candidate against the current
    // garden row (mirroring searchGardens) and project the
    // current row, never the stale summary.
    const seen = new Set();
    const current = await Promise.all(
      candidates
        .filter((g) => g && g.id && !seen.has(g.id) && seen.add(g.id))
        .map((g) => store.getGarden(g.id))
    );
    return current
      .filter((g) => g && g.status === 'published')
      .filter((g) => !wanted || (g.tags || []).includes(wanted))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, clampLimit(limit, 20, MAX_BROWSE_RESULTS))
      .map(publicGarden);
  }

  async function searchGardens({ q, limit } = {}) {
    const tokens = tokenize(typeof q === 'string' ? q.slice(0, 200) : '')
      .slice(0, MAX_QUERY_TOKENS);
    if (!tokens.length) return [];
    const perToken = [];
    for (const token of tokens) {
      perToken.push(await store.queryToken(token, MAX_POSTINGS_PER_TOKEN));
    }
    const ranked = rankSearch(perToken);
    const results = [];
    for (const entry of ranked.slice(0, 100)) {
      const garden = await store.getGarden(entry.gardenId);
      // Hidden/unpublished gardens are excluded server-side even
      // though their postings may still exist (restore needs them).
      if (!garden || garden.status !== 'published') continue;
      // Manifest reconciliation: only postings in the garden's
      // committed manifest count. A posting row orphaned by a
      // crashed republish (written, never committed, and not
      // yet cleaned up by a retry) must not make the garden
      // searchable for a token its current snapshot lacks, nor
      // inflate its score/matched notes. Every query token must
      // still match through a committed posting.
      const manifest = new Set(
        parsePostings(garden.tokenPostingsJson).map(
          (p) => p.token + '|' + p.postingKey
        )
      );
      let score = 0;
      let tokensMatched = 0;
      const matchedNoteIds = new Set();
      for (const postings of perToken) {
        let tokenScore = 0;
        for (const posting of postings.slice(0, MAX_POSTINGS_PER_TOKEN)) {
          if (posting.gardenId !== entry.gardenId) continue;
          if (!manifest.has(posting.token + '|' + posting.postingKey)) continue;
          tokenScore += posting.weight;
          if (posting.noteId) matchedNoteIds.add(posting.noteId);
        }
        if (tokenScore > 0) tokensMatched += 1;
        score += Math.min(tokenScore, 25);
      }
      if (tokensMatched !== perToken.length) continue;
      results.push({
        garden: publicGarden(garden),
        score,
        matchedNoteIds: [...matchedNoteIds].slice(0, 20),
        updatedAt: garden.updatedAt,
      });
    }
    results.sort(
      (a, b) => b.score - a.score || String(b.updatedAt).localeCompare(String(a.updatedAt))
    );
    return results
      .slice(0, clampLimit(limit, 20, MAX_SEARCH_RESULTS))
      .map(({ garden, score, matchedNoteIds }) => ({ garden, score, matchedNoteIds }));
  }

  async function getGarden(caller, { slug }) {
    validateSlug(slug);
    const garden = await store.getGarden(slug);
    const privileged =
      garden && caller && (garden.ownerId === caller.userId || isAdmin(caller));
    if (!garden || (garden.status !== 'published' && !privileged)) {
      // Same answer for missing and hidden: existence of a hidden
      // garden is not guest-visible information.
      throw codedError('NOT_FOUND', 'no such garden');
    }
    const [notes, edges] = await Promise.all([
      store.listNotes(slug),
      store.listEdges(slug),
    ]);
    return { garden: publicGarden(garden), notes, edges };
  }

  async function myGardens(caller) {
    if (!caller || !caller.userId) {
      throw codedError('FORBIDDEN', 'sign-in required');
    }
    const gardens = await store.listByOwner(caller.userId);
    return gardens
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .map((g) => Object.assign(publicGarden(g), { spaceId: g.spaceId }));
  }

  async function reportGarden(caller, { slug, reason, detail, reporterToken }) {
    validateSlug(slug);
    if (!REPORT_REASONS.includes(reason)) {
      throw codedError('BAD_REQUEST', 'reason must be one of ' + REPORT_REASONS.join(', '));
    }
    const cleanDetail = detail === undefined || detail === null ? '' : detail;
    if (!isString(cleanDetail, 500)) {
      throw codedError('BAD_REQUEST', 'detail is at most 500 chars');
    }
    const garden = await store.getGarden(slug);
    if (!garden || garden.status !== 'published') {
      throw codedError('NOT_FOUND', 'no such garden');
    }
    // Distinct-reporter key: signed-in reporters count by
    // account, guests by hashed source IP only, so raw IPs and
    // subs never sit in the Report table. reporterToken is
    // accepted for frontend compatibility but is client-supplied
    // and arbitrary, so it is never part of the identity:
    // rotating it cannot mint distinct reporters toward the
    // dedupe, daily limit, or auto-hide threshold. A missing IP
    // is one shared bucket, never a distinct reporter.
    void reporterToken;
    let reporterKey;
    if (caller && caller.userId) {
      reporterKey = 'user:' + sha256(caller.userId);
    } else {
      reporterKey = 'guest:' + sha256(normalizeCallerIp(caller && caller.ip));
    }
    const at = clock();
    const dayStart = at.toISOString().slice(0, 10) + 'T00:00:00.000Z';
    const todays = await store.countReportsByReporter(reporterKey, dayStart);
    if (todays >= limits.reportsPerDay) {
      throw codedError('RATE_LIMITED', 'report limit reached for today');
    }
    const created = await store.addReport({
      gardenId: slug,
      reporterKey,
      reason,
      detail: cleanDetail,
      createdAt: at.toISOString(),
    });
    const reports = await store.listReports(slug);
    let status = garden.status;
    let autoHidden = false;
    if (created && reports.length >= limits.autoHideAt && garden.status === 'published') {
      // Field-only transition conditioned on still-published:
      // a republish that landed since the read above keeps its
      // new manifest/title (never reverted to this stale row),
      // and an admin hide that landed first is not overwritten
      // to hidden-auto.
      autoHidden = await store.updateGardenStatus(
        slug, 'hidden-auto', at.toISOString(), 'published'
      );
      if (autoHidden) {
        status = 'hidden-auto';
      } else {
        const current = await store.getGarden(slug);
        status = current ? current.status : status;
      }
    }
    return { slug, status, reportCount: reports.length, autoHidden };
  }

  async function adminGardenView(garden) {
    const reports = await store.listReports(garden.id);
    return Object.assign(publicGarden(garden), {
      spaceId: garden.spaceId,
      ownerId: garden.ownerId,
      reportCount: reports.length,
    });
  }

  async function adminListGardens(caller, { status, limit } = {}) {
    requireAdmin(caller);
    const wanted = clampLimit(limit, 50, 100);
    // Page the whole scan (200 evaluated per page), filtering
    // as we go: a matching garden anywhere in the table reaches
    // the moderation queue, not only one inside the first 200
    // scanned rows. Only the newest `wanted` matches are kept —
    // a match discarded for ranking below `wanted` newer ones
    // can never re-enter the final top-`wanted` — so the result
    // keeps the existing newest-first limit semantics without
    // holding the whole table.
    let kept = [];
    let startKey;
    do {
      const page = await store.listAllGardens(200, startKey);
      for (const garden of page.items || []) {
        if (!status || garden.status === status) kept.push(garden);
      }
      kept.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      kept = kept.slice(0, wanted);
      startKey = page.nextKey;
    } while (startKey);
    const out = [];
    for (const garden of kept) out.push(await adminGardenView(garden));
    return out;
  }

  async function adminSetStatus(caller, slug, status) {
    requireAdmin(caller);
    validateSlug(slug);
    const garden = await store.getGarden(slug);
    if (!garden) throw codedError('NOT_FOUND', 'no such garden');
    if (
      status === 'published' &&
      garden.status !== 'hidden-auto' &&
      garden.status !== 'hidden-admin'
    ) {
      // Restore is only for a moderation-hidden garden. A
      // transitional 'publishing'/'unpublishing' row may hold a
      // partially written/deleted snapshot; flipping it back to
      // published would re-expose that incomplete copy.
      throw codedError('CONFLICT', 'only a hidden garden can be restored');
    }
    if (
      status === 'hidden-admin' &&
      garden.status !== 'published' &&
      garden.status !== 'hidden-auto' &&
      garden.status !== 'hidden-admin'
    ) {
      // Hide is only for a settled garden. Converting a
      // transitional 'publishing'/'unpublishing' row (partially
      // written/deleted snapshot) to 'hidden-admin' would make
      // it restorable, defeating the restore guard above and
      // re-publishing that incomplete copy.
      throw codedError(
        'CONFLICT',
        'only a published or hidden garden can be hidden'
      );
    }
    // Field-only transition conditioned on the status just
    // read: a republish landing between the read above and this
    // write keeps its new manifest/title (its status is
    // unchanged), while a status change in the window — e.g. an
    // unpublish starting after a restore read 'hidden-auto' —
    // fails the condition instead of being overwritten back to
    // published. A row deleted in the window is not resurrected.
    const updated = await store.updateGardenStatus(
      slug, status, clock().toISOString(), garden.status
    );
    if (!updated) {
      const current = await store.getGarden(slug);
      if (!current) throw codedError('NOT_FOUND', 'no such garden');
      throw codedError('CONFLICT', 'garden status changed; retry');
    }
    if (status === 'published') {
      // Restore clears reports: the garden starts clean instead
      // of re-hiding on the next single report.
      await store.deleteReports(slug);
    }
    const current = await store.getGarden(slug);
    if (!current) throw codedError('NOT_FOUND', 'no such garden');
    return adminGardenView(current);
  }

  async function adminSetPublisherBan(caller, { slug, banned }) {
    requireAdmin(caller);
    validateSlug(slug);
    const garden = await store.getGarden(slug);
    if (!garden) throw codedError('NOT_FOUND', 'no such garden');
    await store.setBanned(garden.ownerId, banned === true);
    if (banned === true) {
      // Decide the hide after setBanned, not from the pre-ban
      // read: if the ban started while a first publish was still
      // 'publishing' and the flag landed after publishGarden's
      // post-put isBanned check, that read says not-published
      // yet the row is now published, and neither side would
      // hide it. The conditional field-only transition hides a
      // row that is published now; if it is still 'publishing',
      // publishGarden's own isBanned check (which runs after
      // this setBanned) hides it instead. A deleted or already
      // hidden row is left exactly as it is.
      //
      // The ban is on the publisher, so every published garden
      // the owner has is hidden, not only the named one (the
      // owner's other gardens must not stay guest-visible).
      // Enumeration pages the whole garden scan filtering by
      // ownerId instead of the owner-index GSI: the GSI is
      // eventually consistent (a just-published non-named
      // garden could be missing and stay guest-visible until
      // the ban is re-run) and capped, while the handler's
      // scan is strongly consistent. A ban is a rare admin
      // action, so the full scan is the right trade. The named
      // slug is still included explicitly. Gardens still
      // 'publishing' are covered by publishGarden's isBanned
      // checks, as above; already-hidden rows keep their
      // moderation state.
      const ids = new Set([slug]);
      let startKey;
      do {
        const page = await store.listAllGardens(200, startKey);
        for (const row of page.items || []) {
          if (row && row.ownerId === garden.ownerId) ids.add(row.id);
        }
        startKey = page.nextKey;
      } while (startKey);
      for (const id of ids) {
        await store.updateGardenStatus(
          id, 'hidden-admin', clock().toISOString(), 'published'
        );
      }
    }
    const current = await store.getGarden(slug);
    if (!current) throw codedError('NOT_FOUND', 'no such garden');
    return adminGardenView(current);
  }

  return {
    publishGarden,
    unpublishGarden,
    browseGardens,
    searchGardens,
    getGarden,
    myGardens,
    reportGarden,
    adminListGardens,
    adminHideGarden: (caller, { slug }) => adminSetStatus(caller, slug, 'hidden-admin'),
    adminRestoreGarden: (caller, { slug }) => adminSetStatus(caller, slug, 'published'),
    adminSetPublisherBan,
  };
}

/*
 * Operation dispatch (board #787). The deployed AppSync custom
 * resolver invokes the Lambda with the operation name at
 * event.fieldName (plus event.arguments / event.identity); it
 * does NOT nest it under event.info.fieldName — that shape is
 * the AppSync JS resolver context, and reading only it made
 * every gardens operation fail live with "unknown gardens
 * operation" while local tests (which called the service
 * directly) stayed green. Accept both shapes defensively, with
 * the real top-level fieldName winning when both are present.
 * appendOps/opsSince need no equivalent: each is a single
 * typed operation reading event.arguments/identity only, which
 * is why private sync passed live while gardens did not.
 */
export function gardensFieldName(event) {
  if (event && typeof event.fieldName === 'string' && event.fieldName) {
    return event.fieldName;
  }
  const info = event && event.info;
  if (info && typeof info.fieldName === 'string' && info.fieldName) {
    return info.fieldName;
  }
  return undefined;
}

export function dispatchGardenOperation(service, caller, event, parseSnapshot) {
  const args = (event && event.arguments) || {};
  switch (gardensFieldName(event)) {
    case 'publishGarden':
      return service.publishGarden(caller, {
        ...args,
        snapshot: parseSnapshot(args.snapshot),
      });
    case 'unpublishGarden':
      return service.unpublishGarden(caller, args);
    case 'browseGardens':
      return service.browseGardens(args);
    case 'searchGardens':
      return service.searchGardens(args);
    case 'getGarden':
      return service.getGarden(caller, args);
    case 'myGardens':
      return service.myGardens(caller);
    case 'reportGarden':
      return service.reportGarden(caller, args);
    case 'adminListGardens':
      return service.adminListGardens(caller, args);
    case 'adminHideGarden':
      return service.adminHideGarden(caller, args);
    case 'adminRestoreGarden':
      return service.adminRestoreGarden(caller, args);
    case 'adminSetPublisherBan':
      return service.adminSetPublisherBan(caller, args);
    default:
      throw new Error('unknown gardens operation');
  }
}
