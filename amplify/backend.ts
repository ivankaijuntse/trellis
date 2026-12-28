import { defineBackend } from '@aws-amplify/backend';
import { Stack, RemovalPolicy } from 'aws-cdk-lib';
import { Table, BillingMode, AttributeType } from 'aws-cdk-lib/aws-dynamodb';
import { auth } from './auth/resource';
import { data } from './data/resource';
import { appendOps } from './functions/appendOps/resource';
import { opsSince } from './functions/opsSince/resource';
import { gardens } from './functions/gardens/resource';
import { collab } from './functions/collab/resource';
import { DynamoDbDataSource } from 'aws-cdk-lib/aws-appsync';

/*
 * Trellis Gen 2 backend (board #628). One production environment
 * plus at most one sandbox at a time, region us-east-2 (set by the
 * deploying AWS profile, see amplify/README.md). Agents do not
 * deploy this; the owner deploys via their skill agent.
 */
export const backend = defineBackend({
  auth,
  data,
  appendOps,
  opsSince,
  gardens,
  collab,
});

// The handlers talk to DynamoDB directly (transactions and consistent
// dedupe lookups) rather than through the GraphQL API, so they need table
// names in env and IAM grants on the tables. Both functions live in
// the data resource group to avoid circular stack dependencies.
// Internal tables deliberately have no GraphQL CRUD surface.
const dataStack = Stack.of(backend.data.resources.graphqlApi);
function internalTable(name: string, sortKey?: string) {
  return new Table(dataStack, name, {
    partitionKey: { name: 'spaceId', type: AttributeType.STRING },
    sortKey: sortKey ? { name: sortKey, type: sortKey === 'seq' ? AttributeType.NUMBER : AttributeType.STRING } : undefined,
    billingMode: BillingMode.PAY_PER_REQUEST,
    removalPolicy: RemovalPolicy.RETAIN,
  });
}
const tables = {
  Space: backend.data.resources.tables['Space'],
  SpaceMember: internalTable('SpaceMember', 'userId'),
  Op: internalTable('Op', 'seq'),
  OpDedupe: internalTable('OpDedupe', 'opId'),
  SpaceCounter: internalTable('SpaceCounter'),
};
for (const fn of [backend.appendOps, backend.opsSince]) {
  const lambda = fn.resources.lambda;
  fn.addEnvironment('SPACE_TABLE', tables['Space'].tableName);
  fn.addEnvironment('MEMBER_TABLE', tables['SpaceMember'].tableName);
  fn.addEnvironment('OP_TABLE', tables['Op'].tableName);
  fn.addEnvironment('COUNTER_TABLE', tables['SpaceCounter'].tableName);
  fn.addEnvironment('DEDUPE_TABLE', tables['OpDedupe'].tableName);
  tables['Space'].grantReadData(lambda);
  tables['SpaceMember'].grantReadData(lambda);
}
// Least privilege: opsSince is read-only everywhere; only
// appendOps writes op/dedupe/counter rows.
tables['Op'].grantReadData(backend.opsSince.resources.lambda);
tables['Op'].grantReadWriteData(backend.appendOps.resources.lambda);
tables['OpDedupe'].grantReadWriteData(backend.appendOps.resources.lambda);
tables['SpaceCounter'].grantReadWriteData(backend.appendOps.resources.lambda);
tables['SpaceCounter'].grantReadData(backend.opsSince.resources.lambda);

