import { defineFunction } from '@aws-amplify/backend';

export const gardens = defineFunction({
  name: 'gardens',
  entry: './handler.ts',
  // Co-located with the data stack, like appendOps/opsSince: it
  // resolves data API operations and writes the garden tables
  // directly, which would otherwise create a circular dependency.
  resourceGroupName: 'data',
  timeoutSeconds: 30,
});
