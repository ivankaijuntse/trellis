import { TransactWriteCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { Schema } from '../../data/resource';
// @ts-expect-error plain-JS shared core, bundled by Amplify/esbuild
import { validateBatch, planAppend, roleFor, canAppend, requireRole } from '../shared/ops-core.mjs';
// @ts-expect-error plain-JS shared helpers, bundled by Amplify/esbuild
import { doc, tables, OP_BY_OPID_INDEX, callerId, parseJsonArg, getSpace, listMembers, getHeadSeq } from '../shared/dynamo.mjs';

/*
 * appendOps(spaceId, ops) — board #617/#628.
 * Verifies owner/member edit role, dedupes by opId, assigns
 * monotonic per-space seq and persists the batch in ONE DynamoDB
 * transaction (counter increment + op puts), so a crash or a
 * concurrent append can never leave a gap or a double-assign.
 * Concurrent appends race on the counter condition; the loser
 * re-plans (picking up dedupe state) and retries.
 */
export const handler: Schema['appendOps']['functionHandler'] = async (event) => {
  const spaceId = event.arguments.spaceId;
  const ops = parseJsonArg(event.arguments.ops);
  validateBatch(spaceId, ops);

  const userId = callerId(event);
  const [space, members] = await Promise.all([getSpace(spaceId), listMembers(spaceId)]);
  requireRole(roleFor({ space, members, userId }), canAppend, 'append to');

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const headSeq = await getHeadSeq(spaceId);
    const existingByOpId: Record<string, number> = {};
    await Promise.all(
      ops.map(async (op: { opId: string }) => {
        const found = await doc.send(
          new QueryCommand({
            TableName: tables.op,
            IndexName: OP_BY_OPID_INDEX,
            KeyConditionExpression: 'opId = :opId',
            ExpressionAttributeValues: { ':opId': op.opId },
            Limit: 1,
          })
        );
        const item = (found.Items || [])[0];
        // Dedupe is per-space: an opId seen in another space is a
        // client bug, not a duplicate of this space's op.
        if (item && item.spaceId === spaceId) existingByOpId[op.opId] = item.seq;
      })
    );

    const plan = planAppend({ existingByOpId, headSeq, ops });
    if (plan.newOps.length === 0) {
      return { spaceId, headSeq: plan.headSeq, results: plan.results };
    }

    const now = new Date().toISOString();
    try {
      await doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: tables.counter,
                Key: { spaceId },
                UpdateExpression: 'SET nextSeq = :next, updatedAt = :now',
                ConditionExpression:
                  'attribute_not_exists(nextSeq) OR nextSeq = :expected',
                ExpressionAttributeValues: {
                  ':next': plan.headSeq,
                  ':expected': headSeq,
                  ':now': now,
                },
              },
            },
            ...plan.newOps.map((op: any) => ({
              Put: {
                TableName: tables.op,
                Item: {
                  __typename: 'Op',
                  spaceId,
                  seq: op.seq,
                  opId: op.opId,
                  actorId: userId,
                  deviceId: op.deviceId,
                  type: op.type,
                  payloadJson: JSON.stringify(op.payload),
                  hlcJson: JSON.stringify(op.hlc),
                  clientTs: op.clientTs,
                  v: op.v,
                  createdAt: now,
                  updatedAt: now,
                },
                ConditionExpression: 'attribute_not_exists(seq)',
              },
            })),
          ],
        })
      );
      return { spaceId, headSeq: plan.headSeq, results: plan.results };
    } catch (err: any) {
      if (err && err.name === 'TransactionCanceledException' && attempt < 2) {
        continue; // lost the counter race: re-read, re-plan, retry
      }
      throw err;
    }
  }
  throw new Error('appendOps: contention retry exhausted');
};
