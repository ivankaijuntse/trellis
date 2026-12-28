# Trellis backend (Amplify Gen 2) — lane G, board #628

Code only. **Agents do not deploy this and hold no AWS credentials.**
The owner deploys via their skill agent (Claude Code / Codex with the
Amplify skill, board #589) and approves stack creation. Design:
board #617. Client transport interface: board #627 (`appendOps` /
`opsSince` / `onOp`).

What this defines:

- `auth/` — Cognito user pool, email sign-in + verification, no SMS,
  no social providers, `Admins` group gating P2 garden moderation
  (board #720).
- `data/` — AppSync GraphQL + DynamoDB on-demand. `Space` is the
  only GraphQL model (owner-authorized via
  `allow.owner().identityClaim('sub')`; `Space.owner` holds the
  Cognito **sub**, as does `SpaceMember.userId`). `SpaceMember`,
  `Op` (key `spaceId+seq`), `OpDedupe` (strongly-consistent
  dedupe anchors keyed `spaceId+opId`, written transactionally
  with the counter), and `SpaceCounter` (sole source of
  `headSeq`) are raw internal DynamoDB tables defined in
  `backend.ts`, with **no GraphQL surface at all**; private spaces are
  reached only through the role-checked `appendOps` mutation and
  `opsSince` query (opsSince is read-only at IAM level too). No
  API-key mode, and **no subscription**: a
  spaceId-only filter would leak opIds/seqs to any signed-in user,
  and membership cannot be checked in a subscription resolver, so
  clients pull by cursor until a membership-checked design exists.
- `functions/appendOps` — verifies owner/editor role, dedupes by
  `opId`, assigns monotonic per-space `seq`, writes counter + ops in
  one DynamoDB transaction; batch cap 50 ops / 256KB.
- `functions/opsSince` — owner/editor/viewer read, ascending cursor
  page, limit clamped to 200.
- `functions/shared/ops-core.mjs` — pure rules (validation, dedupe,
  seq planning, roles, compaction thresholds), unit-tested by
  `tests/backend.test.cjs`.
- `functions/gardens` + `functions/shared/gardens-core.mjs` — P2
  public gardens (board #617 Phase 2, #720), unit-tested by
  `tests/gardens-backend.test.cjs`. Publish is a **copy**: the
  client sends a space snapshot to `publishGarden`, the Lambda
  checks space ownership + verified email + quotas (10 gardens/
  account, 20 publishes/day) + size caps (500 notes, 512KB
  snapshot, 20k-char note bodies) + the operator blocklist
  (`GARDEN_BLOCKLIST` env, comma-separated, set at deploy), then
  whitelists public-safe fields into raw internal tables
  `PublicGarden` (id = slug, first-come; `browse-index` on
  `browseKey`+`updatedAt`, `owner-index`), `PublicNote`,
  `PublicEdge`, `SearchToken` (token postings, no OpenSearch),
  `Report`, and `GardenQuota` — no GraphQL model surface, like
  the P1 internal tables. Guests reach only `browseGardens` /
  `searchGardens` / `getGarden` / `reportGarden` via
  identity-pool IAM (`allow.guest()`; the synthesized
  unauthenticated-role policy lists exactly those four fields);
  hidden gardens are excluded server-side and `ownerId`/
  `spaceId`/email are stripped from every non-admin projection
  (display name only). Search tokenizes title/tags/blurb/note
  titles+bodies (stopwords, ≤3000 postings/garden, ≤200
  postings/token, ≤50 results, all query tokens must match,
  field-weighted ranking). Reports dedupe by distinct reporter
  (account, or hashed source IP only for guests — the client
  `reporterToken` is accepted but never identity, missing IP
  is one shared bucket; 20/day cap)
  and auto-hide at 3 distinct reports; `adminListGardens` /
  `adminHideGarden` / `adminRestoreGarden` /
  `adminSetPublisherBan` need the `Admins` group (resolver
  group check + Lambda re-check); restore clears report rows,
  re-publish never unhides, and unpublish/takedown first
  transitions the garden to non-public `unpublishing`, then
  deletes the public records (a mid-delete failure stays
  non-public and a retry completes it). `myGardens` lists the
  caller's gardens (with `spaceId`) for the publish UI.
- Snapshots/compaction are deferred **whole** (no storage bucket,
  no `SnapshotMeta` model): materializing a space server-side
  needs the model apply logic, deferred until after first deploy
  proves the op log. Threshold logic is in `ops-core.mjs`
  (`needsCompaction`) for when that lane lands.

Free-tier avoid list (board #617), verified absent from this code:
no OpenSearch, no AppSync cache, no WAF, no SMS, no NAT/VPC Lambda,
no Cognito advanced security. Expected cost at hackathon scale:
$0–5/month (AppSync/DynamoDB/Lambda/Cognito free tiers; DynamoDB
on-demand bills from the first request but at cents scale).

## Owner deploy handoff

Prerequisites: AWS profile for the intended account with region
**us-east-2** (matches the current preview), Node 20+.

1. Install the exact-pinned tooling from the committed lockfile
   (board #669/#681; do not install unpinned latest — TypeScript 7
   breaks `@aws-amplify/data-schema` conditional types, so
   identifiers and handler arguments stop typechecking):

   ```sh
   npm ci
   ```

2. Typecheck, synth, and backend tests before creating anything.
   Synth is local only (`amplify/synth.ts`, dummy account/region
   context, no AWS credentials, no deploy) and writes `cdk.out/`:

   ```sh
   npm run typecheck
   npm run synth
   npm run test:backend
   ```

   Architecture notes for the skill agent: the internal tables
   are raw DynamoDB tables from `backend.ts` (no GraphQL models,
   no deny-all rules, no `allow.resource(...)` — that API does
   not exist at model level in `@aws-amplify/backend` 1.25 and a
   schema-level grant would hand the Lambdas GraphQL access to
   every model); the Lambdas reach them directly under the IAM
   grants in `backend.ts` (opsSince read-only), with table names
   wired via env vars (functions are in the `data` resource
   group to avoid circular stack dependencies). `Space` stays
   owner-only via `identityClaim('sub')`; no guest/API-key mode.
   Fix forward in a follow-up PR if synth disagrees; do not
   hand-edit generated resources in the console.

3. Sandbox first (one sandbox max, it is a full second copy of
   every table/pool):

   ```sh
   npx ampx sandbox --profile <profile>
   ```

   This creates the stack and writes `amplify_outputs.json`.
   Expected outputs: `auth.user_pool_id`, `auth.user_pool_client_id`,
   `auth.aws_region` (`us-east-2`), `data.url` (AppSync GraphQL
   endpoint), `data.aws_region`. Do not commit `amplify_outputs.json` with
   sandbox values; the production outputs are generated per branch.

4. Budget alerts **before** production: AWS Billing → Budgets →
   create monthly cost budgets at **$5** and **$20** with email
   alerts to the owner. Confirm both exist; this is the guardrail
   that makes every other cost estimate safe to be wrong.

5. Sign-up smoke test against the sandbox outputs: create an
   account with email + password, enter the emailed confirmation
   code, sign in, create a `Space` and assert the stored
   `Space.owner` equals the signed-in user's Cognito **sub** (not
   email/username — role checks compare subs), call `appendOps` with one
   `note.create` op, call `opsSince` with cursor 0 and confirm the
   op returns with `seq: 1`; re-send the same op and confirm
   `deduped: true` with the same seq; confirm a second account
   gets `FORBIDDEN` from both operations on that space.

6. Delete the sandbox when done testing:

   ```sh
   npx ampx sandbox delete --profile <profile>
   ```

   **Warning:** sandbox deletion destroys its tables and user pool
   (test data only — never point real users at a sandbox), and a
   forgotten sandbox keeps billing DynamoDB/AppSync minimums.
   Production is one branch environment; do not create extra
   branch backends casually, each is another full copy.

7. Production: connect the repo branch in the Amplify console (or
   `ampx pipeline-deploy` in CI) with the same us-east-2 profile,
   approve stack creation, generate branch outputs, and hand
   `amplify_outputs.json` values to the client wiring lane. The
   existing Gen 3 static preview (`amplify.jsonc`) is a separate
   deployment; do not mix Gen 2 backend outputs into it until the
   client transport swap is reviewed.

What could bill: AppSync operations/realtime beyond free tier,
DynamoDB on-demand reads/writes + storage, Lambda beyond free tier,
Cognito beyond 10,000 MAU, Amplify hosting
build minutes/transfer. The $5/$20 alerts above are the tripwire.

## P2 gardens redeploy + verify (board #720, owner/Codex)

Code-only change: six new DynamoDB tables, one Lambda, eleven
custom operations. No new AWS services (no OpenSearch/cache/WAF/
SMS), so the free-tier avoid list still holds.

1. Pre-deploy gate from the repo root: `npm ci`,
   `npm run typecheck`, `npm run synth`, `npm run test:backend`,
   `npm test` — all green before deploying.
2. Optionally set the publish blocklist for the deploy
   environment: `GARDEN_BLOCKLIST=term1,term2` (comma-separated;
   unset = no term filtering). It is read at synth/deploy time
   into the gardens Lambda env; changing it means redeploying.
3. Redeploy the backend the same way P1 shipped (skill agent /
   `ampx pipeline-deploy` for the preview branch, us-east-2),
   approve the new tables/Lambda/operations, then place the
   regenerated `amplify_outputs.json` at `public/amplify_outputs.json`
   in the uploaded tree and redeploy the frontend. The outputs
   now also carry the identity pool id the signed-out garden
   calls sign with — there is no API key to distribute.
4. Add your own account to the Cognito `Admins` group (console:
   user pool → Groups → Admins → add user), then sign out/in so
   the ID token carries `cognito:groups`. Nobody else gets the
   group; membership is never granted from the client.
5. Set the takedown/report contact email the frontend shows on
   garden pages/footer (frontend lane #721 owns the string;
   confirm it is a monitored inbox before announcing gardens).
6. Verify, in order: (a) signed-in verified account publishes a
   garden; it appears in `myGardens` with `publishedSeq` set;
   (b) signed-out browser browses/searches/opens it (guest
   identity-pool signing) and sees display name only — no owner
   email/sub/spaceId anywhere in the responses; (c) a second
   account cannot publish over the same slug or unpublish it;
   (d) three distinct reporters (e.g. signed-out + two accounts)
   auto-hide it: browse/search/get return nothing signed-out;
   (e) admin restore makes it visible again and the next report
   counts from 1; (f) unpublish removes it everywhere while the
   private space still syncs normally; (g) re-publish after an
   edit updates the snapshot and `publishedSeq` and old search
   terms stop matching.
