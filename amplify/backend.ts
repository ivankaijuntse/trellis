import { defineBackend } from '@aws-amplify/backend';
import { Stack, RemovalPolicy } from 'aws-cdk-lib';
import { Table, BillingMode, AttributeType } from 'aws-cdk-lib/aws-dynamodb';
import { auth } from './auth/resource';
import { data } from './data/resource';
import { appendOps } from './functions/appendOps/resource';
import { opsSince } from './functions/opsSince/resource';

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
