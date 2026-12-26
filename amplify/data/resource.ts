import { type ClientSchema, a, defineData } from '@aws-amplify/backend';
import { appendOps } from '../functions/appendOps/resource';
import { opsSince } from '../functions/opsSince/resource';

/*
 * Trellis data API — lane G (board #628), design board #617.
 *
 * Private spaces are owner/member only and reached through the
 * role-checked appendOps / opsSince Lambda operations, never by
 * direct table access from clients: Op, OpDedupe, SpaceCounter
 * and SpaceMember grant no client authorization at all. There is
 * no guest access and no API-key mode in P1 (public gardens are
 * P2 copies in separate public tables). Default auth is the
 * Cognito user pool. Space.owner and SpaceMember.userId both hold
 * the Cognito sub.
 *
 * No subscription in P1: a spaceId-only subscription filter would
 * leak opIds/seqs to any signed-in user who learns a spaceId, and
 * membership cannot be checked in a subscription resolver.
 * Clients pull by cursor (the correctness path) until a
 * membership-checked subscription design exists. Snapshot/
 * compaction surface is likewise deferred whole (no storage
 * bucket, no SnapshotMeta) until server-side materialization is
 * built; SpaceCounter is the sole source of headSeq.
 *
 * DynamoDB is on-demand (Amplify Data default). Do not switch to
 * provisioned capacity to chase free units; at hackathon scale
 * on-demand is cents and cannot throttle the demo.
 */
const schema = a
  .schema({
    Space: a
      .model({
        name: a.string(),
        rootId: a.string(),
        theme: a.string(),
        autoTidy: a.boolean(),
      })
      .authorization((allow) => [
        allow.owner().identityClaim('sub'),
      ]),

    AppendResult: a.customType({
      opId: a.string().required(),
      seq: a.integer().required(),
      deduped: a.boolean(),
    }),

    AppendOpsResult: a.customType({
      spaceId: a.id().required(),
      headSeq: a.integer().required(),
      results: a.ref('AppendResult').array().required(),
    }),

    OpsSinceResult: a.customType({
      spaceId: a.id().required(),
      headSeq: a.integer().required(),
      hasMore: a.boolean().required(),
      // Full op envelopes (contract v1) as JSON; the client apply
      // path validates shapes, the server validated on append.
      ops: a.json().array().required(),
    }),

    appendOps: a
      .mutation()
      .arguments({
        spaceId: a.id().required(),
        ops: a.json().array().required(),
      })
      .returns(a.ref('AppendOpsResult'))
      .handler(a.handler.function(appendOps))
      .authorization((allow) => [allow.authenticated()]),

    opsSince: a
      .query()
      .arguments({
        spaceId: a.id().required(),
        cursorSeq: a.integer(),
        limit: a.integer(),
      })
      .returns(a.ref('OpsSinceResult'))
      .handler(a.handler.function(opsSince))
      .authorization((allow) => [allow.authenticated()]),

  });
// No schema-level authorization (board #660): every model and
// operation above carries its own rule, and a schema-wide
// an authenticated-wide grant would silently cover the next model
// added without one.

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: 'userPool',
  },
});
