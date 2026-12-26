import { defineFunction } from '@aws-amplify/backend';

export const opsSince = defineFunction({
  name: 'ops-since',
  entry: './handler.ts',
  resourceGroupName: 'data',
  timeoutSeconds: 30,
});
