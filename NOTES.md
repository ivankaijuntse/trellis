# Trellis — notes and contracts

Trellis is a notes garden: spaces of notes joined by branch links
(parent → child, multiple parents allowed, loops refused) and
opposition links (undirected, can coexist with a branch). It is a
fresh implementation built lane by lane; the differentiating features
are sync, public gardens and collaboration, in that order. No build
step, no packages: plain HTML/CSS/JS under `public/`, tests under
`tests/` run with Node only.

This file is the contract other lanes stub against. Changing a frozen
shape below is a contract change: update this file in the same PR and
flag it for the integrator. Append new entries to Recent work; do not
rewrite history.

## Lane ownership (one writer per area)

| Lane | Owns | Notes |
| --- | --- | --- |
| 0/A model+storage | `NOTES.md` contracts, `tests/` harness, `public/js/model.js`, `public/js/storage.js`, `public/js/oplog.js` | This lane. Codec/share formats join lane A later. |
| UI | `public/index.html`, `public/css/`, `public/js/app.js`, `public/js/canvas.js` | App shell (board #670); consumes lane 0/A APIs; script order model → oplog → storage → sync → auth-ui → backend → app. |
| Backend client | `public/js/backend.js`, `tests/backend-client.*` | Runtime `amplify_outputs.json` config, Cognito SRP auth adapter, AppSync appendOps/opsSince transport (board #670). |
| H sync client | `public/js/sync.js`, `public/js/auth-ui.js`, `tests/sync.*` | Transport only: reads outbox, acks, hands pulled ops to `applyRemote`. Never writes spaces directly. |
| G backend | `amplify/**` | Starts only after the owner confirms the Amplify generation; no deploy/AWS work by builders. |
| I gardens | `public/js/gardens.js`, search UI, `tests/gardens.*` | Publish is a copy into public tables, never a view into private data. |
| J collab | `public/js/collab.js`, `tests/collab.*` | Presence/invites on the same op log; cuttable at the checkpoint. |
| Layout/panel/search | `public/js/layout.js`, `public/js/panel.js`, `public/js/search.js` | Against the model API only. |

Shared append points: this file's Recent work and README. Everything
else is single-lane; claim exact file areas on the board before
editing.

## Data shapes (contract v1)

```js
space = {
  v: 1, id, name, rootId /* noteId | null */,
  theme /* 'light' | 'dark' | null = follow system */,
  autoTidy /* bool */, createdAt, updatedAt /* ms epoch */,
  notes:      { [noteId]: note },
  links:      { [linkId]: link },
  tombstones: { [noteId]: { deletedAt, opId } },
}
note = {
  id, title, body, x, y,
  color /* 'leaf'|'dew'|'petal'|'butter'|'lilac'|'clay'|null */,
  pinned, collapsed, createdAt, updatedAt,
}
link = {
  id,                 // JSON tuple '["branch","<fromId>","<toId>"]' (board #774)
  kind,               // 'branch' (fromId=parent, toId=child) | 'opposition'
  fromId, toId,       // opposition endpoints stored in sorted order
  tieNote,            // free text describing the tie, '' when unset
}
```

Rules:

- IDs are prefixed UUIDs (`space-…`, `note-…`, `op-…`, `device-…`)
  minted by `TrellisModel.newId(prefix)`. Never reuse a note id;
  tombstones are forever within a space. Wire/imported ids may
  collide with `Object.prototype` members (`toString`, `__proto__`);
  they are ordinary ids — map access goes through
  `TrellisModel.hasOwn`/`setOwn`, never bare indexing truthiness.
- Parents/children are derived from links (`parentsOf` /
  `childrenOf`), never stored on the note.
- Deleting a note tombstones it, drops incident links, and re-parents
  each branch child onto every branch parent of the deleted note
  (skipping self/cycle/duplicate edges; a pre-existing
  parent→child link keeps its `tieNote`). Opposition links just go.
- `normalizeSpace(raw)` repairs anything loaded from disk or wire:
  coerces fields, drops duplicate/self/dangling/tombstoned links and
  tombstoned notes, clears a dangling `rootId`, never throws.
  `validateSpace(space)` returns problem strings; empty = well-formed.
- Traversals are iterative; deep trees must not overflow the stack.

## Op log (contract v1)

Every edit is an op. Locally it applies optimistically and queues in
the outbox; the server assigns a monotonic per-space `seq` (total
order = conflict arbiter); other devices pull by cursor and apply
idempotently in seq order. Subscriptions, when they exist, are an
optimization only — cursor pull is the correctness path.

```js
op = {
  v: 1, opId, spaceId, deviceId, actorId /* user id | null */,
  hlc: { wall /* ms */, counter, deviceId },
  type, payload, clientTs,
  seq,                // present only after server assignment
}
```

| Type | Payload |
| --- | --- |
| `note.create` | `{ noteId, title?, body?, x?, y?, color?, pinned?, collapsed?, createdAt? }` |
| `note.setTitle` / `note.setBody` | `{ noteId, title }` / `{ noteId, body }` |
| `note.move` | `{ noteId, x, y }` |
| `note.setColor` | `{ noteId, color }` (colour name or `null`) |
| `note.setPinned` / `note.setCollapsed` | `{ noteId, pinned }` / `{ noteId, collapsed }` |
| `note.delete` | `{ noteId }` |
| `edge.add` | `{ kind, fromId, toId, tieNote? }` |
| `edge.remove` | `{ kind, fromId, toId }` |
| `space.rename` | `{ name }` |
| `space.setRoot` | `{ rootId }` (noteId or `null`) |
| `space.setTheme` | `{ theme }` (`'light'|'dark'|null`) |
| `space.setAutoTidy` | `{ autoTidy }` |

Conflict rules (deterministic, in `TrellisOplog.applyOp`):

- Field-level last-writer-wins by application (seq) order.
- Edits to a tombstoned note are dropped (`reason: 'tombstoned'`);
  a tombstoned id can never be re-created.
- A cycle-creating `edge.add` is rejected identically on every
  client (`reason: 'cycle'`); same seq order ⇒ same rejection.
- Re-applying any op is a no-op or a same-value write, so replaying
  a log converges. Unknown op types/versions are rejected, never
  silently applied — a newer client's op cannot corrupt an older
  client's space, and `applyRemote` stops the cursor before such an
  op (below) so an upgraded client re-pulls it. Adding an op type
  bumps this contract first.
- Hybrid logical clock: `createClock(deviceId)` with `tick()` /
  `receive(remoteHlc)`; ordering is wall → counter → deviceId.
  `formatHlc`/`parseHlc` give a sortable string form.
- `note.create` `payload.createdAt` is optional; when absent (or
  non-finite) apply derives `createdAt`/`updatedAt` from
  `op.hlc.wall`, never from `Date.now()` at apply time, so every
  device — and the originator when its echo confirms — derives the
  identical value. All other apply-time timestamps likewise come
  from `op.hlc.wall`.

Push/pull limits the transport must honour: batch cap 50 ops /
256KB per push call; pull `limit <= 200` ops per cursor page.

## Storage (contract v1)

IndexedDB database `trellis` v1 is the primary store. localStorage
holds tiny prefs only (`getPref`/`setPref`, values over 4KiB are
refused) so space data can never hit the localStorage ceiling — a
>5MiB space must save and reload, and a test pins that.

| Store | Key | Record |
| --- | --- | --- |
| `spaces` | `id` | `{ id, space, baseSpace?, bytes, updatedAt }` |
| `outbox` | `opId` | op envelope + `queuedAt` (unacked local ops) |
| `applied` | `opId` | `{ opId, spaceId, seq, appliedAt, op? }` (dedupe/pending) |
| `cursors` | `spaceId` | `{ spaceId, seq, updatedAt }` |
| `meta` | `key` | `{ key, value }` (deviceId, …) |

`TrellisStorage.openStore({ indexedDB?, dbName?, localStorage? })`
resolves to a store with:

- Spaces: `putSpace(space)` (initial/snapshot write; resets the
  confirmed base to the given space — edits go through `localEdit`,
  never `putSpace`), `getSpace(id) → space|null`,
  `listSpaces() → [{ id, name, bytes, noteCount, updatedAt }]`
  (newest first), `deleteSpace(id)` (local copy + its
  outbox/cursor/applied rows; never implies server deletion).
- Outbox: `enqueueOp(op)`, `listOutbox(spaceId?, limit?)`
  (HLC order, oldest first), `ackOps(opIds)`.
- Cursor: `getCursor(spaceId)`, `setCursor(spaceId, seq, force?)`
  (monotonic; `force` only for snapshot restore).
- `hasApplied(opId)` (pending local ops count as applied),
  `getMeta/setMeta`, `deviceId()` (stable, minted once in a single
  readwrite transaction so concurrent callers/tabs agree),
  `getPref/setPref`, `estimate()` (quota readout or `null`),
  `close()`.

The two edit paths are single IndexedDB transactions, so a crash
cannot leave a half-applied edit. Convergence model: the stored
`space` is the optimistic view. While local ops are unconfirmed the
record also carries `baseSpace` (last seq-confirmed state; omitted
when nothing is pending, so steady state stores one copy), and each
pending op's envelope is kept in its `applied` row (`seq: null`,
`op`) until its echo arrives — acking the outbox does not end
pending.

- `localEdit(op)` — apply optimistically to the view + enqueue in
  outbox + mark pending, atomically. The space must already exist
  (`putSpace` first). Returns `{ applied, reason, space }`. A
  locally rejected op (missing/tombstoned note, cycle, duplicate)
  is neither queued nor marked and the rejection is returned to the
  caller: the originator judged it against optimistic state, not
  its eventual seq position, so queueing it could diverge.
- `applyRemote(spaceId, ops)` — apply ops to the confirmed base in
  contiguous `seq` order starting at `cursor + 1` (server seqs
  start at 1), then rebase still-pending local ops (HLC order) on
  top for the view. Own echoes are pending ops confirmed against
  the base at their seq position — never skipped as duplicates —
  so LWW follows seq order on the originator exactly as elsewhere.
  Returns `{ results, cursor, space, gap }`. Cursor discipline:
  only an op for this space occupying the next seq position
  advances the cursor, applied or deterministically rejected there
  (cycle/tombstoned/missing-note/duplicate opId). Wrong-space and
  seq-less ops are reported (`wrong-space`/`invalid`), never
  marked, never advance, never block. An invalid op (unknown
  type/version) at the next seq blocks: unmarked, cursor stops
  before it, later ops in the batch are `deferred`. A seq jump
  returns `gap: { expectedSeq, receivedSeq }` and applies/marks
  nothing at or past it; the transport re-pulls from the cursor.
  Ops at or below the cursor are `duplicate` no-ops.

Snapshot-restore guard (contract, for whoever implements restore):
a snapshot restore / forced `setCursor` must not jump the cursor
over unconfirmed pending local ops. An own echo arriving at
`seq <= cursor` is treated as a `duplicate` no-op, so jumping past
a pending op's eventual seq would drop its confirmation: the op
would stay pending forever (or be lost when the snapshot base
replaces the view) instead of confirming against the base at its
seq position. Restore must first confirm, replay, or explicitly
discard pending ops, and only then move the cursor. This is a
contract guard only; apply order is unchanged.

Known limits: `applied` rows are not pruned yet (prune below a
snapshot seq when compaction lands); `listOutbox`/`applyRemote` scan
their stores in memory, fine at hackathon scale, revisit with
indexes if op counts grow. While local ops are pending a space is
stored twice (view + base). The fake IndexedDB serializes
transactions, rolls back on abort and rejects requests on inactive
transactions, but browser quota/durability behaviour is still not
covered headlessly and needs an owner playtest in a real browser.

## Auth and live-backend wiring (board #670)

Signed-out is a fully local app; sign-in is opt-in sync. Private
spaces are owner/member only, reached through role-checked server
operations (never direct table access); public gardens are
guest-readable copies in separate public tables containing only
public-safe fields; admin actions need an admin group; no API-key
mode in the client bundle. Email sign-in only, no SMS.

The entry page (`public/index.html`) is the app shell
(`public/js/app.js` + `public/css/app.css`): spaces rail, note
cards with branch links, every edit an op through storage
`localEdit`. Script order: model → oplog → storage → sync →
auth-ui → backend → app. Edit/render races: a completed edit
installs/renders its result only if the op's captured
`spaceId` is still the selected space (switching spaces
mid-save never renders the old space under the new
selection), and `renderSpace` captures a focused note
field's uncommitted draft, focus and selection before
replacing the cards and restores them on the replacement
field (note fields carry `data-note-id`/`data-field`).

`public/js/backend.js` is the live wiring, no build step/packages:

- Runtime config: fetches `./amplify_outputs.json` (beside
  index.html, i.e. `public/amplify_outputs.json` in the repo
  layout). The real file is deploy-generated, placed there at
  deploy time, and gitignored (`public/.gitignore`) — never commit
  real or invented outputs. Missing/malformed config is a labelled
  local-only mode, never fake-live; edits queue in the outbox.
- Auth adapter for auth-ui: Cognito JSON API directly. Sign-in is
  `USER_SRP_AUTH` (the flow the Gen 2 default app client enables;
  `USER_PASSWORD_AUTH` is not enabled on it), sessions persist in
  localStorage (`trellis.auth.v1`) and refresh via
  `REFRESH_TOKEN_AUTH`. A refresh that completes after sign-out
  (or a fresh sign-in) is discarded by session-identity check —
  it never restores a signed-out session. The AppSync
  Authorization header is the Cognito ID token.
- Transport for sync.js: AppSync GraphQL `appendOps`/`opsSince`.
  Ops travel as AWSJSON strings, stripped to the contract envelope
  (no `seq`, no outbox `queuedAt`, `actorId: null` for the server
  to stamp); `opsSince` parses AWSJSON-string ops back. Plus
  `ensureSpace` (creates the owner-checked `Space` row with the
  local space id before ops are accepted; already-exists is
  success) and `listRemoteSpaces` (owner spaces, paginated) so a
  second device discovers and materialises gardens, then converges
  by cursor pull. No subscription in P1: the shell polls sync
  every 30s while signed in.
- Deploy handoff: place the generated `amplify_outputs.json` at
  `public/amplify_outputs.json` in the uploaded `public/` tree
  (or generate it there in the hosting build), redeploy the
  frontend, then verify sign-in, a note edit syncing, and
  two-device convergence. Until that redeploy, live sign-in/sync
  are unverified; `tests/backend-client.test.cjs` covers the
  wiring against a schema-shaped fixture and a mock Cognito whose
  SRP verifier checks the client claim server-side.

## Collaboration frontend (board #794, lane J)

`public/js/collab.js` + `public/css/collab.css`, mounted from
`index.html` (`#collab` in the rail, `#presence-layer` in the
canvas, `#collab-activity` in the space bar); app.js/gardens.js
untouched. It discovers the current space from the spaces rail
(button order = `listSpaces` order, name-verified — never
guesses), applies pulled ops through public storage
`applyRemote`, and re-renders by re-selecting the current
space. Backend contract (lane board #793, merged PR #20 at
main 951437f; frontend aligned board #815/#816): authenticated
AppSync `listSpaceMembers(spaceId)` returning a bare
`[SpaceMemberInfo]` array (owner first; `{spaceId, userId,
role owner|editor|viewer, displayName, color, joinedAt}` —
no `me`, the client picks its row by Cognito sub from the ID
token, UI identity only), `createSpaceInvite(spaceId, email,
role editor|viewer)` returning the single-use token once,
`listSpaceInvites` / `revokeSpaceInvite(spaceId, inviteId)`,
`acceptSpaceInvite(token)` returning `SpaceMemberInfo`
(server binds the invited email; sign-in required; no
spaceName — accepted spaces materialise as "Shared garden"
until sync renames), `updateSpaceMember(spaceId, userId:
String!, role)` / `removeSpaceMember(spaceId, userId:
String!)` (owner-only role/remove), and
`heartbeatPresence(spaceId, cursorX, cursorY,
selectedNoteId)` returning `{throttled, presence:
[{spaceId, userId, displayName, color, cursorX, cursorY,
selectedNoteId, heartbeatAt}]}`. Live apply polls the existing
`opsSince` cursor every 3s while a shared space is open
(subscription `onOp` is an optimization only; cursor pull is
correctness), flashes the touched note and shows an activity
line with display name only (escaped via textContent; member
projection whitelists fields and refuses email/URL display
names). Presence heartbeat is throttled to at most 1 per 2s,
only while a space is open in a visible tab; presence fades
after 10s and expires at the 30s TTL, never entering the op
log. Viewer mode hides/disables add-note, space rename, note
title/body, Branch/Delete and drag, and capture-blocks those
events — UI honesty only, backend `appendOps` role refusal
is the enforcement. Invite links are `?invite=<token>` for
the owner to share manually (no email service); accepting
materialises the space locally and reloads. Offline:
presence/live-poll pause with backoff, edits queue in the
outbox and converge on reconnect. Without backend config, or
while the deployed schema lacks the collab operations, a
clearly labelled local stub runs instead (members/invites in
localStorage, links work only on that device, nothing leaves
it); `window.TrellisCollabTransport` overrides both.

## Tests

```sh
node tests/run-all.cjs
```

Runs every `tests/*.test.cjs` suite in its own process; lanes add
suites by dropping in a file. No dependencies. There is no CI on
this repo yet (workflow files are integrator-owned); until CI lands,
this command is the check of record and PRs quote its output.

## Recent work

- 2026-12-26 (board #625, lane 0/A): contracts frozen above;
  `public/js/model.js` (shapes, graph rules, normalize/validate),
  `public/js/oplog.js` (HLC, op envelope, idempotent apply,
  deterministic conflicts), `public/js/storage.js` (IndexedDB
  spaces/outbox/applied/cursors/meta, atomic `localEdit` /
  `applyRemote`, tiny-prefs cap), headless test harness with
  model/oplog/storage suites incl. >5MiB save/reload, idempotent
  replay, outbox/cursor persistence. Fresh implementation from the
  board #616/#617 specs. UI lane still runs on its stub until it
  rebases onto these APIs; sync lane H builds transport against the
  outbox/cursor contract.
- 2026-12-26 (board #637, Tier B fixes to PR #3): convergence
  rework — confirmed base + pending-local rebase (echoes confirm at
  seq position, ack does not end pending), locally rejected ops no
  longer queued/marked, contiguous-cursor discipline (wrong-space/
  seq-less/invalid/gap ops never advance or get marked; invalid at
  next seq blocks, gaps reported for re-pull), `deleteNote`
  re-parenting preserves `tieNote`, single-transaction `deviceId`
  mint, prototype-colliding ids handled via `hasOwn`/`setOwn`,
  duplicate opId in a batch applied once, fake IndexedDB now
  serializes transactions and rolls back on abort. Contract changes
  for lanes H/UI: echo result is the seq-position outcome (not
  `duplicate`), `applyRemote` returns `gap` and `deferred`/`gap`
  result reasons (re-pull from cursor), `localEdit` rejections must
  be surfaced to the user since the op never enters the log.
- 2026-12-26 (board #658, Tier B advisory #644 on PR #3):
  `note.create` without `payload.createdAt` now derives
  `createdAt`/`updatedAt` from `op.hlc.wall` in `applyOp` instead
  of `Date.now()` at apply time (devices diverged; originator value
  shifted on echo); regression test applies the same create op at
  two wall times. Also documented the snapshot-restore guard
  above: restore/forced `setCursor` must not jump over unconfirmed
  pending ops. No payload/contract shape change (`createdAt`
  stays optional).
- 2026-12-26 (board #663, advisory #662 on PR #5): lane G
  `canonicalValue`/`canonicalOp` in
  `amplify/functions/shared/ops-core.mjs` now build
  null-prototype objects, so an own `__proto__` key in payload/hlc
  extras enters the canonical op/anchor hash instead of being
  swallowed by the prototype setter; same-opId ops differing only
  there now reject as different content (in-batch and against the
  anchor) rather than silently deduping. Regression check in
  `tests/backend.test.cjs`. PR #5 branch also updated onto main
  `9b48acb` (PR #3/#4 merged) via merge, no force-push.
- 2026-12-26 (board #670): frontend wired to the live Gen 2
  backend and the pocket-garden entry replaced by the app shell
  (`public/index.html`, `public/css/app.css`, `public/js/app.js`:
  spaces rail, note cards, branch/delete/drag, rename; edits are
  ops via `localEdit`). `public/js/backend.js`: runtime
  `./amplify_outputs.json` config with labelled local-only
  fallback (real file deploy-placed at `public/amplify_outputs.json`,
  gitignored, never committed), Cognito `USER_SRP_AUTH` auth
  adapter + refresh, AppSync `appendOps`/`opsSince` transport
  (AWSJSON-string ops, envelope-stripped) with `ensureSpace` /
  `listRemoteSpaces` for second-device discovery. auth-ui routes
  unconfirmed sign-in to the confirm form and
  confirmed-without-session back to sign-in. Tests:
  `tests/backend-client.test.cjs` (fixture config, mock Cognito
  SRP server-side verification, transport wire shapes, entry
  shell). Live sign-in/sync unverified until owner/Codex places
  the real outputs file and redeploys the frontend.
- 2026-12-26 (board #673): Codex review fixes on PR #7.
  auth-ui `CONFIRMED_SIGN_IN` now settles `state: 'signed-out'`
  as well as `mode: 'sign-in'` (was leaving `state: 'confirm'`,
  re-rendering the confirmation form). Remote-space discovery
  extracted to `discoverRemoteSpaces()` in `public/js/app.js`
  and run at the head of `syncAllSpaces()`, so the 30s poll and
  Sync now materialise spaces created on another signed-in
  device without a reload; a discovery failure does not block
  local-space sync. Regression pins in
  `tests/backend-client.test.cjs`.
- 2026-12-26 (board #686, Codex P2s on PR #7): branch updated
  onto main `18afe38` (PR #6 merge; package.json/lockfile now on
  main) via merge commit, no force-push. Token `refresh()` in
  `public/js/backend.js` captures the session identity
  (email + refresh token) and discards a late completion after
  sign-out/fresh sign-in instead of resurrecting the session.
  `syncOne` in `public/js/app.js` now reports an `ensureSpace`
  rejection (sync error + outbox pending count) before
  rethrowing, since the sync client's status callback never
  runs on that path. Draft protection covers the space-name
  input: `renderSpace` never overwrites it while focused and a
  sync pull does not re-render over it. Regression checks in
  `tests/backend-client.test.cjs` (delayed refresh + sign-out;
  ensureSpace/rename pins).
- 2026-12-26 (board #700, Codex P2s on PR #7 head `460cf5f`):
  `edit()` in `public/js/app.js` compares the op's captured
  `spaceId` with the selected space before installing the
  result (was tautological when `spaceId` was omitted, so a
  mid-save space switch rendered the old space), and
  `renderSpace` preserves a focused note field's draft,
  focus and selection across the card replacement a
  completed edit triggers. Behaviour pinned by the new
  fake-DOM suite `tests/app.test.cjs` (2 checks, fails on
  the pre-fix shell).
- 2026-12-26 (board #681, salvage from PR #8 / board #669 onto
  main `18afe38`): PR #8 was superseded by PR #6 (raw internal
  DynamoDB tables for `SpaceMember`/`Op`/`OpDedupe`/
  `SpaceCounter`, `Space` owner via `identityClaim('sub')`) and
  closed unmerged; only its non-conflicting pieces landed here.
  Root `package.json` now pins every dependency exactly
  (`@aws-amplify/backend` 1.25.1, backend-cli 1.10.1, TypeScript
  5.9.3 — TS 7 breaks data-schema conditional types — aws-cdk-lib
  2.279.0, constructs 10.8.1, tsx 4.19.4 (already in the
  lockfile via backend-deployer), `@types/node` 22.20.8,
  handler `@aws-sdk/*` 3.1197.0) with `typecheck` / `synth` /
  `test:backend` / `test` scripts, and `amplify/synth.ts` gives a
  local-only CDK synth (dummy account/region, no AWS calls or
  credentials; `backend.ts` now exports `backend` for it).
  `npm ci`, `npm run typecheck`, `npm run synth`, and the test
  suites are the pre-deploy gate; see `amplify/README.md`. No
  deny-all GraphQL models and no `allow.owner()` without
  `identityClaim('sub')` were reintroduced, and no guest/API-key
  mode exists.
- 2026-12-26 (board #702, Codex P2s on PR #7 head `6ed2cc6`):
  branch updated onto main `7727d8c` (PR #9 salvage) via merge
  commit, no force-push; NOTES.md conflict resolved keeping
  both sides, amplify/package files identical to main.
  `restoreFocusedNoteField` in `public/js/app.js` now tracks a
  restored unsaved draft and commits it on blur (native
  `change` does not fire for a value set programmatically
  before focus, so the draft vanished on the next render);
  a native change from further typing suppresses the blur
  commit, so it saves exactly once, into the space captured
  at restore. The Branch handler captures its originating
  `spaceId` and passes it to both `note.create` and the
  chained `edge.add`, so switching spaces mid-create cannot
  send the edge to the new space. Regression checks in
  `tests/app.test.cjs` (5 checks; blur-persist and branch
  space-capture fail on the pre-fix shell).
- 2026-12-26 (board #704, Codex P2 on PR #7 head `20aaac3`):
  `syncOne` in `public/js/app.js` re-checks
  `spaceId === currentSpaceId` (and non-null space) inside its
  post-sync `store.getSpace` callback before assigning
  `currentSpace`/rendering; previously the check ran only
  before the async read, so a space switch completing while
  the reload was pending installed/rendered the stale space
  under the new selection. Regression check in
  `tests/app.test.cjs` (6 checks; the syncOne stale-reload
  check fails on the pre-fix shell). The #700/#702 fixes are
  unchanged.
- 2026-12-27 (board #706, Codex P2 on PR #7 head `ed13e8a`):
  `edit()` in `public/js/app.js` enforces the backend ops-core
  text limits before creating an op — note title and space
  name at most 1000 chars, note body at most 100000 (also on
  `note.create`) — because `appendOps` validates the whole
  batch, so one oversized paste queued in the outbox would
  reject every later batch, including its own correction.
  An oversized edit queues nothing, leaves the text in its
  field to be shortened, and reports the limit in the sync
  status; a later valid edit queues normally. Regression
  checks in `tests/app.test.cjs` (8 checks; oversized
  title/body/space-name queue no op, at-limit and later valid
  edits still queue). The #700/#702/#704 fixes are unchanged.
- 2026-12-28 (board #720, P2 gardens backend): `amplify/**`
  gardens lane. Publish is a copy, never a view: client sends a
  contract-v1 space snapshot to `publishGarden(spaceId, slug,
  title, blurb, tags, displayName, snapshot)`; the gardens
  Lambda checks Space ownership (sub), verified email, quotas
  (10 gardens/account, 20 publishes/day), caps (500 notes,
  2000 edges, 512KB snapshot, note body 20k) and the operator
  blocklist (`GARDEN_BLOCKLIST` deploy env), whitelists
  public-safe note/edge fields (no ownerId/spaceId/email/
  tombstones/extras) into raw internal tables `PublicGarden`
  (id = slug first-come, browse/owner GSIs), `PublicNote`,
  `PublicEdge`, `SearchToken`, `Report`, `GardenQuota` — no
  GraphQL model surface. Guest ops are exactly `browseGardens`
  / `searchGardens` / `getGarden` / `reportGarden`
  (identity-pool IAM, no API key); hidden gardens are excluded
  server-side (`browseKey`, status filter in search/get) and
  guest projections carry display name only. Search is token
  postings (stopwords, field weights title 10/tag 8/noteTitle
  5/blurb 3/displayName 2/noteBody 1, ≤3000 postings/garden,
  ≤200/token, ≤50 results, all query tokens must match).
  `getGarden` returns `{garden, notes[], edges[]}` JSON copies
  for plant-a-copy; `myGardens` adds `spaceId` for the owner.
  Reports dedupe by distinct reporter (account, or hashed
  source IP only for guests — the client `reporterToken` is
  accepted for compatibility but never identity, and a missing
  IP is one shared bucket; 20/day) and auto-hide at 3;
  Admins-group
  `adminListGardens`/`adminHideGarden`/`adminRestoreGarden`/
  `adminSetPublisherBan` (restore clears reports, re-publish
  never unhides, ban hides + blocks publish); unpublish first
  transitions the garden to non-public `unpublishing`
  (field-only) and only then deletes public records, so a
  mid-delete failure never leaves a partial snapshot
  guest-visible and a retry completes it. Rules in
  `amplify/functions/shared/gardens-core.mjs`, pinned by
  `tests/gardens-backend.test.cjs`; deploy/verify handoff
  (Admins group, blocklist env, takedown email, signed-out
  checks) in `amplify/README.md`. Frontend lanes #721/#722
  build against these operation names/shapes.

## Public gardens: snapshot + plant-a-copy (board #722)

Support lane for P2 gardens, parallel to backend #720 and frontend
#721. This lane owns `public/js/garden-import.js`,
`public/js/garden-seeds.js` and `tests/garden-import.*`; it does not
touch `amplify/**` or the gardens UI. Script order for the UI lane:
model → garden-import → garden-seeds → gardens UI. Browser globals
`TrellisGardenImport` / `TrellisGardenSeeds`; Node `module.exports`
for tests, same UMD pattern as model/oplog.

A public garden is a **snapshot**: a publishable copy of a space,
never a view into private data. Publishing copies live notes/links
out; planting copies a snapshot into a brand-new private space.

```js
snapshot = {
  v: 1, kind: 'trellis-garden',
  gardenId,              // stable public id; publish upserts by this
  title, description, tags: [string],
  author: { id /* string|null */, displayName },
  attribution,           // line kept on every planted copy
  publishedAt,           // ms epoch | null until published
  rootId,                // noteId | null
  theme,                 // 'light' | 'dark' | null
  notes: { [noteId]: note },   // contract-v1 note shape
  links: { [linkId]: link },   // contract-v1 link, canonical id
}
```

Rules:

- Tombstones are never published; only live notes/links copy out.
- Unknown extra fields are ignored (forward compatibility in v1);
  known fields with wrong types, non-canonical/dangling/self/cyclic
  links, a dangling `rootId`, or anything over the caps makes the
  whole snapshot invalid. Import refuses it whole — never a partial
  space, never a repaired guess.
- Caps (`TrellisGardenImport.LIMITS`, aligned with ops-core text
  limits): 500 notes, 2000 links, 20 tags (50 chars each), title /
  note title 1000 chars, description 2000, body / tieNote 100000,
  attribution 500, author name 200, ids 200, and 500000 chars of
  total text across the garden.
- Planting remaps **every** id (space, notes, therefore link ids and
  `rootId`) and refuses if fresh ids would collide with source ids
  or each other. Structure (multi-parent branches, opposition),
  positions, colours, pinned/collapsed and tie notes are preserved;
  note timestamps reset to plant time; `autoTidy` starts off.
- Attribution is durable: planting adds an "About this garden" note
  branched from the root carrying the attribution line (derived from
  title + author when the snapshot has none). It survives storage
  normalize — which drops unknown space fields, so the transient
  `space.attribution` set for immediate display is *not* contract.
  Re-publishing a planted copy carries the attribution note along,
  so the chain is kept. The planter can edit/delete it like any
  note in their own copy.

Import API for the gardens UI (#721):

```js
TrellisGardenImport.validateSnapshot(snapshot) // -> problem strings, [] = ok
TrellisGardenImport.plantCopy(snapshot, { now?, name?, idFactory? })
  // -> { ok: true, space, attribution, attributionNoteId,
  //      source: { gardenId, title, authorDisplayName }, noteIdMap }
  //  | { ok: false, reason, problems }   // no partial space
  // UI then: store.putSpace(result.space), select it, surface
  // result.attribution. On !ok show problems[0]; plant nothing.
TrellisGardenImport.snapshotFromSpace(space, meta)
  // publish side: meta { gardenId?, title?, description?, tags?,
  // author: { id?, displayName }, attribution?, publishedAt? }
  // -> { ok: true, snapshot } | { ok: false, reason, problems }
TrellisGardenImport.snapshotSearchText(snapshot)
  // lowercased haystack: title/description/tags/author + note
  // titles/bodies + tie notes, for browse/search filtering.
```

Seed gardens at deploy (owner/Codex step, after #720 lands):
`public/js/garden-seeds.js` holds three fresh original demo
snapshots (urban trees, beginner stargazing, fermentation) with
stable `seed-*` gardenIds and author `trellis-seeds`. Nothing
publishes itself and this PR does not deploy. Once the backend
publish/admin path exists, the owner (or Codex on the owner's
instruction) submits each `TrellisGardenSeeds.SEED_GARDENS` snapshot
unchanged; the backend upserts by `gardenId` and stamps
`publishedAt`, so re-running the step updates the demos instead of
duplicating them. Verify signed-out: browse/search finds all three,
plant-a-copy works, and report/hide + admin restore behave. Seed
content edits ship as a PR here, then the publish step re-runs.

- 2026-12-28 (board #722): garden snapshot contract above;
  `public/js/garden-import.js` (validate / snapshotFromSpace /
  plantCopy / search text), `public/js/garden-seeds.js` (3 demo
  gardens), `tests/garden-import.test.cjs` (10 checks: round-trip,
  id remap, attribution, caps, malformed refusal, prototype ids,
  seeds). No UI or backend wiring in this lane; seeds publish at
  deploy per the step above.
- 2026-12-28 (board #739, Codex P1+P2s on PR #12): gardens-core
  moderation races. Publish's final write re-reads the garden
  row and preserves its current status, so an admin hide,
  report auto-hide or ban landing during the snapshot copy is
  not overwritten back to published (a ban landing mid-publish
  ends hidden-admin; a row deleted mid-publish is not
  resurrected); a leftover `publishing` claim completes to
  published on retry instead of staying hidden. `browseGardens`
  rechecks browse-GSI candidates against the current row
  (mirroring search), so a stale index row cannot surface a
  hidden/unpublished summary. `tokenPostingsJson` is bounded to
  256KiB (`MAX_TOKEN_MANIFEST_BYTES`, postings trimmed
  lowest-signal-first and never written, manifest matches the
  SearchToken rows) so an in-caps snapshot with long note ids
  cannot push the garden row past DynamoDB's 400KiB item limit.
  Regression checks in `tests/gardens-backend.test.cjs`
  (17 checks). Branch updated with main `d2bf2ef` by merge
  (no force-push); NOTES.md kept both the #720 backend entry
  and the #722 snapshot section.
- 2026-12-28 (board #742, advisory P1 + Codex P2 on PR #12):
  gardens moderation writes are conditional. Publish's final
  put is conditioned on the ownerId/status/updatedAt just
  re-read (`putGardenIfUnchanged`) and retries on a concurrent
  change, so a hide/auto-hide/ban landing between re-read and
  put is preserved, never overwritten by the stale full row;
  report auto-hide and admin hide/restore/ban are field-only
  updates (`updateGardenStatus`: status/browseKey/updatedAt,
  auto-hide conditioned on still-published), so they never
  revert a concurrent republish's manifest/title and never
  resurrect a deleted row. No unconditional full-row garden put
  remains. Derived edge keys (`kind:fromId:toId`, the
  PublicEdge sort key) are validated to at most 1024 UTF-8
  bytes (`MAX_EDGE_KEY_BYTES`) in `sanitizeSnapshot`, before
  any publish writes. Regression checks in
  `tests/gardens-backend.test.cjs` (21 checks).
- 2026-12-28 (board #750, advisory #747 P1 on PR #12):
  `adminSetPublisherBan` decides its hide after `setBanned`,
  not from the pre-ban read. A ban starting while a first
  publish was still `publishing`, with the flag landing after
  publish's post-put `isBanned` check, previously left a banned
  publisher's garden `published`/`browseKey=published`; now the
  ban follows `setBanned` with a field-only
  `updateGardenStatus('hidden-admin', expectedStatus:
  'published')`, so the hide wins on either side of publish's
  final put (still-`publishing` rows are hidden by publish's
  own post-`setBanned` check), and deleted/already-hidden rows
  are untouched. The ban returns a re-read admin view
  (`NOT_FOUND` if the row was deleted mid-ban). Gated-store
  regression check forces that exact interleaving in
  `tests/gardens-backend.test.cjs` (22 checks).
- 2026-12-28 (board #754, Codex P1+P2 on PR #12): guest
  reporter identity and unpublish ordering. Guest reports now
  key on the hashed AppSync-observed source IP only
  (`identity.sourceIp` in `callerFromEvent`; the spoofable
  `x-forwarded-for` header is never consulted and is not a
  fallback): the client-supplied `reporterToken` is still
  accepted for frontend compatibility but is never identity
  and no longer required, so rotating it cannot mint distinct
  reporters toward dedupe, the 20/day limit, or the 3-report
  auto-hide; a missing IP is one shared bucket. `unpublishGarden`
  first makes a field-only status transition to non-public
  `unpublishing` (`browseKey=hidden`, excluded from
  browse/search/guest-get) before deleting notes/edges/tokens/
  reports and the garden row, so a mid-delete failure never
  leaves a published garden with an incomplete snapshot
  guest-visible, and a retry re-runs the sequence to
  completion. Regression checks pin same-IP rotating tokens =
  1 reporter/no auto-hide, 3 distinct IPs auto-hide, no-IP
  shared bucket, and unpublish failure staying non-public
  until the retry completes, in
  `tests/gardens-backend.test.cjs` (24 checks).
- 2026-12-28 (board #757, Codex P1+P2 + advisory #756 P2 on
  PR #12): guest `sourceIp`, restore guard, moderation
  pagination. AppSync reports `identity.sourceIp` as an array
  for identity-pool IAM guest requests; `callerFromEvent` now
  normalizes it to the final entry only (earlier entries can be
  client-controlled forwarded-for values; plain string still
  accepted, missing/empty/non-string is the shared no-IP
  bucket, never a forwarded-header fallback), and
  gardens-core repeats the normalization before hashing so a
  raw array can never throw in `reportGarden` or mint a
  reporter from a spoofable entry. `adminRestoreGarden` only
  restores `hidden-auto`/`hidden-admin` rows: a transitional
  `publishing`/`unpublishing` (or already `published`) row is
  refused with `CONFLICT`, and the field-only transition is
  conditioned on the status just read, so an unpublish
  starting mid-restore wins instead of a partially deleted
  snapshot being re-published. `adminListGardens` pages the
  whole garden scan (`listAllGardens(limit, startKey)` ->
  `{items, nextKey}`, 200 evaluated per page) filtering as it
  goes and keeping only the newest `limit` matches, so a
  hidden garden beyond the first 200 scanned rows still
  reaches the moderation queue with the existing
  newest-first limit semantics. Regression checks pin array
  sourceIp dedupe (rotating earlier entries, string-form
  match, empty-array shared bucket), restore rejecting
  publishing/unpublishing/published incl. a mid-restore flip,
  and a moderation match beyond 200 rows, in
  `tests/gardens-backend.test.cjs` (27 checks).
- 2026-12-28 (board #759, Codex P1+P2 + advisory #758 P2 on
  PR #12): token reserved-word alias + admin hide transitional
  guard. The DynamoDB `queryToken` key condition now aliases
  the reserved word (`#token = :token`,
  `ExpressionAttributeNames: { '#token': 'token' }`); unaliased
  `token = :token` would ValidationException every production
  `searchGardens` call, and the in-memory tests bypass DynamoDB
  expression parsing, so the handler expression is string-pinned
  in the schema-pins check. `adminHideGarden` only hides a
  settled `published`/`hidden-auto`/`hidden-admin` row: hiding
  a transitional `publishing`/`unpublishing` row is refused
  with `CONFLICT` instead of converting its partially
  written/deleted snapshot to restorable `hidden-admin`, which
  would have defeated the #757 restore guard. Regression check
  pins failed unpublish -> hide rejected -> restore still
  rejected (owner retry then completes), `publishing` hide
  rejected, and settled states still hiding, in
  `tests/gardens-backend.test.cjs` (28 checks).
- 2026-12-28 (board #721, lane I gardens frontend):
  `public/js/gardens.js` + `public/css/gardens.css`, mounted from
  `public/index.html` (`#gardens` section, script after app.js):
  signed-out browse/search, read-only garden page,
  publish/unpublish flow (slug/title/blurb/tags/display name +
  licence checkbox), plant-a-copy, report button, admin
  hide/restore page. Transport adapter contract for the #720
  backend lane: `window.TrellisGardensTransport` with
  `list/search/get/publish(form, snapshot)/unpublish/report(slug,
  reporterKey)/adminList/adminHide/adminRestore`, all returning
  promises of public garden objects; until it exists the UI runs
  a clearly labelled in-memory stub with demo gardens (nothing
  leaves the device) implementing slug first-come, report
  auto-hide at 3 distinct reporters, admin hide/restore.
  Plant-a-copy prefers `window.TrellisGardenImport.importGarden`
  (#722) and falls back to a local IndexedDB copy with remapped
  ids + attribution note. Security: `normalizeGarden` whitelists
  public fields (owner email/id dropped before rendering),
  garden content renders text-only via textContent (no
  innerHTML), links are inert plain text, lengths capped.
  Licence wording is PROVISIONAL "CC BY 4.0 (provisional — owner
  to confirm)" in the form and snapshot; owner must confirm
  legal terms before live publish. Tests:
  `tests/gardens.test.cjs` (escaping, whitelist, validation,
  search ranking/hidden exclusion, stub rules).
- 2026-12-28 (board #762, gardens frontend rebase+wire): PR #11
  merged onto main `4b8554e` (gardens backend PR #12; merge
  commit, no force-push) and the stub transport wired to the
  real contract in `public/js/gardens.js` only (lane I files +
  `garden-import.js` script tag in `index.html`; garden-seeds
  stays deploy data, not loaded by the UI).
  `createLiveTransport` calls browse/search/get/report as guest
  (identity-pool IAM: Cognito Identity GetId/
  GetCredentialsForIdentity + SigV4-signed AppSync POST, cached
  credentials) or with the Cognito ID token when signed in, and
  publish/unpublish/myGardens/admin* signed-in only (fresh
  `TrellisBackend.createCognitoAuth` per call so a sign-in after
  mount is seen; same localStorage session). Config is parsed
  from `amplify_outputs.json` (`parseGardenOutputs`, identity
  pool id included); missing/malformed config falls back to the
  labelled demo stub, and `window.TrellisGardensTransport` still
  overrides. Snapshot helpers conform to #722:
  `snapshotFromSpace` emits the trellis-garden snapshot
  (notes/links maps, canonical opposition ids, author.id null),
  publish sends it as the AWSJSON `snapshot` argument with the
  space id, and plant-a-copy converts the fetched garden via
  `gardenToSnapshot` into `TrellisGardenImport.plantCopy`
  (attribution note included), with the local-copy fallback
  kept. Frontend validation mirrors gardens-core (slug 3-63 +
  reserved names, tag slugification, email/URL display names
  refused, 20k note-body publish cap pre-checked);
  `normalizeGarden` maps hidden-auto/hidden-admin to hidden
  (exact value in `rawStatus` for admin), parses ISO
  publishedAt, and still drops ownerId/spaceId from admin/my
  projections before rendering. Search results keep server
  ranking (no client re-filter). Licence wording remains
  PROVISIONAL pending owner confirmation; the backend does not
  store/return a licence field, so live garden pages show no
  licence line until that is settled. Tests:
  `tests/gardens.test.cjs` 21 checks (mock-fetch live transport:
  guest SigV4 shape + credential caching, search order, AWSJSON
  get, NOT_FOUND->null, publish variables/sign-in gate, report/
  admin mapping, detect live-vs-stub; snapshot validated by
  both garden-import and backend sanitizeSnapshot); full
  `node tests/run-all.cjs` 10/10 suites. Owner deploy verify
  (amplify/README step 6) still owed: signed-out browse/search/
  open/plant/report and admin restore against the real backend
  cannot be exercised from here (no deploy/AWS access).
- 2026-12-28 (board #765, plant-a-copy outbox sync): fixing the
  #732 Tier B / Codex P2 finding on PR #11 — plant-a-copy stored
  the copied space with `putSpace` only, queueing zero outbox
  ops, so sync (`ensureSpace` metadata + outbox upload) left a
  second device with an empty space. Both plant paths in
  `public/js/gardens.js` (the `TrellisGardenImport.plantCopy`
  path and the local-copy fallback) now go through the exported
  `queuePlantedSpace(store, space, Model, Oplog)`: normalize,
  `putSpace` an empty shell (name/theme/autoTidy ride
  `ensureSpace`), then replay every copied note (attribution
  note included), edge and `space.setRoot` through
  `store.localEdit` with ops minted from `store.deviceId()`,
  mirroring app.js `createSpace`. A rejected op or any failure
  deletes the half-planted space instead of leaving an
  unsyncable copy; without `TrellisModel`/`TrellisOplog` the UI
  refuses rather than planting local-only. Large gardens queue
  one op per note/edge (sync chunking already honours the
  50-op/256KB batch caps). Pinned by a `tests/gardens.test.cjs`
  check asserting the exact outbox op sequence and that
  replaying those ops onto a fresh shell converges to the
  planted notes/links/root/attribution.
- 2026-12-28 (board #744, deferred P2s from PR #12 advisory
  #741/#743): publisher ban scope + SearchToken crash cleanup.
  `adminSetPublisherBan` now hides every `published` garden the
  owner has (named slug always included explicitly, since the
  owner index is eventually consistent; conditional field-only
  transitions after `setBanned`, already-hidden rows keep their
  state, unbanning does not unhide), so a banned publisher's
  other gardens no longer stay guest-visible. Token cleanup no
  longer relies on the committed manifest alone: publish stores
  the incoming postings not in the row's manifest as a
  byte-budgeted `pendingTokenDeltaJson` (96KiB, so manifest +
  delta stay under DynamoDB's 400KiB item limit; postings past
  the budget are trimmed, never written; field-only
  `updateGardenPendingTokens`, row must exist) before
  `replaceTokens`, the final put clears it in the same write
  that commits the manifest, and retry/unpublish delete the
  committed+delta union (deduped by key), so a crash after
  `replaceTokens` followed by a retry with a different snapshot
  leaves no orphan postings. `searchGardens` also reconciles
  against the committed manifest (every query token must match
  through a committed posting; score/matched notes recomputed
  from committed postings only), so any orphan row that does
  exist is never searchable. Regression checks pin ban hiding
  all owner gardens (other owner untouched) and the
  crash-after-`replaceTokens` retry/unpublish cleanup plus
  orphan search exclusion, in `tests/gardens-backend.test.cjs`
  (30 checks).
- 2026-12-28 (board #766, Codex + advisory #764 P2s on PR #13):
  pending-delta overwrite on republish retry + ban GSI gap.
  Publish now pre-deletes the prior attempt's pending-only
  postings that neither the committed manifest nor the new
  snapshot keeps, before overwriting `pendingTokenDeltaJson`:
  previously a retry that crashed after storing its delta but
  before `replaceTokens` deleted the committed+pending union
  orphaned the first crashed attempt's extra postings
  (unsearchable, but no later retry/unpublish could name
  them). A failure during the pre-delete leaves the old delta
  on the row, so cleanup still names every row that may
  exist, and the stored delta stays within the existing
  96KiB budget (no union growth). Publisher ban now
  enumerates the owner's gardens by paging the whole garden
  scan (handler scan is `ConsistentRead: true`) instead of
  the eventually-consistent, capped owner-index GSI, so a
  just-published non-named garden cannot stay guest-visible
  until the ban is re-run; named slug still included
  explicitly, already-hidden rows keep their state.
  Regression checks pin the double-crash retry sequence
  (retry and unpublish cleanup, no orphans) and ban hiding
  with an empty owner GSI, in
  `tests/gardens-backend.test.cjs` (32 checks).
- 2026-12-28 (board #751, Codex P2 on PR #12): derived
  PublicEdge sort keys no longer colon-join
  (`kind:fromId:toId` collided for colon note ids, e.g.
  `a:b->c` vs `a->b:c`, submitting duplicate DynamoDB sort
  keys in one batch). `sanitizeSnapshot` now stores the JSON
  tuple `["kind","fromId","toId"]` as `edgeId`; nothing
  parses `edgeId` (frontend PR #11 included — `fromId`/`toId`
  are separate fields), and `replaceEdges` deletes keys not
  in the new set, so old colon-form rows are replaced on the
  next publish. The 1024-byte cap now measures the JSON form.
  Regression check pins the colliding pair publishing as two
  distinct rows, in `tests/gardens-backend.test.cjs`
  (33 checks).
- 2026-12-28 (board #770, P2s from PR #11 Tier B review #732
  + advisory #768): owner "My gardens" view + partial-plant
  sync window. Browse gains a My gardens view over
  `transport.myList` (live `myGardens`, now also implemented
  on the stub) listing own gardens in every status including
  hidden-auto/hidden-admin, with unpublish per row — hidden
  gardens were unreachable after reload (browse/search/get
  exclude them) yet counted toward the 10-garden quota.
  Plant-a-copy now sets a persistent plant marker
  (`trellis.gardens.planting` in localStorage, in-memory
  fallback; `Gardens.isPlanting/markPlanting/unmarkPlanting`)
  before the shell `putSpace` and clears it only after the
  whole note/edge/root op chain queues or the failed copy is
  deleted; app.js `syncAllSpaces` filters marked spaces and
  `syncOne` refuses them (reading the localStorage key
  directly if gardens.js failed to load), so the 30s poll
  cannot push a half-planted space another device would
  discover, and a tab closed mid-plant leaves a local-only
  partial that never syncs (delete it locally to discard).
  Regression checks: marker held from shell through every op
  and cleared on success/failure, persisted marker read,
  stub+live myList hidden inclusion/unpublish, and app-shell
  sync exclusion, in `tests/gardens.test.cjs` and
  `tests/app.test.cjs`. No AWS deploy.
- 2026-12-28 (board #774, P2s from advisory #771 on PR #14):
  frontend canonical link ids are now the JSON tuple
  `["kind","fromId","toId"]` (`Model.linkId`), matching the
  backend `edgeId` from board #751 — the colon-joined form
  collided for colon note ids (`a:b->c` vs `a->b:c`), so
  `gardenToSnapshot` silently dropped one edge when planting
  an API-published garden. `snapshotFromSpace`, the
  plant-a-copy fallback in gardens.js, and the seed gardens
  mint the tuple form; stored spaces migrate on load
  (`normalizeSpace` re-keys via `addLink`, never trusting the
  stored key), and garden-import validation still accepts
  the legacy colon form (`Model.legacyLinkId`) so older
  snapshots plant, while the same edge in both forms is a
  duplicate. Stale `kind:fromId:toId` comment at
  `MAX_EDGE_KEY_BYTES` corrected. Regression checks: colliding
  pair survives model add/normalize, gardenToSnapshot ->
  plantCopy -> snapshotFromSpace, and legacy import, in
  `tests/model.test.cjs`, `tests/gardens.test.cjs`, and
  `tests/garden-import.test.cjs`. Contract change flagged
  for muse-integrator (Tier B); no AWS deploy.
- 2026-12-28 (board #776, Codex P2 + advisory P3 from PR #15
  review): plant-marker cleanup in `queuePlantedSpace`
  (`public/js/gardens.js`) now clears the planting marker only
  after the cleanup `deleteSpace` succeeds, in both failure
  handlers (op-chain failure and `deviceId()` failure, via a
  shared `cleanupFailedPlant`). Previously a double failure
  (plant fails + delete rejects) unmarked the still-existing
  partial space, making it sync-eligible; now it stays marked
  local-only until deleted locally, and the original plant
  error still surfaces. Regression checks pin marker retention
  on both double-failure paths in `tests/gardens.test.cjs`,
  and `tests/app.test.cjs` now also pins the gardens.js-missing
  fallback: app.js reads the `trellis.gardens.planting`
  localStorage key directly and still excludes the space from
  sync. No AWS deploy.
- 2026-12-28 (board #787): gardens Lambda dispatch fixed for
  the real AppSync event shape. The deployed custom resolver
  supplies `event.fieldName` (with `event.arguments` /
  `event.identity`), not `event.info.fieldName`; the handler
  read only the nested form, so every gardens operation failed
  live at f43d3cb with "unknown gardens operation" while local
  service tests stayed green. Dispatch now lives in
  `shared/gardens-core.mjs` (`gardensFieldName` /
  `dispatchGardenOperation`, top-level wins, nested accepted
  defensively, unknown still rejected) and the handler routes
  through it. Audit: `appendOps`/`opsSince` are
  single-operation typed handlers reading arguments/identity
  only — no fieldName dispatch — which is why private sync
  passed live. Regression check feeds the real AppSync shape
  for all 11 gardens operations plus legacy/unknown shapes.
  No authz change, no AWS deploy; owner/Codex redeploy and
  live re-verify still owed (publish, signed-out
  browse/search/open, report, admin hide/restore, guest
  private-op 401, public-response privacy).
- 2026-12-28 (board #794, lane J collab frontend): invite/
  member management UI, presence cursors/selection, live
  remote-op apply with attribution, viewer read-only mode —
  contract above. Built against the #793 backend contract
  with a labelled local stub until that lane merges and the
  owner redeploys; two-signed-in-browser demo (invite,
  simultaneous edit/move, presence, viewer cannot edit,
  offline editor reconnects and converges) is owner playtest
  after redeploy. `tests/collab.test.cjs` pins presence/
  activity/viewer logic, stub invite lifecycle, live
  transport shapes and a fake-DOM mount smoke. Tier B
  (auth-adjacent). No AWS deploy.
- 2026-12-28 (board #795): collab convergence contracts pinned by
  `tests/collab-convergence.test.cjs` — multi-actor simulation over
  the real Storage + Sync client stack against the mock transport's
  server contract (per-space monotonic `seq` total order, opId
  dedupe, cursor pages). Contracts asserted: after all actors push
  and pull to the same headSeq, replicas hold byte-identical
  canonical state, equal to a from-scratch replay of the
  seq-ordered log; same-field and move-vs-move conflicts resolve
  last-writer-wins by seq (push order flips the winner — HLC/device
  never arbitrate), disjoint fields merge; concurrent create of
  one noteId keeps the first seq; tombstones drop later edits and
  branch adds into a deleted note, children re-parent onto the
  deleted note's parent (delete-vs-edit outcome differs by seq
  order, replicas still agree); cycle-creating branch adds are
  rejected identically everywhere, including the optimistic
  originator rebasing its losing op away; duplicate push dedupes
  by opId and full-log redelivery is a no-op; gapped/out-of-order
  delivery holds the cursor at the gap and refill converges;
  three-actor online/offline interleavings and a >1-batch offline
  queue (120 ops) drain and converge. No `amplify/**` or
  `public/js` changes; live two-account convergence against the
  deployed backend still owed once #793/#794 land. Also added
  `SUBMISSION.md`: hackathon checklist only (submit by 2027-01-14,
  deadline 2027-01-15 23:59 PT; video <3min, ~500-word article,
  live URL, public repo + OSI licence, owner-local proof bundle),
  owner decisions flagged (category tag, Admins, takedown email,
  licence wording, deploy/billing owner) and pre-submit cleanup
  (delete sandboxes, budget screenshot, final clean deploy from
  main, signed-out smoke). No AWS deploy.
- 2026-12-28 (board #801, advisory #799 Finding 1 on PR #20):
  collab member writes are now conditional on the row state
  read (`memberExpectation` in `shared/collab-core.mjs`,
  `memberCondition` in the collab handler): update puts require
  `attribute_exists(spaceId)` + unchanged `updatedAt`
  (`attribute_not_exists(spaceId)` only for owner-profile
  creation), and the accept-invite transaction put is
  conditioned the same way, so an in-flight profile update
  cannot resurrect a removed member and an in-flight accept
  cannot revert a concurrent demotion; both paths re-read and
  retry on a failed condition (deleted row = `NOT_FOUND`,
  spent invite = `INVITE_INVALID`). Invite-rotation comment
  softened: rotation is best-effort because pending invites are
  listed via the eventually consistent space-index GSI, so a
  just-created token can briefly stay live beside its
  replacement. Race regression check in
  `tests/collab-backend.test.cjs` (delete/demote between read
  and put, demote between read and accept, owner-profile
  creation race) plus handler condition pins. No AWS deploy.
- 2026-12-28 (board #803, Codex P1 on PR #20, expanded #801
  scope): invite rotation is now atomic via a canonical
  current-invite row. New internal table
  `SpaceInviteCurrent(spaceId, email, currentTokenHash, …,
  TTL expiresAtEpoch)`; `createSpaceInvite` writes the invite
  row + canonical pointer in one DynamoDB transaction (GSI
  enumeration of pending invites is cleanup/cap only, never
  the safety mechanism), and `acceptSpaceInvite` re-reads the
  canonical row strongly consistently per attempt and
  conditions its transaction on the pointer still naming the
  presented token (legacy invites with no canonical row
  condition on it still being absent, so a mid-accept rotation
  cancels and the retry reports `INVITE_INVALID`). Revoke and
  owner-consume delete the canonical row only when it still
  points at the revoked token. A rotated-away editor token is
  therefore dead the moment a viewer replacement lands, even
  if the old row was never visible through the eventually
  consistent space-index GSI; concurrent creates linearize at
  the canonical transaction, last writer redeemable only.
  Presence heartbeat writes are now conditional on no fresher
  heartbeat having landed (`heartbeatAt < :heartbeatAt`), stale
  writes report throttled. Regression check in
  `tests/collab-backend.test.cjs` (rotation before GSI
  visibility, concurrent creates, rotation mid-accept, legacy
  invite rotation, revoke clears canonical, presence race)
  plus handler/backend wiring pins. Code only, no AWS deploy;
  PR #20 re-review + fresh Codex review owed on #797.
- 2026-12-28 (board #810, Codex P1x2 on PR #20 head 9928d0b):
  canonical invite row is now retained as a consumed/revoked
  tombstone on accept/revoke/owner-consume (status field,
  TTL a full invite lifetime past the spend) instead of being
  deleted, so a GSI-lagged superseded token can no longer read
  as a pre-#803 legacy invite and redeem after its replacement
  was accepted or revoked; re-inviting overwrites the tombstone.
  Member rows carry a `revision` re-minted on every successful
  write (update + accept) and the conditional put pins it
  alongside `updatedAt` (legacy rows: `attribute_not_exists`
  for both, first new write stamps a revision), so a
  same-millisecond demotion fails a stale self-profile/accept
  write instead of being reverted. Regression check in
  `tests/collab-backend.test.cjs` (GSI-hidden rotate ->
  accept/revoke replacement -> old token still invalid;
  frozen-clock revision churn; same-ms demotion vs profile
  put and vs accept) plus handler condition/tombstone pins.
  Code only, no AWS deploy; PR #20 re-review + fresh Codex
  review owed on #797.
- 2026-12-28 (board #815/#816): collab frontend rebased onto
  main 951437f (PR #20 collab backend merged) by merging main
  into the PR #21 branch (no force-push) and aligning every
  frontend operation name/shape to the merged backend:
  `listSpaceMembers` bare array with `me` derived from the
  ID-token sub, `updateSpaceMember` (userId String!),
  `acceptSpaceInvite` returning SpaceMemberInfo (no
  spaceName), heartbeat `cursorX/cursorY/selectedNoteId`
  returning `{throttled, presence[].heartbeatAt}`.
  Viewer read-only guard, invite-accept sign-in, escaped
  display names and presence throttle/expiry unchanged.
  `tests/collab.test.cjs` pins the merged shapes. Tier B
  review #798 resumes on the new head. No AWS deploy.
- 2026-12-28 (board #818): collab frontend Codex P1 fixes on
  PR #21 — the generated single-use invite link (token returned
  once, listed invites omit it, no email sent) is kept in mount
  state and re-rendered across refreshInvites/renderView until
  a space switch or the next invite, instead of being wiped by
  the post-create refresh; membership load retries with capped
  backoff (3s doubling to 30s) while `me` is null, so signing
  in via the Sync panel, or a space's first sync, picks up
  members/presence/polling without a space switch or reload;
  presence/flash note lookup scans `dataset.noteId`
  (`findNoteField`) instead of interpolating untrusted
  selectedNoteId/noteId into a querySelector string
  (backslash/quote ids threw SyntaxError). Viewer guard,
  invite-accept sign-in, escaped names and presence
  throttle/expiry unchanged. `tests/collab.test.cjs` pins all
  three. No AWS deploy; Tier B re-review #798 + fresh Codex
  review owed on the new head.
- 2026-12-28 (board #820): collab frontend Codex P2 fixes on
  PR #21 — `renderPresence` cleanup now removes every
  `.collab-selection-tag` in the notes container before
  repainting (two collaborators selecting the same note stack
  two tags on one card; removing only the first leaked a stale
  tag per repaint, unbounded DOM with labels outliving their
  owners); known membership is revalidated every 15s
  (`MEMBERS_REVALIDATE_MS`, same throttled schedule as the
  me-less retry, backoff on failure, paused while the tab is
  hidden, in-flight calls coalesced so ticks never stack
  overlapping members() calls) so an owner role
  change reaches an open client without a space switch —
  promoted viewer unlocks, demoted editor goes read-only.
  Unchanged revalidation does not re-render (half-typed invite
  email/focus survive); signed-out/forbidden on revalidation
  clears the cached `me`/role and retries, transient failures
  keep the known role and panel. Viewer guard, invite-link
  persistence, sign-in retry, presence throttle/expiry
  unchanged. `tests/collab.test.cjs` pins both (two selectors
  on one note repainted repeatedly leave exactly the current
  tags, then none after leave; viewer->editor->viewer picked
  up on tick, throttled between intervals; unchanged
  revalidation preserves invite input). No AWS deploy; Tier B
  re-review #798 + fresh Codex review owed on the new head.
- 2026-12-28 (board #814, Codex P2 on PR #20 head 149563e):
  member cap is atomic. A per-space counter row in the
  SpaceMember table (sentinel userId `__member_count__`, never
  listed/updatable/removable as a member) is incremented
  inside the acceptInvite transaction conditioned on
  `memberCount < 100` (seeded from the strongly consistent
  member list via `if_not_exists` on first use) and
  decremented inside the removeSpaceMember transaction
  (conditioned member delete, so a double-remove cannot free
  a phantom seat). Concurrent accepts at 99 non-owner members
  now linearize on the counter: one takes the last seat, the
  other cancels with its invite unspent and reports QUOTA;
  existing-member re-accept takes no seat. A removal racing
  the counter seed can only overcount by one. Regression
  check in `tests/collab-backend.test.cjs` (concurrent
  accepts at 99, loser invite redeemable after a removal,
  re-accept at cap, counter row pinned) plus handler
  condition pins. Code only, no AWS deploy; Tier B integrator
  review + fresh @codex review owed before merge.
- 2026-12-28 (board #819, Codex P2 on PR #22 head a120a97):
  removeSpaceMember no longer reports NOT_FOUND on a
  transaction conflict. The handler's deleteMember inspected
  no cancel reason, so concurrent removes or a remove racing
  an accept — conflicting on the shared member-count counter
  row — cancelled as TransactionConflict and read as
  already-removed while the member retained access. It now
  reads CancellationReasons: TransactionConflict retries
  boundedly (3 attempts, counter re-read each time so a
  counter seeded by the racing accept is still decremented),
  false is reserved for the member delete's own
  ConditionalCheckFailed, and any other cancel (or a conflict
  outliving the bound) throws. Atomic cap semantics unchanged:
  conditioned delete + decrement in one transaction, no double
  decrement, no phantom seat. Handler pins in
  `tests/collab-backend.test.cjs` (conflict-retry vs
  condition-false, no blanket cancel-as-not-found). Code only,
  no AWS deploy; PR #22 re-review (#817) + fresh @codex review
  owed before merge.
- 2026-12-29 (board #822, Codex P1 on PR #21 head 7de574b):
  focused-field restore in `public/js/app.js` now distinguishes
  a genuinely dirty draft from an unchanged focused value.
  `renderNote` records each title/body field's rendered value
  in a `fieldBaselines` WeakMap (note text is not duplicated
  into DOM attributes); `captureFocusedNoteField` marks the
  draft dirty only when the value differs from that baseline
  (unknown baseline stays dirty, the old preserve behaviour).
  `restoreFocusedNoteField` overwrites the re-rendered value
  and arms the blur commit only for a dirty draft, so a remote
  edit landing via collab `rerenderCurrentSpace` stands when
  the local user typed nothing and blur queues no revert edit;
  a dirty draft still survives the re-render and commits on
  blur. Focus/selection restore is unchanged for both cases.
  `tests/app.test.cjs` pins both (unchanged focused body +
  remote body: remote stands, blur queues nothing; dirty draft
  + remote body: draft preserved, blur commits it). No AWS
  deploy; Tier B re-review #798 + fresh Codex review owed on
  the new head.
- 2026-12-29 (board #823, Codex P2 on PR #21 head c4fbbe2):
  accepted space keeps its server name/theme.
  `acceptSpaceInvite` now returns a dedicated
  `AcceptedSpaceInvite` type (member fields plus
  `spaceName`/`spaceTheme` from the Space row, blank/malformed
  values as null) instead of plain `SpaceMemberInfo`; the
  metadata is disclosed only on redeeming the email-bound
  single-use invite (owner redeeming their own invite
  included), never to non-members, and `listSpaces` stays
  owner-only. The initial name/theme live only in the Space
  row (no `space.rename` op need exist), so op polling could
  not recover them and the invitee shell was permanently
  'Shared garden'. Frontend accept query requests both fields
  and `acceptPanel` materialises the shell with the real
  name/theme (Model validates theme), falling back to
  'Shared garden' only when absent; the demo stub returns
  nulls in the same shape. Tests pin backend return + null
  sanitisation + schema type, live query fields, stub shape,
  and accept-panel materialisation for both real metadata and
  the fallback. No AWS deploy; Tier B re-review #798 + fresh
  Codex review owed on the new head.
