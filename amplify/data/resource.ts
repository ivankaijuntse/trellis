import { type ClientSchema, a, defineData } from '@aws-amplify/backend';
import { appendOps } from '../functions/appendOps/resource';
import { opsSince } from '../functions/opsSince/resource';
import { gardens } from '../functions/gardens/resource';
import { collab } from '../functions/collab/resource';

/*
 * Trellis data API — lane G (board #628), design board #617.
 *
 * Private spaces are owner/member only and reached through the
 * role-checked appendOps / opsSince Lambda operations, never by
 * direct table access from clients: Op, OpDedupe, SpaceCounter
 * and SpaceMember grant no client authorization at all. Default
 * auth is the Cognito user pool. Space.owner and
 * SpaceMember.userId both hold the Cognito sub.
 *
 * P2 gardens (board #720): PublicGarden/PublicNote/PublicEdge/
 * SearchToken/Report are likewise raw internal tables with no
 * GraphQL model surface. Guests reach only the browse/search/
 * get/report custom queries below via identity-pool IAM
 * (guest rule, never publicApiKey — no API-key mode exists);
 * the gardens Lambda filters hidden gardens server-side and
 * strips ownerId/spaceId from every non-admin projection, so a
 * guest read cannot reach private tables or fields. Publish/
 * unpublish/myGardens are authenticated; admin operations need
 * the Admins group (also re-checked in the Lambda).
 *
 * P3 collab (board #793): SpaceInvite/SpacePresence are likewise
 * raw internal tables; members/invites/presence are reached only
 * through the authenticated collab Lambda operations below, and
 * only the owner manages members/invites. The onOp subscription
 * is membership-checked at subscribe time by an AppSync JS
 * pipeline resolver (on-op-space.js + on-op-member.js: Space
 * owner or SpaceMember editor/viewer, then an enhanced filter on
 * exactly that spaceId) — a plain spaceId argument filter would
 * leak opIds/seqs to any signed-in user who learns a spaceId.
 * The subscription payload is AppendOpsResult only (a wake-up
 * hint); clients still pull op content by cursor through
 * opsSince, which is the correctness path. Snapshot/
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

    // ---- P2 gardens (board #720) ----
    // GardenSummary is the guest-safe projection: no ownerId, no
    // spaceId, no email — display name only.
    GardenSummary: a.customType({
      id: a.id().required(),
      slug: a.string().required(),
      title: a.string().required(),
      blurb: a.string(),
      tags: a.string().array(),
      displayName: a.string().required(),
      rootId: a.string(),
      noteCount: a.integer().required(),
      edgeCount: a.integer().required(),
      publishedSeq: a.integer().required(),
      publishedAt: a.string().required(),
      updatedAt: a.string().required(),
      status: a.string().required(),
    }),

    MyGarden: a.customType({
      id: a.id().required(),
      slug: a.string().required(),
      title: a.string().required(),
      blurb: a.string(),
      tags: a.string().array(),
      displayName: a.string().required(),
      rootId: a.string(),
      noteCount: a.integer().required(),
      edgeCount: a.integer().required(),
      publishedSeq: a.integer().required(),
      publishedAt: a.string().required(),
      updatedAt: a.string().required(),
      status: a.string().required(),
      spaceId: a.id().required(),
    }),

    AdminGarden: a.customType({
      id: a.id().required(),
      slug: a.string().required(),
      title: a.string().required(),
      blurb: a.string(),
      tags: a.string().array(),
      displayName: a.string().required(),
      rootId: a.string(),
      noteCount: a.integer().required(),
      edgeCount: a.integer().required(),
      publishedSeq: a.integer().required(),
      publishedAt: a.string().required(),
      updatedAt: a.string().required(),
      status: a.string().required(),
      spaceId: a.id().required(),
      ownerId: a.string().required(),
      reportCount: a.integer().required(),
    }),

    GardenPage: a.customType({
      garden: a.ref('GardenSummary').required(),
      // Public-safe note/edge copies as JSON (whitelisted fields
      // only, see gardens-core sanitizeSnapshot).
      notes: a.json().array().required(),
      edges: a.json().array().required(),
    }),

    GardenSearchResult: a.customType({
      garden: a.ref('GardenSummary').required(),
      score: a.integer().required(),
      matchedNoteIds: a.string().array().required(),
    }),

    GardenDeleteResult: a.customType({
      slug: a.string().required(),
      deleted: a.boolean().required(),
    }),

    ReportResult: a.customType({
      slug: a.string().required(),
      status: a.string().required(),
      reportCount: a.integer().required(),
      autoHidden: a.boolean().required(),
    }),

    publishGarden: a
      .mutation()
      .arguments({
        spaceId: a.id().required(),
        slug: a.string().required(),
        title: a.string().required(),
        blurb: a.string(),
        tags: a.string().array(),
        displayName: a.string().required(),
        // Client space snapshot (contract v1 shape) as JSON; the
        // Lambda whitelists public-safe fields into the copy.
        snapshot: a.json().required(),
      })
      .returns(a.ref('GardenSummary'))
      .handler(a.handler.function(gardens))
      .authorization((allow) => [allow.authenticated()]),

    unpublishGarden: a
      .mutation()
      .arguments({ slug: a.string().required() })
      .returns(a.ref('GardenDeleteResult'))
      .handler(a.handler.function(gardens))
      .authorization((allow) => [allow.authenticated()]),

    browseGardens: a
      .query()
      .arguments({ tag: a.string(), limit: a.integer() })
      .returns(a.ref('GardenSummary').array())
      .handler(a.handler.function(gardens))
      .authorization((allow) => [allow.guest(), allow.authenticated()]),

    searchGardens: a
      .query()
      .arguments({ q: a.string().required(), limit: a.integer() })
      .returns(a.ref('GardenSearchResult').array())
      .handler(a.handler.function(gardens))
      .authorization((allow) => [allow.guest(), allow.authenticated()]),

    getGarden: a
      .query()
      .arguments({ slug: a.string().required() })
      .returns(a.ref('GardenPage'))
      .handler(a.handler.function(gardens))
      .authorization((allow) => [allow.guest(), allow.authenticated()]),

    myGardens: a
      .query()
      .returns(a.ref('MyGarden').array())
      .handler(a.handler.function(gardens))
      .authorization((allow) => [allow.authenticated()]),

    reportGarden: a
      .mutation()
      .arguments({
        slug: a.string().required(),
        reason: a.string().required(),
        detail: a.string(),
        reporterToken: a.string(),
      })
      .returns(a.ref('ReportResult'))
      .handler(a.handler.function(gardens))
      .authorization((allow) => [allow.guest(), allow.authenticated()]),

    adminListGardens: a
      .query()
      .arguments({ status: a.string(), limit: a.integer() })
      .returns(a.ref('AdminGarden').array())
      .handler(a.handler.function(gardens))
      .authorization((allow) => [allow.groups(['Admins'])]),

    adminHideGarden: a
      .mutation()
      .arguments({ slug: a.string().required() })
      .returns(a.ref('AdminGarden'))
      .handler(a.handler.function(gardens))
      .authorization((allow) => [allow.groups(['Admins'])]),

    adminRestoreGarden: a
      .mutation()
      .arguments({ slug: a.string().required() })
      .returns(a.ref('AdminGarden'))
      .handler(a.handler.function(gardens))
      .authorization((allow) => [allow.groups(['Admins'])]),

    adminSetPublisherBan: a
      .mutation()
      .arguments({
        slug: a.string().required(),
        banned: a.boolean().required(),
      })
      .returns(a.ref('AdminGarden'))
      .handler(a.handler.function(gardens))
      .authorization((allow) => [allow.groups(['Admins'])]),

    // ---- P3 collab (board #793) ----
    // Member/invite/presence projections: no email on members, no
    // token or token hash on listed invites. The invite plaintext
    // token appears exactly once, in createSpaceInvite's result,
    // for the owner to share manually (no email service).
    SpaceMemberInfo: a.customType({
      spaceId: a.id().required(),
      userId: a.string().required(),
      role: a.string().required(),
      displayName: a.string(),
      color: a.string(),
      joinedAt: a.string(),
    }),

    // acceptSpaceInvite result (board #823): member fields plus
    // the space's server-side name/theme, disclosed only to the
    // caller who just became a member by redeeming the invite.
    // The initial name/theme live only in the Space row (no
    // space.rename op need exist) and listSpaces is owner-only,
    // so without this the invitee's local shell is permanently
    // 'Shared garden'. Null when the row carries neither.
    AcceptedSpaceInvite: a.customType({
      spaceId: a.id().required(),
      userId: a.string().required(),
      role: a.string().required(),
      displayName: a.string(),
      color: a.string(),
      joinedAt: a.string(),
      spaceName: a.string(),
      spaceTheme: a.string(),
    }),

    SpaceInviteInfo: a.customType({
      inviteId: a.id().required(),
      spaceId: a.id().required(),
      email: a.string().required(),
      role: a.string().required(),
      expiresAt: a.string().required(),
      createdAt: a.string().required(),
      createdBy: a.string().required(),
    }),

    CreatedSpaceInvite: a.customType({
      inviteId: a.id().required(),
      spaceId: a.id().required(),
      email: a.string().required(),
      role: a.string().required(),
      expiresAt: a.string().required(),
      createdAt: a.string().required(),
      createdBy: a.string().required(),
      token: a.string().required(),
    }),

    RevokedSpaceInvite: a.customType({
      inviteId: a.id().required(),
      spaceId: a.id().required(),
      email: a.string().required(),
      role: a.string().required(),
      expiresAt: a.string().required(),
      createdAt: a.string().required(),
      createdBy: a.string().required(),
      revoked: a.boolean().required(),
    }),

    RemovedSpaceMember: a.customType({
      spaceId: a.id().required(),
      userId: a.string().required(),
      removed: a.boolean().required(),
    }),

    PresenceInfo: a.customType({
      spaceId: a.id().required(),
      userId: a.string().required(),
      displayName: a.string(),
      color: a.string(),
      cursorX: a.float(),
      cursorY: a.float(),
      selectedNoteId: a.string(),
      // ms epoch; Float because it exceeds GraphQL Int range.
      heartbeatAt: a.float().required(),
    }),

    PresenceResult: a.customType({
      throttled: a.boolean().required(),
      presence: a.ref('PresenceInfo').array().required(),
    }),

    listSpaceMembers: a
      .query()
      .arguments({ spaceId: a.id().required() })
      .returns(a.ref('SpaceMemberInfo').array())
      .handler(a.handler.function(collab))
      .authorization((allow) => [allow.authenticated()]),

    createSpaceInvite: a
      .mutation()
      .arguments({
        spaceId: a.id().required(),
        email: a.string().required(),
        role: a.string().required(),
      })
      .returns(a.ref('CreatedSpaceInvite'))
      .handler(a.handler.function(collab))
      .authorization((allow) => [allow.authenticated()]),

    listSpaceInvites: a
      .query()
      .arguments({ spaceId: a.id().required() })
      .returns(a.ref('SpaceInviteInfo').array())
      .handler(a.handler.function(collab))
      .authorization((allow) => [allow.authenticated()]),

    revokeSpaceInvite: a
      .mutation()
      .arguments({
        spaceId: a.id().required(),
        inviteId: a.id().required(),
      })
      .returns(a.ref('RevokedSpaceInvite'))
      .handler(a.handler.function(collab))
      .authorization((allow) => [allow.authenticated()]),

    acceptSpaceInvite: a
      .mutation()
      .arguments({
        token: a.string().required(),
        displayName: a.string(),
        color: a.string(),
      })
      .returns(a.ref('AcceptedSpaceInvite'))
      .handler(a.handler.function(collab))
      .authorization((allow) => [allow.authenticated()]),

    updateSpaceMember: a
      .mutation()
      .arguments({
        spaceId: a.id().required(),
        userId: a.string().required(),
        role: a.string(),
        displayName: a.string(),
        color: a.string(),
      })
      .returns(a.ref('SpaceMemberInfo'))
      .handler(a.handler.function(collab))
      .authorization((allow) => [allow.authenticated()]),

    removeSpaceMember: a
      .mutation()
      .arguments({
        spaceId: a.id().required(),
        userId: a.string().required(),
      })
      .returns(a.ref('RemovedSpaceMember'))
      .handler(a.handler.function(collab))
      .authorization((allow) => [allow.authenticated()]),

    listPresence: a
      .query()
      .arguments({ spaceId: a.id().required() })
      .returns(a.ref('PresenceInfo').array())
      .handler(a.handler.function(collab))
      .authorization((allow) => [allow.authenticated()]),

    heartbeatPresence: a
      .mutation()
      .arguments({
        spaceId: a.id().required(),
        cursorX: a.float(),
        cursorY: a.float(),
        selectedNoteId: a.string(),
        displayName: a.string(),
        color: a.string(),
      })
      .returns(a.ref('PresenceResult'))
      .handler(a.handler.function(collab))
      .authorization((allow) => [allow.authenticated()]),

    // Membership-checked at subscribe time by the JS pipeline
    // resolver (see header comment); an authenticated-only rule
    // alone would let any signed-in user subscribe to any spaceId.
    // SpaceMemberDS is the read-only data source over the raw
    // SpaceMember table, created in amplify/backend.ts under
    // exactly this name.
    onOp: a
      .subscription()
      .for(a.ref('appendOps'))
      .arguments({ spaceId: a.id().required() })
      .handler([
        a.handler.custom({
          dataSource: a.ref('Space'),
          entry: './on-op-space.js',
        }),
        a.handler.custom({
          dataSource: 'SpaceMemberDS',
          entry: './on-op-member.js',
        }),
      ])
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
