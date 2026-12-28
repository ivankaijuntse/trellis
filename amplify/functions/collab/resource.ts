import { defineFunction } from '@aws-amplify/backend';

export const collab = defineFunction({
  name: 'collab',
  entry: './handler.ts',
  // Co-located with the data stack, like appendOps/opsSince/gardens:
  // it resolves data API operations and writes the member/invite/
  // presence tables directly, which would otherwise create a
  // circular stack dependency.
  resourceGroupName: 'data',
  timeoutSeconds: 30,
});
