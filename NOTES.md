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
| UI | `public/index.html`, `public/css/`, `public/js/app.js`, `public/js/canvas.js` | Consumes lane 0/A APIs via an adapter; script order model → oplog → storage → canvas → app. |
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
  id,                 // 'branch:<fromId>:<toId>' or 'opposition:<a>:<b>'
  kind,               // 'branch' (fromId=parent, toId=child) | 'opposition'
  fromId, toId,       // opposition endpoints stored in sorted order
  tieNote,            // free text describing the tie, '' when unset
}
```

Rules:

- IDs are prefixed UUIDs (`space-…`, `note-…`, `op-…`, `device-…`)
  minted by `TrellisModel.newId(prefix)`. Never reuse a note id;
  tombstones are forever within a space.
- Parents/children are derived from links (`parentsOf` /
  `childrenOf`), never stored on the note.
- Deleting a note tombstones it, drops incident links, and re-parents
  each branch child onto every branch parent of the deleted note
  (skipping self/cycle/duplicate edges). Opposition links just go.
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
  client's space. Adding an op type bumps this contract first.
- Hybrid logical clock: `createClock(deviceId)` with `tick()` /
  `receive(remoteHlc)`; ordering is wall → counter → deviceId.
  `formatHlc`/`parseHlc` give a sortable string form.

Push/pull limits the transport must honour: batch cap 50 ops /
256KB per push call; pull `limit <= 200` ops per cursor page.

## Storage (contract v1)

IndexedDB database `trellis` v1 is the primary store. localStorage
holds tiny prefs only (`getPref`/`setPref`, values over 4KiB are
refused) so space data can never hit the localStorage ceiling — a
>5MiB space must save and reload, and a test pins that.

| Store | Key | Record |
| --- | --- | --- |
| `spaces` | `id` | `{ id, space, bytes, updatedAt }` |
| `outbox` | `opId` | op envelope + `queuedAt` (unacked local ops) |
| `applied` | `opId` | `{ opId, spaceId, seq, appliedAt }` (dedupe) |
| `cursors` | `spaceId` | `{ spaceId, seq, updatedAt }` |
| `meta` | `key` | `{ key, value }` (deviceId, …) |

`TrellisStorage.openStore({ indexedDB?, dbName?, localStorage? })`
resolves to a store with:

- Spaces: `putSpace(space)`, `getSpace(id) → space|null`,
  `listSpaces() → [{ id, name, bytes, noteCount, updatedAt }]`
  (newest first), `deleteSpace(id)` (local copy + its
  outbox/cursor/applied rows; never implies server deletion).
- Outbox: `enqueueOp(op)`, `listOutbox(spaceId?, limit?)`
  (HLC order, oldest first), `ackOps(opIds)`.
- Cursor: `getCursor(spaceId)`, `setCursor(spaceId, seq, force?)`
  (monotonic; `force` only for snapshot restore).
- `hasApplied(opId)`, `getMeta/setMeta`, `deviceId()` (stable,
  minted once), `getPref/setPref`, `estimate()` (quota readout or
  `null`), `close()`.

The two edit paths are single IndexedDB transactions, so a crash
cannot leave a half-applied edit:

- `localEdit(op)` — apply to the stored space + enqueue in outbox +
  mark applied, atomically. The space must already exist
  (`putSpace` first). Returns `{ applied, reason, space }`. A
  deterministically rejected op (e.g. cycle) is still queued, so
  every device sees and rejects the same op in the same position.
- `applyRemote(spaceId, ops)` — sort by `seq`, skip already-applied
  opIds (including this device's own echoed ops), apply, mark
  applied (rejected ops too: rejection is deterministic), advance
  the cursor to the highest seq seen. Returns
  `{ results, cursor, space }`.

Known limits: `applied` rows are not pruned yet (prune below a
snapshot seq when compaction lands); `listOutbox`/`applyRemote` scan
their stores in memory, fine at hackathon scale, revisit with
indexes if op counts grow. Browser quota/durability behaviour is not
covered by the headless fake-IndexedDB tests and needs an owner
playtest in a real browser.

## Auth table (placeholder until backend lane G)

Signed-out is a fully local app; sign-in is opt-in sync. When the
backend lands, the rules are: private spaces are owner/member only,
reached through role-checked server operations (never direct table
access); public gardens are guest-readable copies in separate public
tables containing only public-safe fields; admin actions need an
admin group; no API-key mode in the client bundle. Email sign-in
only, no SMS. Exact backend generation is an owner decision still
pending — nothing in lane 0/A depends on it.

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
