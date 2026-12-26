# Trellis backend (Amplify Gen 2) — lane G, board #628

Code only. **Agents do not deploy this and hold no AWS credentials.**
The owner deploys via their skill agent (Claude Code / Codex with the
Amplify skill, board #589) and approves stack creation. Design:
board #617. Client transport interface: board #627 (`appendOps` /
`opsSince` / `onOp`).

What this defines:

- `auth/` — Cognito user pool, email sign-in + verification, no SMS,
  no social providers, `Admins` group placeholder for P2 takedown.
- `data/` — AppSync GraphQL + DynamoDB on-demand. Models `Space`
  (owner-authorized), `SpaceMember`, `Op` (key `spaceId+seq`, GSI
  `byOpId`), `SpaceCounter`, `SnapshotMeta`. Op/member/counter
  tables grant **no client access**; private spaces are reached
  only through the role-checked `appendOps` mutation and `opsSince`
  query. No guest access, no API-key mode. `onOp` subscription is a
  pull hint filtered by `spaceId`, payload carries opIds/seqs only.
- `functions/appendOps` — verifies owner/editor role, dedupes by
  `opId`, assigns monotonic per-space `seq`, writes counter + ops in
  one DynamoDB transaction; batch cap 50 ops / 256KB.
- `functions/opsSince` — owner/editor/viewer read, ascending cursor
  page, limit clamped to 200.
- `functions/shared/ops-core.mjs` — pure rules (validation, dedupe,
  seq planning, roles, compaction thresholds), unit-tested by
  `tests/backend.test.cjs`.
- `storage/` — snapshot bucket, owner-scoped paths. Compaction
  (snapshot when >1,000 ops since snapshot or >7 days) is **not**
  implemented yet: materializing a space server-side needs the
  model apply logic, deferred until after first deploy proves the
  op log. Threshold logic is in `ops-core.mjs` (`needsCompaction`).

Free-tier avoid list (board #617), verified absent from this code:
no OpenSearch, no AppSync cache, no WAF, no SMS, no NAT/VPC Lambda,
no Cognito advanced security. Expected cost at hackathon scale:
$0–5/month (AppSync/DynamoDB/Lambda/Cognito free tiers; DynamoDB
on-demand bills from the first request but at cents scale).

## Owner deploy handoff

Prerequisites: AWS profile for the intended account with region
**us-east-2** (matches the current preview), Node 20+.

1. Install backend tooling (adds `package.json` devDependencies;
   agents left this to the deploy step so versions are current):

   ```sh
   npm install --save-dev @aws-amplify/backend @aws-amplify/backend-cli typescript @types/node
   npm install aws-amplify
   ```

2. Typecheck / synth before creating anything:

   ```sh
   npx tsc --noEmit -p amplify/tsconfig.json
   ```

   Known unverified points for the skill agent to confirm at synth
   time (this code was written without deploying): the
   `a.subscription().for(...)` + `receive.js` filter shape, the
   `byOpId` GSI name as generated, `allow.resource(...)` on
   Lambda-only models, and table env-var wiring in `backend.ts`
   (functions are in the `data` resource group to avoid circular
   stack dependencies). Fix forward in a follow-up PR if synth
   disagrees; do not hand-edit generated resources in the console.

3. Sandbox first (one sandbox max, it is a full second copy of
   every table/pool):

   ```sh
   npx ampx sandbox --profile <profile>
   ```

   This creates the stack and writes `amplify_outputs.json`.
   Expected outputs: `auth.user_pool_id`, `auth.user_pool_client_id`,
   `auth.aws_region` (`us-east-2`), `data.url` (AppSync GraphQL
   endpoint), `data.aws_region`, `storage.bucket_name`,
   `storage.aws_region`. Do not commit `amplify_outputs.json` with
   sandbox values; the production outputs are generated per branch.

4. Budget alerts **before** production: AWS Billing → Budgets →
   create monthly cost budgets at **$5** and **$20** with email
   alerts to the owner. Confirm both exist; this is the guardrail
   that makes every other cost estimate safe to be wrong.

5. Sign-up smoke test against the sandbox outputs: create an
   account with email + password, enter the emailed confirmation
   code, sign in, create a `Space`, call `appendOps` with one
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
S3 snapshot storage, Cognito beyond 10,000 MAU, Amplify hosting
build minutes/transfer. The $5/$20 alerts above are the tripwire.
