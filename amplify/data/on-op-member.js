/*
 * onOp subscription authorization, step 2 of 2 (board #793).
 *
 * AppSync JS pipeline resolver function against the raw internal
 * SpaceMember table (data source SpaceMemberDS, read-only, wired
 * in amplify/backend.ts). Owners (stashed by on-op-space.js) and
 * editor/viewer members may subscribe; everyone else is rejected
 * before any event can be delivered. The enhanced subscription
 * filter then scopes delivery to exactly this spaceId — without
 * it, setting a filter would broadcast every appendOps result to
 * every authorized subscriber. Payload is AppendOpsResult
 * ({spaceId, headSeq, results:[{opId, seq}]}) only: a wake-up
 * hint, never op content; clients pull by cursor via the
 * role-checked opsSince query, which stays the correctness path.
 * Membership is checked at subscribe time; a removed member's
 * live subscription can still receive seq/opId hints until it
 * reconnects, but opsSince refuses them the content.
 */
import { util, extensions } from '@aws-appsync/utils';

export function request(ctx) {
  if (!ctx.identity || !ctx.identity.sub) util.unauthorized();
  return {
    operation: 'GetItem',
    key: util.dynamodb.toMapValues({
      spaceId: ctx.args.spaceId,
      userId: ctx.identity.sub,
    }),
    consistentRead: true,
  };
}

export function response(ctx) {
  if (ctx.error) util.error(ctx.error.message, ctx.error.type);
  const role = ctx.result && ctx.result.role;
  const isMember =
    role === 'owner' || role === 'editor' || role === 'viewer';
  if (!ctx.stash.isOwner && !isMember) util.unauthorized();
  extensions.setSubscriptionFilter(
    util.transform.toSubscriptionFilter({
      spaceId: { eq: ctx.args.spaceId },
    })
  );
  return null;
}