// P2 gardens (board #720): public-copy tables, raw internal like
// the P1 tables — no GraphQL model surface, so guests can only
// reach them through the gardens Lambda's filtered projections.
// PublicGarden id is the slug (first-come via the core's
// ownership check on the existing row); browseKey is 'published'
// only while status is published, so the browse index excludes
// hidden gardens by construction.
function gardenTable(
  name: string,
  partitionKey: string,
  sortKey?: string,
  indexes: { name: string; partitionKey: string; sortKey: string }[] = [],
  timeToLiveAttribute?: string
) {
  const table = new Table(dataStack, name, {
    partitionKey: { name: partitionKey, type: AttributeType.STRING },
    sortKey: sortKey ? { name: sortKey, type: AttributeType.STRING } : undefined,
    billingMode: BillingMode.PAY_PER_REQUEST,
    removalPolicy: RemovalPolicy.RETAIN,
    timeToLiveAttribute,
  });
  for (const index of indexes) {
    table.addGlobalSecondaryIndex({
      indexName: index.name,
      partitionKey: { name: index.partitionKey, type: AttributeType.STRING },
      sortKey: { name: index.sortKey, type: AttributeType.STRING },
    });
  }
  return table;
}
const gardenTables = {
  PublicGarden: gardenTable('PublicGarden', 'id', undefined, [
    { name: 'browse-index', partitionKey: 'browseKey', sortKey: 'updatedAt' },
    { name: 'owner-index', partitionKey: 'ownerId', sortKey: 'updatedAt' },
  ]),
  PublicNote: gardenTable('PublicNote', 'gardenId', 'noteId'),
  PublicEdge: gardenTable('PublicEdge', 'gardenId', 'edgeId'),
  SearchToken: gardenTable('SearchToken', 'token', 'postingKey'),
  Report: gardenTable('Report', 'gardenId', 'reporterKey', [
    { name: 'reporter-index', partitionKey: 'reporterKey', sortKey: 'createdAt' },
  ]),
  GardenQuota: gardenTable('GardenQuota', 'ownerId', 'day'),
};
const gardensLambda = backend.gardens.resources.lambda;
backend.gardens.addEnvironment('SPACE_TABLE', tables['Space'].tableName);
backend.gardens.addEnvironment('COUNTER_TABLE', tables['SpaceCounter'].tableName);
backend.gardens.addEnvironment('GARDEN_TABLE', gardenTables['PublicGarden'].tableName);
backend.gardens.addEnvironment('GARDEN_NOTE_TABLE', gardenTables['PublicNote'].tableName);
backend.gardens.addEnvironment('GARDEN_EDGE_TABLE', gardenTables['PublicEdge'].tableName);
backend.gardens.addEnvironment('SEARCH_TOKEN_TABLE', gardenTables['SearchToken'].tableName);
backend.gardens.addEnvironment('REPORT_TABLE', gardenTables['Report'].tableName);
backend.gardens.addEnvironment('GARDEN_QUOTA_TABLE', gardenTables['GardenQuota'].tableName);
// Operator blocklist (comma-separated terms), set at deploy time;
// empty means no term filtering beyond quotas/caps/moderation.
backend.gardens.addEnvironment('GARDEN_BLOCKLIST', process.env.GARDEN_BLOCKLIST || '');
// Gardens reads the private Space row (ownership) and counter
// (publishedSeq stamp) only; it never writes private tables.
tables['Space'].grantReadData(gardensLambda);
tables['SpaceCounter'].grantReadData(gardensLambda);
for (const table of Object.values(gardenTables)) {
  table.grantReadWriteData(gardensLambda);
}

// P3 collab (board #793): invite + presence tables, raw internal
// like the P1/P2 tables — no GraphQL model surface. SpaceInvite is
// keyed by the invite token's SHA-256 hash (the plaintext token is
// never stored) with a space-index for owner list/revoke; rows
// TTL-expire at expiresAtEpoch (accept also checks expiry on a
// strongly-consistent read, since TTL deletion lags).
// SpaceInviteCurrent (board #803) is the canonical current invite
// per (spaceId, email): written in the same transaction as each
// new SpaceInvite row and checked/deleted in the accept
// transaction, so re-inviting an address rotates the token
// atomically instead of relying on enumerating pending invites
// through the eventually consistent space-index GSI. Presence is
// spaceId+userId with a 30s TTL; reads additionally filter on
// heartbeatAt. No email/SMS service: the owner shares the invite
// link manually.
const collabTables = {
  SpaceInvite: gardenTable('SpaceInvite', 'tokenHash', undefined, [
    { name: 'space-index', partitionKey: 'spaceId', sortKey: 'createdAt' },
  ], 'expiresAtEpoch'),
  SpaceInviteCurrent: gardenTable(
    'SpaceInviteCurrent', 'spaceId', 'email', [], 'expiresAtEpoch'),
  SpacePresence: gardenTable('SpacePresence', 'spaceId', 'userId', [], 'expiresAtEpoch'),
};
const collabLambda = backend.collab.resources.lambda;
backend.collab.addEnvironment('SPACE_TABLE', tables['Space'].tableName);
backend.collab.addEnvironment('MEMBER_TABLE', tables['SpaceMember'].tableName);
backend.collab.addEnvironment('INVITE_TABLE', collabTables['SpaceInvite'].tableName);
backend.collab.addEnvironment('INVITE_CURRENT_TABLE', collabTables['SpaceInviteCurrent'].tableName);
backend.collab.addEnvironment('PRESENCE_TABLE', collabTables['SpacePresence'].tableName);
// Collab reads the private Space row (ownership) and manages
// member rows; it never touches op/counter/dedupe tables.
tables['Space'].grantReadData(collabLambda);
tables['SpaceMember'].grantReadWriteData(collabLambda);
for (const table of Object.values(collabTables)) {
  table.grantReadWriteData(collabLambda);
}

// onOp subscription authorization (board #793): the JS pipeline
// resolver in amplify/data/on-op-member.js reads the SpaceMember
// table through this data source, referenced by exactly this
// name in amplify/data/resource.ts. Read-only: subscribing can
// never write membership. The Space-owner step uses the Space
// model table's own data source (a.ref('Space')).
new DynamoDbDataSource(dataStack, 'SpaceMemberDS', {
  api: backend.data.resources.graphqlApi,
  table: tables['SpaceMember'],
  name: 'SpaceMemberDS',
  readOnlyAccess: true,
});
