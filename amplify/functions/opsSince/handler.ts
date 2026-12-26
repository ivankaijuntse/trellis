import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { Schema } from '../../data/resource';
// @ts-expect-error plain-JS shared core, bundled by Amplify/esbuild
import { clampCursor, clampLimit, roleFor, canRead, requireRole, codedError } from '../shared/ops-core.mjs';
// @ts-expect-error plain-JS shared helpers, bundled by Amplify/esbuild
import { doc, tables, callerId, getSpace, getMember, getHeadSeq, opToEnvelope } from '../shared/dynamo.mjs';

/*
 * opsSince(spaceId, cursorSeq, limit) — board #617/#628.
 * The correctness path for sync: ascending seq page after the
 * client's cursor, limit clamped to 200. No subscription in P1
 * (membership cannot be checked there); pull is the only path.
 */
export const handler: Schema['opsSince']['functionHandler'] = async (event) => {
  const spaceId = event.arguments.spaceId;
  const cursor = clampCursor(event.arguments.cursorSeq ?? 0);
  const limit = clampLimit(event.arguments.limit ?? undefined);

  const userId = callerId(event);
  const [space, member, headSeq] = await Promise.all([
    getSpace(spaceId),
    getMember(spaceId, userId),
    getHeadSeq(spaceId),
  ]);
  requireRole(roleFor({ space, member, userId }), canRead, 'read');
  if (cursor > headSeq) {
    // Client cursor is ahead of the server log (wrong space, reset
    // backend, or corruption): signal explicitly instead of
    // returning an empty page that looks like "caught up".
    throw codedError(
      'CURSOR_AHEAD',
      'cursor ' + cursor + ' is ahead of headSeq ' + headSeq
    );
  }

  const page = await doc.send(
    new QueryCommand({
      TableName: tables.op,
      KeyConditionExpression: 'spaceId = :spaceId AND seq > :cursor',
      ExpressionAttributeValues: { ':spaceId': spaceId, ':cursor': cursor },
      ScanIndexForward: true,
      Limit: limit,
      // Strongly consistent like the point reads (board #660):
      // an eventually-consistent page could skip a just-written
      // seq while returning later ones, and a client advancing
      // its cursor past the gap would lose that op.
      ConsistentRead: true,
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
