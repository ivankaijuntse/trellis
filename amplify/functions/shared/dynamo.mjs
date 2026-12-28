/*
 * Shared DynamoDB access for lane G handlers (board #628/#650).
 * Table names arrive via environment variables wired in
 * amplify/backend.ts; the AWS SDK v3 is bundled with the Lambda
 * Node.js runtime, so no dependency is declared for it.
 *
 * All point reads are strongly consistent: role, counter and
 * dedupe decisions must never be made on eventually-consistent
 * data (a stale counter or a missed dedupe anchor duplicates ops).
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';

export const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export const tables = {
  space: process.env.SPACE_TABLE,
  member: process.env.MEMBER_TABLE,
  op: process.env.OP_TABLE,
  dedupe: process.env.DEDUPE_TABLE,
  counter: process.env.COUNTER_TABLE,
  // P3 collab (board #793): invite + presence tables, Lambda-only.
  invite: process.env.INVITE_TABLE,
  inviteCurrent: process.env.INVITE_CURRENT_TABLE,
  presence: process.env.PRESENCE_TABLE,
  // P2 gardens (board #720): public-copy tables, Lambda-only.
  garden: process.env.GARDEN_TABLE,
  gardenNote: process.env.GARDEN_NOTE_TABLE,
  gardenEdge: process.env.GARDEN_EDGE_TABLE,
  searchToken: process.env.SEARCH_TOKEN_TABLE,
  report: process.env.REPORT_TABLE,
  gardenQuota: process.env.GARDEN_QUOTA_TABLE,
};

export function callerId(event) {
  const identity = (event && event.identity) || {};
  // Cognito sub is the identity key everywhere (Space.owner,
  // SpaceMember.userId, actorId). Never email/username.
  return identity.sub || null;
}

export function parseJsonArg(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function getConsistent(table, key) {
  const result = await doc.send(
    new GetCommand({ TableName: table, Key: key, ConsistentRead: true })
  );
  return result.Item || null;
}

export function getSpace(spaceId) {
  return getConsistent(tables.space, { id: spaceId });
}

// Single-row lookup by composite key; no unpaginated member scans.
export function getMember(spaceId, userId) {
  if (!userId) return Promise.resolve(null);
  return getConsistent(tables.member, { spaceId, userId });
}

export async function getHeadSeq(spaceId) {
  const item = await getConsistent(tables.counter, { spaceId });
  return item ? item.nextSeq || 0 : 0;
}

// Dedupe anchors: one row per accepted op, keyed spaceId+opId,
// written transactionally with the counter (see appendOps handler).
export function getAnchor(spaceId, opId) {
  return getConsistent(tables.dedupe, { spaceId, opId });
}

export function getOp(spaceId, seq) {
  return getConsistent(tables.op, { spaceId, seq });
}

export function opToEnvelope(item) {
  return {
    v: item.v || 1,
    opId: item.opId,
    spaceId: item.spaceId,
    deviceId: item.deviceId,
    actorId: item.actorId || null,
    hlc: JSON.parse(item.hlcJson),
    type: item.type,
    payload: JSON.parse(item.payloadJson),
    clientTs: item.clientTs,
    seq: item.seq,
  };
}
