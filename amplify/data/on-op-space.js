/*
 * onOp subscription authorization, step 1 of 2 (board #793).
 *
 * AppSync JS pipeline resolver function against the Space model
 * table. A plain spaceId-filtered subscription would leak
 * opIds/seqs to any signed-in user who learns a spaceId, so
 * membership is checked here at subscribe time: this function
 * loads the Space row (strongly consistent) and stashes whether
 * the caller is its owner; on-op-member.js then checks the
 * SpaceMember row, rejects non-members, and sets the enhanced
 * subscription filter. Mirrors authorizeOnOp in
 * amplify/functions/shared/collab-core.mjs, which this runtime
 * cannot import.
 */
import { util } from '@aws-appsync/utils';

export function request(ctx) {
  if (!ctx.identity || !ctx.identity.sub) util.unauthorized();
  return {
    operation: 'GetItem',
    key: util.dynamodb.toMapValues({ id: ctx.args.spaceId }),
    consistentRead: true,
  };
}

export function response(ctx) {
  if (ctx.error) util.error(ctx.error.message, ctx.error.type);
  // Unknown space and non-member are the same answer: subscribing
  // must not become a space-existence oracle.
  if (!ctx.result) util.unauthorized();
  ctx.stash.isOwner = ctx.result.owner === ctx.identity.sub;
  return ctx.result;
}
