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

// Condition pinning a member-row Put to the state the core just
// read (memberExpectation in collab-core, boards #801/#810): no
// row read -> the row must still not exist (owner-profile
// creation, first join); row read -> it must still exist with
// the same updatedAt and revision (attribute_not_exists(...)
// for legacy rows without them). Revision is re-minted on every
// successful write, so a same-millisecond demotion — updatedAt
// unchanged — still fails a stale write's condition instead of
// being overwritten by it.
function memberCondition(expected: any) {
  if (!expected || !expected.exists) {
    return { ConditionExpression: 'attribute_not_exists(spaceId)' };
  }
  const parts = ['attribute_exists(spaceId)'];
  const values: any = {};
  if (expected.updatedAt === undefined || expected.updatedAt === null) {
    parts.push('attribute_not_exists(updatedAt)');
  } else {
    parts.push('updatedAt = :expectedUpdatedAt');
    values[':expectedUpdatedAt'] = expected.updatedAt;
  }
  if (expected.revision === undefined || expected.revision === null) {
    parts.push('attribute_not_exists(revision)');
  } else {
    parts.push('revision = :expectedRevision');
    values[':expectedRevision'] = expected.revision;
  }
  return {
    ConditionExpression: parts.join(' AND '),
    ...(Object.keys(values).length
      ? { ExpressionAttributeValues: values }
      : {}),
  };
}

