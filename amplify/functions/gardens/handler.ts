import {
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { Schema } from '../../data/resource';
// @ts-expect-error plain-JS shared core, bundled by Amplify/esbuild
import { createGardenService } from '../shared/gardens-core.mjs';
// @ts-expect-error plain-JS shared helpers, bundled by Amplify/esbuild
import { doc, tables, parseJsonArg, getSpace, getHeadSeq } from '../shared/dynamo.mjs';

/*
 * Gardens operations (board #617 Phase 2, #720): one Lambda
 * behind every garden custom query/mutation, dispatching on
 * fieldName. All rules live in shared/gardens-core.mjs; this
 * file is the DynamoDB store adapter + caller extraction.
 *
 * Guest reach: browse/search/get/report carry allow.guest()
 * (identity-pool IAM) + allow.authenticated() in the schema.
 * Guests can only reach these operations — the garden tables
 * have no GraphQL model surface at all, exactly like the P1
 * internal tables — and the core strips ownerId/spaceId from
 * every non-admin projection.
 */

async function batchWrite(table: string, puts: any[], deletes: any[]) {
  const requests = [
    ...puts.map((Item) => ({ PutRequest: { Item } })),
    ...deletes.map((Key) => ({ DeleteRequest: { Key } })),
  ];
  for (let i = 0; i < requests.length; i += 25) {
    let chunk = requests.slice(i, i + 25);
    for (let round = 0; round < 4 && chunk.length; round += 1) {
      const result: any = await doc.send(
        new BatchWriteCommand({ RequestItems: { [table]: chunk } })
      );
      chunk = (result.UnprocessedItems && result.UnprocessedItems[table]) || [];
    }
    if (chunk.length) throw new Error('garden table write did not complete');
  }
}

async function queryAll(params: any, limit: number) {
  const items: any[] = [];
  let startKey: any;
  do {
    const page: any = await doc.send(
      new QueryCommand({ ...params, Limit: limit - items.length, ExclusiveStartKey: startKey })
    );
    items.push(...(page.Items || []));
    startKey = page.LastEvaluatedKey;
  } while (startKey && items.length < limit);
  return items.slice(0, limit);
}

async function replaceChildren(
  table: string,
  gardenId: string,
  sortKey: string,
  rows: any[],
  toItem: (row: any) => any
) {
  const existing = await queryAll(
    {
      TableName: table,
      KeyConditionExpression: 'gardenId = :gardenId',
      ExpressionAttributeValues: { ':gardenId': gardenId },
      ProjectionExpression: 'gardenId, ' + sortKey,
      ConsistentRead: true,
    },
    5000
  );
  const keep = new Set(rows.map((row) => toItem(row)[sortKey]));
  const deletes = existing
    .filter((item) => !keep.has(item[sortKey]))
    .map((item) => ({ gardenId, [sortKey]: item[sortKey] }));
  await batchWrite(table, rows.map(toItem), deletes);
}

const store = {
  async getGarden(id: string) {
    const result: any = await doc.send(
      new GetCommand({ TableName: tables.garden, Key: { id }, ConsistentRead: true })
    );
    return result.Item || null;
  },
  async createGarden(garden: any) {
    try {
      await doc.send(
        new PutCommand({
          TableName: tables.garden,
          Item: { __typename: 'PublicGarden', ...garden },
          ConditionExpression: 'attribute_not_exists(id)',
        })
      );
      return true;
    } catch (err: any) {
      if (err && err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  },
  async putGardenIfUnchanged(garden: any, expected: any) {
    // Publish's final write, conditioned on the row still being
    // the one just re-read: a moderation transition (or any
    // write) landing in between fails the condition so the core
    // re-reads and preserves the current status instead of
    // overwriting it with a stale full row. 'status' is a
    // DynamoDB reserved word, hence the attribute name.
    const values: any = {
      ':expectedOwnerId': expected.ownerId,
      ':expectedStatus': expected.status,
    };
    let condition = 'ownerId = :expectedOwnerId AND #status = :expectedStatus';
    if (expected.updatedAt === undefined || expected.updatedAt === null) {
      condition += ' AND attribute_not_exists(updatedAt)';
    } else {
      condition += ' AND updatedAt = :expectedUpdatedAt';
      values[':expectedUpdatedAt'] = expected.updatedAt;
    }
    try {
      await doc.send(
        new PutCommand({
          TableName: tables.garden,
          Item: { __typename: 'PublicGarden', ...garden },
          ConditionExpression: condition,
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: values,
        })
      );
      return true;
    } catch (err: any) {
      if (err && err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  },
  async updateGardenStatus(
    id: string,
    status: string,
    updatedAt: string,
    expectedStatus?: string
  ) {
    // Moderation transitions touch only the moderation fields,
    // so a concurrent republish's manifest/title survive; the
    // row must still exist (no resurrection after unpublish)
    // and, when expectedStatus is given, still hold it.
    const values: any = {
      ':status': status,
      ':browseKey': status === 'published' ? 'published' : 'hidden',
      ':updatedAt': updatedAt,
    };
    let condition = 'attribute_exists(id)';
    if (expectedStatus !== undefined) {
      condition += ' AND #status = :expectedStatus';
      values[':expectedStatus'] = expectedStatus;
    }
    try {
      await doc.send(
        new UpdateCommand({
          TableName: tables.garden,
          Key: { id },
          UpdateExpression:
            'SET #status = :status, browseKey = :browseKey, updatedAt = :updatedAt',
          ConditionExpression: condition,
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: values,
        })
      );
      return true;
    } catch (err: any) {
      if (err && err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  },
  async updateGardenPendingTokens(id: string, pendingJson: string) {
    // Field-only pending-delta write before replaceTokens:
    // records the in-flight attempt's SearchToken keys on the
    // garden row so a crash after the token writes can still
    // be cleaned up by the retry/unpublish. Touches nothing
    // else, so a moderation transition landing during the
    // publish copy survives; a deleted row is not resurrected.
    try {
      await doc.send(
        new UpdateCommand({
          TableName: tables.garden,
          Key: { id },
          UpdateExpression: 'SET pendingTokenDeltaJson = :pending',
          ConditionExpression: 'attribute_exists(id)',
          ExpressionAttributeValues: { ':pending': pendingJson },
        })
      );
      return true;
    } catch (err: any) {
      if (err && err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  },
  async deleteGarden(id: string) {
    await doc.send(new DeleteCommand({ TableName: tables.garden, Key: { id } }));
  },
  listPublished(limit: number) {
    // browseKey is 'published' only while status is published, so
    // hidden gardens are absent from this index by construction.
    return queryAll(
      {
        TableName: tables.garden,
        IndexName: 'browse-index',
        KeyConditionExpression: 'browseKey = :key',
        ExpressionAttributeValues: { ':key': 'published' },
        ScanIndexForward: false,
      },
      limit
    );
  },
  listByOwner(ownerId: string) {
    return queryAll(
      {
        TableName: tables.garden,
        IndexName: 'owner-index',
        KeyConditionExpression: 'ownerId = :ownerId',
        ExpressionAttributeValues: { ':ownerId': ownerId },
        ScanIndexForward: false,
      },
      100
    );
  },
  async listAllGardens(limit: number, startKey?: any) {
    // One scan page; the core pages until nextKey is null, so
    // the moderation list can reach a matching garden anywhere
    // in the table instead of only the first scanned subset.
    // Strongly consistent: publisher-ban enumeration relies on
    // this scan seeing a just-published garden that the
    // eventually-consistent owner-index GSI might not list yet
    // (board #766); both callers are rare admin actions.
    const page: any = await doc.send(
      new ScanCommand({
        TableName: tables.garden,
        Limit: limit,
        ExclusiveStartKey: startKey,
        ConsistentRead: true,
      })
    );
    return { items: page.Items || [], nextKey: page.LastEvaluatedKey || null };
  },
  replaceNotes(gardenId: string, notes: any[]) {
    return replaceChildren(tables.gardenNote, gardenId, 'noteId', notes, (note) => ({
      __typename: 'PublicNote',
      gardenId,
      noteId: note.id,
      title: note.title,
      body: note.body,
      x: note.x,
      y: note.y,
      color: note.color,
      pinned: note.pinned,
      collapsed: note.collapsed,
    }));
  },
  async listNotes(gardenId: string) {
    const items = await queryAll(
      {
        TableName: tables.gardenNote,
        KeyConditionExpression: 'gardenId = :gardenId',
        ExpressionAttributeValues: { ':gardenId': gardenId },
        ConsistentRead: true,
      },
      5000
    );
    return items.map((item) => ({
      id: item.noteId,
      title: item.title,
      body: item.body,
      x: item.x,
      y: item.y,
      color: item.color ?? null,
      pinned: item.pinned === true,
      collapsed: item.collapsed === true,
    }));
  },
  async deleteNotes(gardenId: string) {
    await replaceChildren(tables.gardenNote, gardenId, 'noteId', [], (row) => row);
  },
  replaceEdges(gardenId: string, edges: any[]) {
    return replaceChildren(tables.gardenEdge, gardenId, 'edgeId', edges, (edge) => ({
      __typename: 'PublicEdge',
      gardenId,
      edgeId: edge.id,
      kind: edge.kind,
      fromId: edge.fromId,
      toId: edge.toId,
      tieNote: edge.tieNote,
    }));
  },
  async listEdges(gardenId: string) {
    const items = await queryAll(
      {
        TableName: tables.gardenEdge,
        KeyConditionExpression: 'gardenId = :gardenId',
        ExpressionAttributeValues: { ':gardenId': gardenId },
        ConsistentRead: true,
      },
      5000
    );
    return items.map((item) => ({
      id: item.edgeId,
      kind: item.kind,
      fromId: item.fromId,
      toId: item.toId,
      tieNote: item.tieNote || '',
    }));
  },
  async deleteEdges(gardenId: string) {
    await replaceChildren(tables.gardenEdge, gardenId, 'edgeId', [], (row) => row);
  },
  async replaceTokens(gardenId: string, postings: any[], oldPostings: any[]) {
    const keep = new Set(postings.map((p) => p.token + '|' + p.postingKey));
    // Dedupe by key: oldPostings is the committed+pending
    // manifest union, and a batch delete with a repeated key
    // is a DynamoDB validation error.
    const deleteByKey = new Map();
    for (const p of oldPostings || []) {
      const key = p.token + '|' + p.postingKey;
      if (!keep.has(key)) deleteByKey.set(key, { token: p.token, postingKey: p.postingKey });
    }
    const deletes = [...deleteByKey.values()];
    await batchWrite(
      tables.searchToken,
      postings.map((p) => ({ __typename: 'SearchToken', ...p })),
      deletes
    );
    void gardenId;
  },
  async deleteTokens(postings: any[]) {
    const deleteByKey = new Map();
    for (const p of postings || []) {
      deleteByKey.set(p.token + '|' + p.postingKey, {
        token: p.token,
        postingKey: p.postingKey,
      });
    }
    await batchWrite(tables.searchToken, [], [...deleteByKey.values()]);
  },
  queryToken(token: string, limit: number) {
    return queryAll(
      {
        TableName: tables.searchToken,
        // TOKEN is a DynamoDB reserved word: alias it or every
        // production searchGardens query ValidationExceptions.
        KeyConditionExpression: '#token = :token',
        ExpressionAttributeNames: { '#token': 'token' },
        ExpressionAttributeValues: { ':token': token },
      },
      limit
    );
  },
  async addReport(report: any) {
    try {
      await doc.send(
        new PutCommand({
          TableName: tables.report,
          Item: { __typename: 'Report', ...report },
          ConditionExpression: 'attribute_not_exists(reporterKey)',
        })
      );
      return true;
    } catch (err: any) {
      if (err && err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  },
  listReports(gardenId: string) {
    return queryAll(
      {
        TableName: tables.report,
        KeyConditionExpression: 'gardenId = :gardenId',
        ExpressionAttributeValues: { ':gardenId': gardenId },
        ConsistentRead: true,
      },
      1000
    );
  },
  async deleteReports(gardenId: string) {
    const reports = await store.listReports(gardenId);
    await batchWrite(
      tables.report,
      [],
      reports.map((r: any) => ({ gardenId, reporterKey: r.reporterKey }))
    );
  },
  async countReportsByReporter(reporterKey: string, sinceIso: string) {
    const items = await queryAll(
      {
        TableName: tables.report,
        IndexName: 'reporter-index',
        KeyConditionExpression: 'reporterKey = :key AND createdAt >= :since',
        ExpressionAttributeValues: { ':key': reporterKey, ':since': sinceIso },
      },
      100
    );
    return items.length;
  },
  async incrementPublishQuota(ownerId: string, day: string, limit: number) {
    try {
      await doc.send(
        new UpdateCommand({
          TableName: tables.gardenQuota,
          Key: { ownerId, day },
          UpdateExpression:
            'SET publishCount = if_not_exists(publishCount, :zero) + :one, ' +
            '#typename = if_not_exists(#typename, :typename)',
          ConditionExpression:
            'attribute_not_exists(publishCount) OR publishCount < :limit',
          ExpressionAttributeNames: { '#typename': '__typename' },
          ExpressionAttributeValues: {
            ':zero': 0,
            ':one': 1,
            ':limit': limit,
            ':typename': 'GardenQuota',
          },
        })
      );
      return true;
    } catch (err: any) {
      if (err && err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  },
  async isBanned(ownerId: string) {
    const result: any = await doc.send(
      new GetCommand({
        TableName: tables.gardenQuota,
        Key: { ownerId, day: 'ban' },
        ConsistentRead: true,
      })
    );
    return Boolean(result.Item && result.Item.banned);
  },
  async setBanned(ownerId: string, banned: boolean) {
    await doc.send(
      new PutCommand({
        TableName: tables.gardenQuota,
        Item: { __typename: 'GardenQuota', ownerId, day: 'ban', banned },
      })
    );
  },
};

const service = createGardenService({
  store,
  getSpace,
  getHeadSeq,
  blocklist: (process.env.GARDEN_BLOCKLIST || '')
    .split(',')
    .map((term) => term.trim())
    .filter(Boolean),
});

function normalizeSourceIp(sourceIp: any): string {
  const ip = Array.isArray(sourceIp) ? sourceIp[sourceIp.length - 1] : sourceIp;
  return typeof ip === 'string' ? ip : '';
}

function callerFromEvent(event: any) {
  const identity = (event && event.identity) || {};
  const claims = identity.claims || {};
  let groups = claims['cognito:groups'] || [];
  if (typeof groups === 'string') groups = groups.split(/[,\s]+/).filter(Boolean);
  return {
    // Cognito sub for signed-in callers; guest (identity-pool)
    // identities have no sub and stay null everywhere below.
    userId: identity.sub || null,
    emailVerified:
      claims.email_verified === true || claims.email_verified === 'true',
    groups: Array.isArray(groups) ? groups : [],
    // AppSync-observed source IP only. x-forwarded-for is
    // client-spoofable, so it is never consulted: a guest
    // reporter identity must not be mintable by spoofing a
    // header. For identity-pool IAM (guest) requests AppSync
    // reports sourceIp as an array (the forwarded chain); only
    // the last entry is the observed peer — earlier entries can
    // be client-controlled — so normalize to that final string.
    // A plain string is accepted as-is; missing/empty/non-string
    // stays '' (one shared bucket in the core), never a
    // forwarded-header fallback.
    ip: normalizeSourceIp(identity.sourceIp),
  };
}

export const handler = async (event: any) => {
  const caller = callerFromEvent(event);
  const args = event.arguments || {};
  switch (event.info && event.info.fieldName) {
    case 'publishGarden':
      return service.publishGarden(caller, {
        ...args,
        snapshot: parseJsonArg(args.snapshot),
      });
    case 'unpublishGarden':
      return service.unpublishGarden(caller, args);
    case 'browseGardens':
      return service.browseGardens(args);
    case 'searchGardens':
      return service.searchGardens(args);
    case 'getGarden':
      return service.getGarden(caller, args);
    case 'myGardens':
      return service.myGardens(caller);
    case 'reportGarden':
      return service.reportGarden(caller, args);
    case 'adminListGardens':
      return service.adminListGardens(caller, args);
    case 'adminHideGarden':
      return service.adminHideGarden(caller, args);
    case 'adminRestoreGarden':
      return service.adminRestoreGarden(caller, args);
    case 'adminSetPublisherBan':
      return service.adminSetPublisherBan(caller, args);
    default:
      throw new Error('unknown gardens operation');
  }
};

// Schema-typed re-export so a renamed operation in data/resource.ts
// fails typecheck here instead of at deploy time.
export type GardensOperations = Pick<
  Schema,
  | 'publishGarden'
  | 'unpublishGarden'
  | 'browseGardens'
  | 'searchGardens'
  | 'getGarden'
  | 'myGardens'
  | 'reportGarden'
  | 'adminListGardens'
  | 'adminHideGarden'
  | 'adminRestoreGarden'
  | 'adminSetPublisherBan'
>;
