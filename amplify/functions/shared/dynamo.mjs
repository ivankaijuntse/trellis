/*
 * Shared DynamoDB access for lane G handlers (board #628).
 * Table names arrive via environment variables wired in
 * amplify/backend.ts; the AWS SDK v3 is bundled with the Lambda
 * Node.js runtime, so no dependency is declared for it.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';

export const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export const tables = {
  space: process.env.SPACE_TABLE,
  member: process.env.MEMBER_TABLE,
  op: process.env.OP_TABLE,
  counter: process.env.COUNTER_TABLE,
};

export const OP_BY_OPID_INDEX = process.env.OP_BY_OPID_INDEX || 'byOpId';

export function callerId(event) {
  const identity = (event && event.identity) || {};
  return identity.sub || identity.username || null;
}

export function parseJsonArg(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

export async function getSpace(spaceId) {
  const result = await doc.send(
    new GetCommand({ TableName: tables.space, Key: { id: spaceId } })
  );
  return result.Item || null;
}

export async function listMembers(spaceId) {
  const result = await doc.send(
    new QueryCommand({
      TableName: tables.member,
      KeyConditionExpression: 'spaceId = :spaceId',
      ExpressionAttributeValues: { ':spaceId': spaceId },
    })
  );
  return result.Items || [];
}

export async function getHeadSeq(spaceId) {
  const result = await doc.send(
    new GetCommand({ TableName: tables.counter, Key: { spaceId } })
  );
  return result.Item ? result.Item.nextSeq || 0 : 0;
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
