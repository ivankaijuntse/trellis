import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import type { Schema } from '../../data/resource';
// @ts-expect-error plain-JS shared core, bundled by Amplify/esbuild
import { createCollabService, dispatchCollabOperation } from '../shared/collab-core.mjs';
// @ts-expect-error plain-JS shared helpers, bundled by Amplify/esbuild
import { doc, tables, getSpace, getMember } from '../shared/dynamo.mjs';

/*
 * Collaboration operations (board #617 Phase 3, #793): one Lambda
 * behind every member/invite/presence custom query/mutation,
 * dispatching on fieldName. All rules live in
 * shared/collab-core.mjs; this file is the DynamoDB store adapter
 * + caller extraction. Tables are raw internal (no GraphQL model
 * surface), reached only through these authenticated operations;
 * appendOps/opsSince/onOp enforce the same membership for op
 * write/read/subscribe.
 */

async function queryAll(params: any, limit: number) {
  const items: any[] = [];
  let startKey: any;
  do {
    const page: any = await doc.send(
      new QueryCommand({
        ...params,
        Limit: limit - items.length,
        ExclusiveStartKey: startKey,
      })
    );
    items.push(...(page.Items || []));
    startKey = page.LastEvaluatedKey;
  } while (startKey && items.length < limit);
  return items.slice(0, limit);
}

const store = {
  getMember(spaceId: string, userId: string) {
    return getMember(spaceId, userId);
  },
  listMembers(spaceId: string) {
    return queryAll(
      {
        TableName: tables.member,
        KeyConditionExpression: 'spaceId = :spaceId',
        ExpressionAttributeValues: { ':spaceId': spaceId },
        ConsistentRead: true,
      },
      1000
    );
  },
  async putMember(row: any) {
    await doc.send(new PutCommand({ TableName: tables.member, Item: row }));
  },
  async deleteMember(spaceId: string, userId: string) {
    await doc.send(
      new DeleteCommand({ TableName: tables.member, Key: { spaceId, userId } })
    );
  },
  async createInvite(row: any) {
    try {
      await doc.send(
        new PutCommand({
          TableName: tables.invite,
          Item: row,
          ConditionExpression: 'attribute_not_exists(tokenHash)',
        })
      );
      return true;
    } catch (err: any) {
      if (err && err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  },
  async getInviteByHash(tokenHash: string) {
    const result: any = await doc.send(
      new GetCommand({
        TableName: tables.invite,
        Key: { tokenHash },
        ConsistentRead: true,
      })
    );
    return result.Item || null;
  },
  listInvites(spaceId: string) {
    // space-index GSI (spaceId + createdAt). Eventually consistent
    // is acceptable here: the list drives owner display, revoke
    // lookup and the pending cap, never an authorization decision
    // (accept reads the invite row itself, strongly consistent).
    return queryAll(
      {
        TableName: tables.invite,
        IndexName: 'space-index',
        KeyConditionExpression: 'spaceId = :spaceId',
        ExpressionAttributeValues: { ':spaceId': spaceId },
      },
      1000
    );
  },
  async deleteInvite(tokenHash: string) {
    await doc.send(
      new DeleteCommand({ TableName: tables.invite, Key: { tokenHash } })
    );
  },
  async acceptInvite({ tokenHash, nowEpoch, member }: any) {
    // Single-use, atomically: the invite row is deleted only if
    // it still exists and is unexpired at transaction time, and
    // the member row lands in the same transaction. A concurrent
    // second accept cancels and reports INVITE_INVALID.
    try {
      await doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Delete: {
                TableName: tables.invite,
                Key: { tokenHash },
                ConditionExpression:
                  'attribute_exists(tokenHash) AND expiresAtEpoch > :now',
                ExpressionAttributeValues: { ':now': nowEpoch },
              },
            },
            {
              Put: { TableName: tables.member, Item: member },
            },
          ],
        })
      );
      return true;
    } catch (err: any) {
      if (err && err.name === 'TransactionCanceledException') return false;
      throw err;
    }
  },
  async getPresence(spaceId: string, userId: string) {
    const result: any = await doc.send(
      new GetCommand({
        TableName: tables.presence,
        Key: { spaceId, userId },
        ConsistentRead: true,
      })
    );
    return result.Item || null;
  },
  listPresence(spaceId: string) {
    return queryAll(
      {
        TableName: tables.presence,
        KeyConditionExpression: 'spaceId = :spaceId',
        ExpressionAttributeValues: { ':spaceId': spaceId },
        ConsistentRead: true,
      },
      1000
    );
  },
  async putPresence(row: any) {
    await doc.send(new PutCommand({ TableName: tables.presence, Item: row }));
  },
  async deletePresence(spaceId: string, userId: string) {
    await doc.send(
      new DeleteCommand({
        TableName: tables.presence,
        Key: { spaceId, userId },
      })
    );
  },
};

const service = createCollabService({ store, getSpace });

function callerFromEvent(event: any) {
  const identity = (event && event.identity) || {};
  const claims = identity.claims || {};
  return {
    // Cognito sub is the identity key everywhere; the email claim
    // is used only to bind invite acceptance to the invited
    // address, and only when Cognito marks it verified.
    userId: identity.sub || null,
    email: typeof claims.email === 'string' ? claims.email : null,
    emailVerified:
      claims.email_verified === true || claims.email_verified === 'true',
  };
}

export const handler = async (event: any) => {
  // Dispatch lives in collab-core (board #787): the deployed
  // AppSync resolver supplies event.fieldName, not
  // event.info.fieldName; both are accepted there and pinned by
  // event-shape regression tests for every operation.
  return dispatchCollabOperation(service, callerFromEvent(event), event);
};

// Schema-typed re-export so a renamed operation in data/resource.ts
// fails typecheck here instead of at deploy time.
export type CollabOperations = Pick<
  Schema,
  | 'listSpaceMembers'
  | 'createSpaceInvite'
  | 'listSpaceInvites'
  | 'revokeSpaceInvite'
  | 'acceptSpaceInvite'
  | 'updateSpaceMember'
  | 'removeSpaceMember'
  | 'listPresence'
  | 'heartbeatPresence'
>;