// Consumed/revoked canonical tombstone (board #810): the
// current-invite row is retained, pointing at the spent token,
// until every superseded token has expired. Deleting it would
// make a GSI-lagged superseded token indistinguishable from a
// pre-#803 legacy invite (canonical absent) and redeemable
// again after the replacement was accepted or revoked.
function canonicalTombstone(canonical: any, tokenHash: string, status: string) {
  return {
    __typename: 'SpaceInviteCurrent',
    spaceId: canonical.spaceId,
    email: canonical.email,
    currentTokenHash: tokenHash,
    status,
    updatedAt: canonical.updatedAt,
    expiresAtEpoch: canonical.expiresAtEpoch,
  };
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
  async putMember(row: any, expected?: any) {
    // Conditional on the row state read by the core; false means
    // it changed (or was deleted) concurrently and the core
    // re-reads and retries / reports NOT_FOUND.
    try {
      await doc.send(
        new PutCommand({
          TableName: tables.member,
          Item: row,
          ...(expected ? memberCondition(expected) : {}),
        })
      );
      return true;
    } catch (err: any) {
      if (err && err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  },
  async deleteMember(spaceId: string, userId: string, options?: any) {
    if (!options || !options.decrementMemberCount) {
      await doc.send(
        new DeleteCommand({ TableName: tables.member, Key: { spaceId, userId } })
      );
      return true;
    }
    // Atomic cap maintenance (board #814): delete the member
    // row (conditioned on it still existing, so a concurrent
    // double-remove cannot decrement twice) and decrement the
    // per-space counter row in one transaction. If no counter
    // row exists yet (cap never seeded), delete alone; an
    // accept seeding concurrently from a list that still
    // counted this member can then only overcount by one.
    // False = the member row was already gone, and only that:
    // a cancel is not proof of it (board #819). Concurrent
    // removes, or a remove racing an accept, conflict on the
    // shared counter/member rows and also cancel with
    // TransactionConflict in CancellationReasons (the SDK does
    // not auto-retry transact writes), while the member still
    // exists and retains access. Those retry boundedly,
    // re-reading the counter each attempt so a counter seeded
    // by the racing accept is decremented too; a conflict that
    // outlives the bound, or any other cancel reason, throws
    // instead of reporting NOT_FOUND.
    const counterKey = { spaceId, userId: options.memberCountUserId };
    for (let attempt = 0; ; attempt++) {
      const counter: any = await doc.send(
        new GetCommand({
          TableName: tables.member, Key: counterKey, ConsistentRead: true,
        })
      );
      const items: any[] = [
        {
          Delete: {
            TableName: tables.member,
            Key: { spaceId, userId },
            ConditionExpression: 'attribute_exists(spaceId)',
          },
        },
      ];
      if (counter.Item) {
        items.push({
          Update: {
            TableName: tables.member,
            Key: counterKey,
            UpdateExpression: 'SET memberCount = memberCount - :one',
            ConditionExpression: 'attribute_exists(memberCount)',
            ExpressionAttributeValues: { ':one': 1 },
          },
        });
      }
      try {
        await doc.send(new TransactWriteCommand({ TransactItems: items }));
        return true;
      } catch (err: any) {
        if (!err || err.name !== 'TransactionCanceledException') throw err;
        const reasons: any[] = err.CancellationReasons || [];
        // Conflict first: even alongside a member condition
        // failure, only a clean retry proves the row is gone
        // (and a committed concurrent remove already did the
        // decrement, so the retry cannot double-decrement).
        if (reasons.some((reason: any) =>
          reason && reason.Code === 'TransactionConflict')) {
          if (attempt < 2) continue;
          throw err;
        }
        // Item 0 is the member delete; its condition failing is
        // the only cancel that means already-removed. A counter
        // condition failure or a reasonless cancel leaves the
        // member in place, so it must not read as false.
        if (reasons[0] && reasons[0].Code === 'ConditionalCheckFailed') {
          return false;
        }
        throw err;
      }
    }
  },
  async createInvite(row: any, canonical: any) {
    // Atomic rotation (board #803): the invite row and the
    // canonical current-invite row for (spaceId, email) land in
    // one transaction, so the canonical pointer can never name
    // a token that does not exist, and a superseded token fails
    // the canonical check at acceptance even if the rotating
    // create never enumerated it through the space-index GSI.
    // False = token-hash collision; the core re-mints and the
    // canonical row is untouched by the cancelled transaction.
    try {
      await doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: tables.invite,
                Item: row,
                ConditionExpression: 'attribute_not_exists(tokenHash)',
              },
            },
            {
              Put: {
                TableName: tables.inviteCurrent,
                Item: canonical,
              },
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
  async getCanonicalInvite(spaceId: string, email: string) {
    // Strongly consistent: this read decides whether a token is
    // still the current invite for its address (board #803).
    const result: any = await doc.send(
      new GetCommand({
        TableName: tables.inviteCurrent,
        Key: { spaceId, email },
        ConsistentRead: true,
      })
    );
    return result.Item || null;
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
    // lookup, the pending cap and best-effort rotation cleanup,
    // never an authorization decision (accept reads the invite
    // row and the canonical current-invite row, both strongly
    // consistent — board #803).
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
  async deleteInvite(tokenHash: string, canonical?: any) {
    if (!canonical) {
      await doc.send(
        new DeleteCommand({ TableName: tables.invite, Key: { tokenHash } })
      );
      return;
    }
    // Revoke/consume: delete the invite and replace the
    // canonical row pointing at it with a tombstone in one
    // transaction (board #810). A cancel means the canonical
    // row points at a newer invite (or is absent, legacy):
    // delete only this invite row, never the newer pointer.
    try {
      await doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Delete: {
                TableName: tables.invite,
                Key: { tokenHash },
              },
            },
            {
              Put: {
                TableName: tables.inviteCurrent,
                Item: canonicalTombstone(
                  canonical, tokenHash, canonical.status || 'revoked'),
                ConditionExpression: 'currentTokenHash = :tokenHash',
                ExpressionAttributeValues: { ':tokenHash': tokenHash },
              },
            },
          ],
        })
      );
    } catch (err: any) {
      if (!err || err.name !== 'TransactionCanceledException') throw err;
      await doc.send(
        new DeleteCommand({ TableName: tables.invite, Key: { tokenHash } })
      );
    }
  },
  async acceptInvite({ tokenHash, nowEpoch, member, expectedMember, memberCap, canonical }: any) {
    // Single-use and rotation-safe, atomically: the invite row
    // is deleted only if it still exists and is unexpired at
    // transaction time, the canonical current-invite row must
    // still point at this token as current and is left as a
    // consumed tombstone (boards #803/#810 — a rotation landing
    // mid-accept cancels instead of letting the superseded role
    // through, and a GSI-lagged superseded token cannot redeem
    // afterwards as legacy; a legacy invite with no canonical
    // row conditions on it still being absent), and the member
    // row lands in the same transaction, conditioned on the member state the
    // core read (board #801) so a concurrent demotion/removal
    // cancels instead of being overwritten. A cancel leaves the
    // invite intact; the core re-reads and retries, or reports
    // INVITE_INVALID when the invite was spent/rotated away.
    const canonicalItem = canonical && canonical.expectedTokenHash
      ? {
          Put: {
            TableName: tables.inviteCurrent,
            Item: canonicalTombstone(canonical, tokenHash, 'consumed'),
            ConditionExpression:
              'currentTokenHash = :tokenHash AND ' +
              '(attribute_not_exists(#status) OR #status = :current)',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: {
              ':tokenHash': tokenHash,
              ':current': 'current',
            },
          },
        }
      : {
          ConditionCheck: {
            TableName: tables.inviteCurrent,
            Key: { spaceId: canonical.spaceId, email: canonical.email },
            ConditionExpression: 'attribute_not_exists(spaceId)',
          },
        };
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
            canonicalItem,
            {
              Put: {
                TableName: tables.member,
                Item: member,
                ...memberCondition(expectedMember),
              },
            },
            ...(memberCap
              ? [
                  {
                    Update: {
                      TableName: tables.member,
                      Key: {
                        spaceId: memberCap.spaceId,
                        userId: memberCap.userId,
                      },
                      UpdateExpression:
                        'SET #typename = :typename, ' +
                        'memberCount = if_not_exists(memberCount, :seed) + :one',
                      ConditionExpression:
                        'attribute_not_exists(memberCount) OR memberCount < :cap',
                      ExpressionAttributeNames: { '#typename': '__typename' },
                      ExpressionAttributeValues: {
                        ':typename': 'SpaceMemberCount',
                        ':seed': memberCap.seed,
                        ':one': 1,
                        ':cap': memberCap.max,
                      },
                    },
                  },
                ]
              : []),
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
    // Conditional on no newer heartbeat having landed since the
    // core's throttle read (board #803): a stale in-flight
    // heartbeat cannot overwrite a fresher presence row. False
    // means the fresher row won; the core reports throttled.
    try {
      await doc.send(
        new PutCommand({
          TableName: tables.presence,
          Item: row,
          ConditionExpression:
            'attribute_not_exists(spaceId) OR heartbeatAt < :heartbeatAt',
          ExpressionAttributeValues: { ':heartbeatAt': row.heartbeatAt },
        })
      );
      return true;
    } catch (err: any) {
      if (err && err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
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
