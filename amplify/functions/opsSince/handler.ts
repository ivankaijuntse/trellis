import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { Schema } from '../../data/resource';
// @ts-expect-error plain-JS shared core, bundled by Amplify/esbuild
import { clampCursor, clampLimit, roleFor, canRead, requireRole } from '../shared/ops-core.mjs';
// @ts-expect-error plain-JS shared helpers, bundled by Amplify/esbuild
import { doc, tables, callerId, getSpace, listMembers, getHeadSeq, opToEnvelope } from '../shared/dynamo.mjs';

/*
 * opsSince(spaceId, cursorSeq, limit) — board #617/#628.
 * The correctness path for sync: ascending seq page after the
 * client's cursor, limit clamped to 200. The onOp subscription is
 * only a hint to call this sooner.
 */
export const handler: Schema['opsSince']['functionHandler'] = async (event) => {
  const spaceId = event.arguments.spaceId;
  const cursor = clampCursor(event.arguments.cursorSeq ?? 0);
  const limit = clampLimit(event.arguments.limit ?? undefined);

  const userId = callerId(event);
  const [space, members, headSeq] = await Promise.all([
    getSpace(spaceId),
    listMembers(spaceId),
    getHeadSeq(spaceId),
  ]);
  requireRole(roleFor({ space, members, userId }), canRead, 'read');

  const page = await doc.send(
    new QueryCommand({
      TableName: tables.op,
      KeyConditionExpression: 'spaceId = :spaceId AND seq > :cursor',
      ExpressionAttributeValues: { ':spaceId': spaceId, ':cursor': cursor },
      ScanIndexForward: true,
      Limit: limit,
    })
  );
  const ops = (page.Items || []).map(opToEnvelope);
  const lastSeq = ops.length ? ops[ops.length - 1].seq : cursor;
  return {
    spaceId,
    headSeq,
    hasMore: Boolean(page.LastEvaluatedKey) || headSeq > lastSeq,
    ops,
  };
};
