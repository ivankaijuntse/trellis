import { defineFunction } from '@aws-amplify/backend';

export const appendOps = defineFunction({
  name: 'append-ops',
  entry: './handler.ts',
  // Co-located with the data stack: this function is an AppSync
  // resolver for the data API and also writes its tables directly,
  // which would otherwise create a circular stack dependency.
  resourceGroupName: 'data',
  timeoutSeconds: 30,
});
