import { TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { Schema } from '../../data/resource';
// @ts-expect-error plain-JS shared core, bundled by Amplify/esbuild
import { validateBatch, planAppend, roleFor, canAppend, requireRole, codedError, opHash, uniqueBySeq, writeOpRows } from '../shared/ops-core.mjs';
// @ts-expect-error plain-JS shared helpers, bundled by Amplify/esbuild
import { doc, tables, callerId, parseJsonArg, getSpace, getMember, getHeadSeq, getAnchor, getOp } from '../shared/dynamo.mjs';

/*
 * appendOps(spaceId, ops) — board #617/#628, hardened #650/#660.
 *
 * Dedupe is anchored, not indexed: each accepted op gets an
 * OpDedupe row keyed spaceId+opId, written in the same transaction
 * as the counter increment, with a conditional put. Anchor reads
 * are strongly consistent, so a lost response or a concurrent
 * retry can never assign a second seq to the same opId (the old
 * eventually-consistent GSI lookup could). Op rows are written in
 * a second transaction (counter + 50 anchors + 50 ops would exceed
 * DynamoDB's 100-item transaction limit); if a crash lands between
 * the two, the client's retry finds the anchors, verifies the op
 * hash, and repairs any missing op rows at their anchored seq.
 */
function opItem(spaceId: string, userId: string, op: any, now: string) {
  return {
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
  };
}

export const handler: Schema['appendOps']['functionHandler'] = async (event) => {
  const spaceId = event.arguments.spaceId;
  const ops = parseJsonArg(event.arguments.ops);
  const userId = callerId(event);

  // Role check before payload validation: an unauthorized caller
  // learns nothing about op shapes, and validation cost is only
  // spent on callers who may append.
  const [space, member] = await Promise.all([
    getSpace(spaceId),
    getMember(spaceId, userId),
  ]);
  requireRole(roleFor({ space, member, userId }), canAppend, 'append to');
  validateBatch(spaceId, ops, Date.now());

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const headSeq = await getHeadSeq(spaceId);
    const anchors = await Promise.all(
      ops.map((op: any) => getAnchor(spaceId, op.opId))
    );
    const existingByOpId = new Map<string, number>();
    ops.forEach((op: any, i: number) => {
      const anchor = anchors[i];
      if (!anchor) return;
      if (anchor.opHash !== opHash(op)) {
        throw codedError(
          'BAD_OP',
          'opId ' + op.opId + ' was already used with different content'
        );
      }
      existingByOpId.set(op.opId, anchor.seq);
    });

    const plan = planAppend({ existingByOpId, headSeq, ops });
    const now = new Date().toISOString();

    if (plan.newOps.length > 0) {
      try {
        // Transaction 1: counter + dedupe anchors (<= 51 items).
        await doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: tables.counter,
                  Key: { spaceId },
                  UpdateExpression:
                    'SET nextSeq = :next, updatedAt = :now, ' +
                    'createdAt = if_not_exists(createdAt, :now), ' +
                    '#typename = if_not_exists(#typename, :typename)',
                  ConditionExpression:
                    'attribute_not_exists(nextSeq) OR nextSeq = :expected',
                  ExpressionAttributeNames: { '#typename': '__typename' },
                  ExpressionAttributeValues: {
                    ':next': plan.headSeq,
                    ':expected': headSeq,
                    ':now': now,
                    ':typename': 'SpaceCounter',
                  },
                },
              },
              ...plan.newOps.map((op: any) => ({
                Put: {
                  TableName: tables.dedupe,
                  Item: {
                    __typename: 'OpDedupe',
                    spaceId,
                    opId: op.opId,
                    seq: op.seq,
                    opHash: opHash(op),
                    actorId: userId,
                    createdAt: now,
                    updatedAt: now,
                  },
                  ConditionExpression: 'attribute_not_exists(opId)',
                },
              })),
            ],
          })
        );
      } catch (err: any) {
        if (err && err.name === 'TransactionCanceledException' && attempt < 2) {
          continue; // lost a race: re-read anchors/counter, re-plan
        }
        throw err;
      }
    }

    // Transaction 2: op rows for new ops, plus repair of anchored
    // ops whose row is missing (crash between transactions).
    // Anchored ops are deduped by opId first (board #660): a
    // duplicate in the batch must not enter the write twice.
    // actorId always comes from the caller (new ops) or the
    // anchor (repairs), never from the client op.
    const anchoredByOpId = new Map<string, any>();
    ops.forEach((op: any, i: number) => {
      if (existingByOpId.has(op.opId) && !anchoredByOpId.has(op.opId)) {
        anchoredByOpId.set(op.opId, { op, anchor: anchors[i] });
      }
    });
    const missing = (
      await Promise.all(
        [...anchoredByOpId.values()].map(async ({ op, anchor }: any) => {
          const seq = existingByOpId.get(op.opId);
          const row = await getOp(spaceId, seq);
          if (row && row.opId !== op.opId) {
            throw codedError(
              'TRANSIENT',
              'seq ' + seq + ' already holds a different op'
            );
          }
          return row
            ? null
            : Object.assign({}, op, { seq, actorId: anchor.actorId });
        })
      )
    ).filter(Boolean);
    const toWrite = uniqueBySeq([
      ...plan.newOps.map((op: any) =>
        Object.assign({}, op, { actorId: userId })
      ),
      ...missing,
    ]);
    // Never swallow a cancelled write as success (board #660):
    // writeOpRows re-reads, retries only the rows still missing,
    // and throws TRANSIENT if they cannot be landed, so accepted
    // seqs always have their op rows behind them.
    await writeOpRows(toWrite, {
      transact: (rows: any[]) =>
        doc.send(
          new TransactWriteCommand({
            TransactItems: rows.map((op: any) => ({
              Put: {
                TableName: tables.op,
                Item: opItem(spaceId, op.actorId, op, now),
                ConditionExpression: 'attribute_not_exists(seq)',
              },
            })),
          })
        ),
      readRow: (op: any) => getOp(spaceId, op.seq),
    });
    return { spaceId, headSeq: plan.headSeq, results: plan.results };
  }
  throw codedError('TRANSIENT', 'appendOps contention retry exhausted');
};
