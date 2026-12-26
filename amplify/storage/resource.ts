import { defineStorage } from '@aws-amplify/backend';

/*
 * Snapshot/export bucket. Owner-scoped paths only: a signed-in user
 * can reach snapshots/{their identity id}/* and nothing else.
 * Compaction writes snapshots/{spaceId}/{seq}.json from a Lambda
 * (deferred, see README); until then this bucket is defined but
 * unused, which costs nothing.
 */
export const storage = defineStorage({
  name: 'trellisSnapshots',
  access: (allow) => ({
    'snapshots/{entity_id}/*': [
      allow.entity('identity').to(['read', 'write', 'delete']),
    ],
  }),
});
