// AppSync JS resolver for the onOp subscription (board #628).
// Filters events to the one space the subscriber asked about; the
// event payload itself is AppendOpsResult (opIds/seqs/headSeq, no
// note content), and clients treat it only as a pull hint.
import { extensions, util } from '@aws-appsync/utils';

export function request(ctx) {
  return { payload: null };
}

export function response(ctx) {
  const spaceId = (ctx.args && ctx.args.spaceId) || ctx.arguments?.spaceId;
  const filter = { spaceId: { eq: spaceId } };
  extensions.setSubscriptionFilter(util.transform.toSubscriptionFilter(filter));
  return null;
}
