import { defineBackend } from '@aws-amplify/backend';
import type { Function as LambdaFunction } from 'aws-cdk-lib/aws-lambda';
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

// The handlers talk to DynamoDB directly (transactions, GSI dedupe
// lookups) rather than through the GraphQL API, so they need table
// names in env and IAM grants on the tables. Both functions live in
// the data resource group to avoid circular stack dependencies.
const tables = backend.data.resources.tables;
for (const fn of [backend.appendOps, backend.opsSince]) {
  // resources.lambda is typed IFunction, which has no
  // addEnvironment; the construct is a CDK Function.
  const lambda = fn.resources.lambda as LambdaFunction;
  lambda.addEnvironment('SPACE_TABLE', tables['Space'].tableName);
  lambda.addEnvironment('MEMBER_TABLE', tables['SpaceMember'].tableName);
  lambda.addEnvironment('OP_TABLE', tables['Op'].tableName);
  lambda.addEnvironment('COUNTER_TABLE', tables['SpaceCounter'].tableName);
  lambda.addEnvironment('DEDUPE_TABLE', tables['OpDedupe'].tableName);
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
