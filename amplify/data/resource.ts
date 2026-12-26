import { type ClientSchema, a, defineData } from '@aws-amplify/backend';
import { appendOps } from '../functions/appendOps/resource';
import { opsSince } from '../functions/opsSince/resource';

/*
 * Trellis data API — lane G (board #628), design board #617.
 *
 * Private spaces are owner/member only and reached through the
 * role-checked appendOps / opsSince Lambda operations, never by
 * direct table access from clients: Op, OpDedupe, SpaceCounter
 * and SpaceMember carry a deny-all rule
 * (allow.authenticated().to([]) — synth rejects a model with no
 * rules, and an empty operation list grants nothing), so no
 * client (signed-in or guest) can reach them through GraphQL.
 * The Lambdas talk to DynamoDB directly under the IAM grants in
 * backend.ts (least privilege there: opsSince read-only); model
 * level allow.resource() does not exist in @aws-amplify/backend
 * 1.25 (resource grants are schema-level and would give the
 * functions GraphQL access to every model), so it is deliberately
 * not used. There is no guest access and no API-key mode in P1
 * (public gardens are P2 copies in separate public tables). Default auth is the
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
      .authorization((allow) => [allow.owner()]),

    // Membership rows are Lambda-mediated only (invites are P3);
    // clients cannot list or forge them.
    SpaceMember: a
      .model({
        spaceId: a.id().required(),
        userId: a.string().required(),
        role: a.enum(['owner', 'editor', 'viewer']),
        displayName: a.string(),
        color: a.string(),
      })
      .identifier(['spaceId', 'userId'])
      .authorization((allow) => [allow.authenticated().to([])]),

    // The sequenced op log. Key spaceId+seq gives ordered cursor
    // pages natively. Dedupe lives in OpDedupe anchors, not a GSI:
    // GSI reads are eventually consistent and cannot anchor
    // exactly-once seq assignment.
    Op: a
      .model({
        spaceId: a.id().required(),
        seq: a.integer().required(),
        opId: a.string().required(),
        actorId: a.string(),
        deviceId: a.string().required(),
        type: a.string().required(),
        payloadJson: a.string().required(),
        hlcJson: a.string().required(),
        clientTs: a.float(),
        v: a.integer(),
      })
      .identifier(['spaceId', 'seq'])
      .authorization((allow) => [allow.authenticated().to([])]),

    // Strongly-consistent dedupe anchor per accepted op, written
    // transactionally with the counter increment.
    OpDedupe: a
      .model({
        spaceId: a.id().required(),
        opId: a.string().required(),
        seq: a.integer().required(),
        opHash: a.string().required(),
        actorId: a.string(),
      })
      .identifier(['spaceId', 'opId'])
      .authorization((allow) => [allow.authenticated().to([])]),

    // Per-space seq allocator, updated in the same transaction as
    // the op puts it numbers.
    SpaceCounter: a
      .model({
        spaceId: a.id().required(),
        nextSeq: a.integer().required(),
      })
      .identifier(['spaceId'])
      .authorization((allow) => [allow.authenticated().to([])]),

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
// No schema-level authorization (board #660/#669): a schema-wide
// grant would silently cover the next model added without its own
// rule, and a schema-level allow.resource() would hand the Lambda
// functions GraphQL access to every model. Space is owner-only,
// the custom operations are authenticated-only (role checks run
// in the handlers), and the Lambda-only models are deny-all.

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: 'userPool',
  },
});
