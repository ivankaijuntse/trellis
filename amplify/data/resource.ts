import { type ClientSchema, a, defineData } from '@aws-amplify/backend';
import { appendOps } from '../functions/appendOps/resource';
import { opsSince } from '../functions/opsSince/resource';

/*
 * Trellis data API — lane G (board #628), design board #617.
 *
 * Private spaces are owner/member only and reached through the
 * role-checked appendOps / opsSince Lambda operations, never by
 * direct table access from clients: Op, SpaceCounter and
 * SpaceMember grant no client authorization at all. There is no
 * guest access and no API-key mode in P1 (public gardens are P2
 * copies in separate public tables). Default auth is the Cognito
 * user pool.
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
        headSeq: a.integer(),
        snapshotSeq: a.integer(),
      })
      .authorization((allow) => [
        allow.owner(),
        allow.resource(appendOps),
        allow.resource(opsSince),
      ]),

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
      .authorization((allow) => [
        allow.resource(appendOps),
        allow.resource(opsSince),
      ]),

    // The sequenced op log. Key spaceId+seq gives ordered cursor
    // pages natively; byOpId is the dedupe lookup.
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
      .secondaryIndexes((index) => [index('opId').name('byOpId')])
      .authorization((allow) => [
        allow.resource(appendOps),
        allow.resource(opsSince),
      ]),

    // Per-space seq allocator, updated in the same transaction as
    // the op puts it numbers.
    SpaceCounter: a
      .model({
        spaceId: a.id().required(),
        nextSeq: a.integer().required(),
      })
      .identifier(['spaceId'])
      .authorization((allow) => [
        allow.resource(appendOps),
        allow.resource(opsSince),
      ]),

    SnapshotMeta: a
      .model({
        spaceId: a.id().required(),
        seq: a.integer().required(),
        s3Key: a.string().required(),
        byteSize: a.integer(),
      })
      .authorization((allow) => [allow.owner().to(['read'])]),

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

    /*
     * Optimization only: tells subscribed clients of one space to
     * pull by cursor. Payload is AppendOpsResult (opIds + seqs, no
     * note content), filtered server-side by spaceId in
     * receive.js. Cursor pull remains the correctness path.
     */
    onOp: a
      .subscription()
      .for(a.ref('appendOps'))
      .arguments({ spaceId: a.id().required() })
      .handler(a.handler.custom({ entry: './receive.js' }))
      .authorization((allow) => [allow.authenticated()]),
  })
  .authorization((allow) => [allow.authenticated()]);

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: 'userPool',
  },
});
