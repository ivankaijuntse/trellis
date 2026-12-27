'use strict';
/*
 * Live-backend client wiring tests (board #670).
 *
 * Drives public/js/backend.js against a schema-shaped
 * amplify_outputs.json fixture and mock Cognito/AppSync fetches.
 * The fixture values are invented for tests only and must never be
 * deployed; the real outputs file is generated at deploy time and
 * is not in the repo. The SRP check plays the Cognito server side
 * (verifier, B, session key) so a client math error fails here
 * instead of at first live sign-in.
 */
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Backend = require('../public/js/backend.js');
const AuthUi = require('../public/js/auth-ui.js');

let checks = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      checks += 1;
      console.log('ok -', name);
    });
}

const FIXTURE_OUTPUTS = {
  auth: {
    aws_region: 'us-east-2',
    user_pool_id: 'us-east-2_FixturePool',
    user_pool_client_id: 'fixtureclientid0000000000',
    identity_pool_id: 'us-east-2:00000000-0000-0000-0000-000000000000',
  },
  data: {
    aws_region: 'us-east-2',
    url: 'https://fixture000000000000000000.appsync-api.us-east-2.amazonaws.com/graphql',
    default_authorization_type: 'AMAZON_COGNITO_USER_POOLS',
    authorization_types: ['AMAZON_COGNITO_USER_POOLS'],
  },
  version: '1.4',
};
const CONFIG = Backend.parseOutputs(FIXTURE_OUTPUTS);

function jsonResponse(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(data),
  };
}

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    map,
  };
}

/* ---- SRP server-side simulation ---- */
const N = BigInt('0x' + Backend._srp.N_HEX);
const G = 2n;
function modPow(base, exp, mod) {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}
function padBytes(value) {
  let hex = typeof value === 'bigint' ? value.toString(16) : String(value);
  if (hex.length % 2) hex = '0' + hex;
  if (parseInt(hex.slice(0, 2), 16) >= 0x80) hex = '00' + hex;
  return Buffer.from(hex, 'hex');
}
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}
function hmac(key, msg) {
  return crypto.createHmac('sha256', key).update(msg).digest();
}

// A mock Cognito that verifies the SRP claim like the real pool:
// salt + verifier from the password, B from a fixed server secret,
// then checks PASSWORD_CLAIM_SIGNATURE against its own session key.
function mockCognito({ email, password, userIdForSrp }) {
  const poolName = CONFIG.userPoolId.split('_')[1];
  const saltHex = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const secretBlock = Buffer.from('fixture-secret-block').toString('base64');
  const inner = sha256(
    Buffer.from(poolName + userIdForSrp + ':' + password)
  ).toString('hex');
  const x = BigInt(
    '0x' + sha256(Buffer.concat([padBytes(saltHex), Buffer.from(inner, 'hex')])).toString('hex')
  );
  const verifier = modPow(G, x, N);
  const k = BigInt(
    '0x' + sha256(Buffer.concat([padBytes(N), padBytes(G)])).toString('hex')
  );
  const b = BigInt('0x' + '42'.repeat(64));
  const B = (k * verifier + modPow(G, b, N)) % N;
  const calls = [];
  let signatureVerified = false;

  const fetch = (url, init) => {
    const action = init.headers['X-Amz-Target'].split('.').pop();
    const body = JSON.parse(init.body);
    calls.push({ url, action, body, headers: init.headers });
    if (action === 'InitiateAuth' && body.AuthFlow === 'USER_SRP_AUTH') {
      assert.strictEqual(body.ClientId, CONFIG.clientId);
      assert.strictEqual(body.AuthParameters.USERNAME, email);
      const A = BigInt('0x' + body.AuthParameters.SRP_A);
      assert.notStrictEqual(A % N, 0n);
      mockCognito.lastA = A;
      return Promise.resolve(jsonResponse(200, {
        ChallengeName: 'PASSWORD_VERIFIER',
        ChallengeParameters: {
          USER_ID_FOR_SRP: userIdForSrp,
          SALT: saltHex,
          SECRET_BLOCK: secretBlock,
          SRP_B: B.toString(16),
        },
      }));
    }
    if (action === 'RespondToAuthChallenge') {
      const r = body.ChallengeResponses;
      assert.strictEqual(r.USERNAME, userIdForSrp);
      assert.strictEqual(r.PASSWORD_CLAIM_SECRET_BLOCK, secretBlock);
      const A = mockCognito.lastA;
      const u = BigInt(
        '0x' + sha256(Buffer.concat([padBytes(A), padBytes(B)])).toString('hex')
      );
      const S = modPow(A * modPow(verifier, u, N), b, N);
      const prk = hmac(padBytes(u), padBytes(S));
      const key = hmac(
        prk,
        Buffer.concat([Buffer.from('Caldera Derived Key'), Buffer.from([1])])
      ).subarray(0, 16);
      const expected = hmac(
        key,
        Buffer.concat([
          Buffer.from(poolName),
          Buffer.from(userIdForSrp),
          Buffer.from(secretBlock, 'base64'),
          Buffer.from(r.TIMESTAMP),
        ])
      ).toString('base64');
      assert.strictEqual(
        r.PASSWORD_CLAIM_SIGNATURE,
        expected,
        'SRP claim signature must verify server-side'
      );
      signatureVerified = true;
      return Promise.resolve(jsonResponse(200, {
        AuthenticationResult: {
          IdToken: 'fixture-id-token',
          AccessToken: 'fixture-access-token',
          RefreshToken: 'fixture-refresh-token',
          ExpiresIn: 3600,
        },
      }));
    }
    if (action === 'InitiateAuth' && body.AuthFlow === 'REFRESH_TOKEN_AUTH') {
      assert.strictEqual(
        body.AuthParameters.REFRESH_TOKEN,
        'fixture-refresh-token'
      );
      return Promise.resolve(jsonResponse(200, {
        AuthenticationResult: {
          IdToken: 'fixture-id-token-2',
          AccessToken: 'fixture-access-token-2',
          ExpiresIn: 3600,
        },
      }));
    }
    if (action === 'GlobalSignOut') {
      return Promise.resolve(jsonResponse(200, {}));
    }
    return Promise.resolve(jsonResponse(400, { __type: 'Unknown' }));
  };
  return { fetch, calls, verified: () => signatureVerified };
}

async function main() {
  await check('config: fixture outputs parse, junk is local-only', async () => {
    assert.deepStrictEqual(CONFIG, {
      region: 'us-east-2',
      userPoolId: 'us-east-2_FixturePool',
      clientId: 'fixtureclientid0000000000',
      graphqlUrl: FIXTURE_OUTPUTS.data.url,
    });
    assert.strictEqual(Backend.parseOutputs(null), null);
    assert.strictEqual(Backend.parseOutputs({}), null);
    assert.strictEqual(
      Backend.parseOutputs({ auth: { aws_region: 'us-east-2' }, data: {} }),
      null
    );
    // Pool id from another region than the declared one: refuse.
    const mismatched = JSON.parse(JSON.stringify(FIXTURE_OUTPUTS));
    mismatched.auth.user_pool_id = 'eu-west-1_FixturePool';
    assert.strictEqual(Backend.parseOutputs(mismatched), null);
    // Non-https endpoint: refuse.
    const http = JSON.parse(JSON.stringify(FIXTURE_OUTPUTS));
    http.data.url = 'http://example.invalid/graphql';
    assert.strictEqual(Backend.parseOutputs(http), null);
  });

  await check('config: loadConfig labels missing/invalid as local', async () => {
    const missing = await Backend.loadConfig({
      fetch: () => Promise.resolve(jsonResponse(404, {})),
    });
    assert.deepStrictEqual(missing, {
      mode: 'local', config: null, reason: 'missing-config',
    });
    const invalid = await Backend.loadConfig({
      fetch: () => Promise.resolve(jsonResponse(200, { nope: true })),
    });
    assert.strictEqual(invalid.mode, 'local');
    assert.strictEqual(invalid.reason, 'invalid-config');
    const offline = await Backend.loadConfig({
      fetch: () => Promise.reject(new Error('down')),
    });
    assert.strictEqual(offline.mode, 'local');
    let seenUrl = null;
    const live = await Backend.loadConfig({
      fetch: (url) => {
        seenUrl = url;
        return Promise.resolve(jsonResponse(200, FIXTURE_OUTPUTS));
      },
    });
    assert.strictEqual(seenUrl, './amplify_outputs.json');
    assert.strictEqual(live.mode, 'live');
    assert.strictEqual(live.config.clientId, CONFIG.clientId);
  });

  await check('srp: prime shape and timestamp format pinned', async () => {
    assert.strictEqual(Backend._srp.N_HEX.length, 768);
    assert.ok(Backend._srp.N_HEX.startsWith('FFFFFFFFFFFFFFFFC90FDAA2'));
    assert.ok(Backend._srp.N_HEX.endsWith('FFFFFFFFFFFFFFFF'));
    assert.strictEqual(
      Backend._srp.formatTimestamp(new Date(Date.UTC(2026, 11, 26, 22, 30, 5))),
      'Sat Dec 26 22:30:05 UTC 2026'
    );
    assert.strictEqual(
      Backend._srp.formatTimestamp(new Date(Date.UTC(2027, 0, 1, 0, 0, 0))),
      'Fri Jan 1 00:00:00 UTC 2027'
    );
  });

  await check('auth: SRP sign-in verifies server-side, session persists', async () => {
    const cognito = mockCognito({
      email: 'gardener@example.com',
      password: 'correct horse battery',
      userIdForSrp: 'fixture-sub-123',
    });
    const storage = memoryStorage();
    let nowMs = Date.UTC(2026, 11, 26, 22, 30, 0);
    const auth = Backend.createCognitoAuth({
      config: CONFIG,
      fetch: cognito.fetch,
      storage,
      now: () => nowMs,
      randomBytes: (n) => new Uint8Array(n).fill(7),
    });
    const user = await auth.signIn('gardener@example.com', 'correct horse battery');
    assert.strictEqual(user.email, 'gardener@example.com');
    assert.strictEqual(cognito.verified(), true);
    assert.strictEqual(
      cognito.calls[0].url,
      'https://cognito-idp.us-east-2.amazonaws.com/'
    );
    // Password never appears in any request body (SRP).
    for (const call of cognito.calls) {
      assert.ok(!JSON.stringify(call.body).includes('correct horse'));
    }
    assert.strictEqual(await auth.getIdToken(), 'fixture-id-token');
    assert.deepStrictEqual(await auth.currentUser(), {
      email: 'gardener@example.com',
    });
    // Expired ID token refreshes; refresh token is retained.
    nowMs += 2 * 3600 * 1000;
    assert.strictEqual(await auth.getIdToken(), 'fixture-id-token-2');
    const saved = JSON.parse(storage.map.get(Backend.SESSION_KEY));
    assert.strictEqual(saved.refreshToken, 'fixture-refresh-token');
    // A fresh adapter over the same storage restores the session.
    const restored = Backend.createCognitoAuth({
      config: CONFIG, fetch: cognito.fetch, storage, now: () => nowMs,
    });
    assert.deepStrictEqual(await restored.currentUser(), {
      email: 'gardener@example.com',
    });
    await restored.signOut();
    assert.strictEqual(await restored.currentUser(), null);
    assert.ok(!storage.map.has(Backend.SESSION_KEY));
  });

  await check('auth: late refresh cannot restore a signed-out session', async () => {
    const storage = memoryStorage();
    storage.setItem(Backend.SESSION_KEY, JSON.stringify({
      email: 'gardener@example.com',
      idToken: 'expired-id-token',
      accessToken: 'fixture-access-token',
      refreshToken: 'fixture-refresh-token',
      expiresAt: 0,
    }));
    let resolveRefresh;
    const fetch = (url, init) => {
      const action = init.headers['X-Amz-Target'].split('.').pop();
      const body = JSON.parse(init.body);
      if (action === 'InitiateAuth' && body.AuthFlow === 'REFRESH_TOKEN_AUTH') {
        return new Promise((resolve) => { resolveRefresh = resolve; });
      }
      if (action === 'GlobalSignOut') {
        return Promise.resolve(jsonResponse(200, {}));
      }
      return Promise.resolve(jsonResponse(400, { __type: 'Unknown' }));
    };
    const auth = Backend.createCognitoAuth({ config: CONFIG, fetch, storage });
    const pending = auth.getIdToken();
    const rejection = assert.rejects(
      pending, (err) => err.code === 'SIGNED_OUT'
    );
    await auth.signOut();
    resolveRefresh(jsonResponse(200, {
      AuthenticationResult: {
        IdToken: 'late-id-token',
        AccessToken: 'late-access-token',
        ExpiresIn: 3600,
      },
    }));
    await rejection;
    assert.ok(
      !storage.map.has(Backend.SESSION_KEY),
      'late refresh must not save a session'
    );
    assert.strictEqual(await auth.currentUser(), null);
  });

  await check('auth: sign-up, confirm, and coded error mapping', async () => {
    const actions = [];
    let confirmFails = false;
    const fetch = (url, init) => {
      const action = init.headers['X-Amz-Target'].split('.').pop();
      actions.push(action);
      if (action === 'SignUp') {
        return Promise.resolve(jsonResponse(200, { UserConfirmed: false }));
      }
      if (action === 'ConfirmSignUp') {
        return confirmFails
          ? Promise.resolve(jsonResponse(400, {
              __type: 'CodeMismatchException', message: 'bad code',
            }))
          : Promise.resolve(jsonResponse(200, {}));
      }
      return Promise.resolve(jsonResponse(400, { __type: 'Unknown' }));
    };
    const auth = Backend.createCognitoAuth({
      config: CONFIG, fetch, storage: memoryStorage(),
    });
    assert.deepStrictEqual(
      await auth.signUp('new@example.com', 'long-enough-password'),
      { email: 'new@example.com', needsConfirm: true }
    );
    confirmFails = true;
    await assert.rejects(auth.confirmSignUp('new@example.com', '000000'), (err) => {
      assert.strictEqual(err.code, 'BAD_CODE');
      return true;
    });
    // Fresh adapter (no password in memory): confirm succeeds but
    // must not claim a session exists.
    confirmFails = false;
    const fresh = Backend.createCognitoAuth({
      config: CONFIG, fetch, storage: memoryStorage(),
    });
    await assert.rejects(fresh.confirmSignUp('new@example.com', '123456'), (err) => {
      assert.strictEqual(err.code, 'CONFIRMED_SIGN_IN');
      return true;
    });
    assert.deepStrictEqual(actions, [
      'SignUp', 'ConfirmSignUp', 'ConfirmSignUp',
    ]);
  });

  await check('auth-ui: unconfirmed sign-in routes to confirm form', async () => {
    const controller = AuthUi.createAuthController({
      auth: {
        currentUser: () => Promise.resolve(null),
        signIn: () => {
          const err = new Error('not confirmed');
          err.code = 'USER_NOT_CONFIRMED';
          return Promise.reject(err);
        },
        signUp: () => Promise.reject(new Error('unused')),
        confirmSignUp: () => {
          const err = new Error('confirmed');
          err.code = 'CONFIRMED_SIGN_IN';
          return Promise.reject(err);
        },
        signOut: () => Promise.resolve(),
      },
    });
    let state = await controller.signIn('a@example.com', 'long-enough');
    assert.strictEqual(state.state, 'confirm');
    assert.strictEqual(state.email, 'a@example.com');
    state = await controller.confirmSignUp('123456');
    assert.strictEqual(state.state, 'signed-out');
    assert.strictEqual(state.mode, 'sign-in');
    assert.match(state.error, /sign in to start syncing/);
  });

  await check('transport: appendOps/opsSince wire shapes and auth header', async () => {
    const requests = [];
    const fetch = (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      const query = JSON.parse(init.body).query;
      if (query.includes('appendOps')) {
        return Promise.resolve(jsonResponse(200, {
          data: {
            appendOps: {
              spaceId: 'space-1', headSeq: 1,
              results: [{ opId: 'op-1', seq: 1, deduped: false }],
            },
          },
        }));
      }
      return Promise.resolve(jsonResponse(200, {
        data: {
          opsSince: {
            spaceId: 'space-1', headSeq: 1, hasMore: false,
            // AWSJSON elements arrive as strings.
            ops: [JSON.stringify({ opId: 'op-1', seq: 1, type: 'note.create' })],
          },
        },
      }));
    };
    const transport = Backend.createAppSyncTransport({
      config: CONFIG,
      auth: { getIdToken: () => Promise.resolve('fixture-id-token') },
      fetch,
    });
    const op = {
      v: 1, opId: 'op-1', spaceId: 'space-1', deviceId: 'device-1',
      actorId: 'spoofed', seq: 99, queuedAt: 123,
      hlc: { wall: 1, counter: 0, deviceId: 'device-1' },
      type: 'note.create', payload: { noteId: 'note-1' }, clientTs: 1,
    };
    const ack = await transport.appendOps('space-1', [op]);
    assert.deepStrictEqual(ack, {
      results: [{ opId: 'op-1', seq: 1, deduped: false }], headSeq: 1,
    });
    assert.strictEqual(requests[0].url, CONFIG.graphqlUrl);
    assert.strictEqual(requests[0].init.headers.Authorization, 'fixture-id-token');
    const sentOps = requests[0].body.variables.ops;
    assert.strictEqual(typeof sentOps[0], 'string');
    const sent = JSON.parse(sentOps[0]);
    assert.strictEqual(sent.actorId, null);
    assert.ok(!('seq' in sent), 'seq is server-assigned');
    assert.ok(!('queuedAt' in sent), 'outbox bookkeeping stays local');

    const page = await transport.opsSince('space-1', 0, 200);
    assert.deepStrictEqual(page.ops, [
      { opId: 'op-1', seq: 1, type: 'note.create' },
    ]);
    assert.strictEqual(page.headSeq, 1);
    assert.strictEqual(page.hasMore, false);
  });

  await check('transport: ensureSpace conflict is ok, list paginates', async () => {
    let listCalls = 0;
    const fetch = (url, init) => {
      const query = JSON.parse(init.body).query;
      if (query.includes('createSpace')) {
        return Promise.resolve(jsonResponse(200, {
          data: { createSpace: null },
          errors: [{
            message: 'The conditional request failed',
            errorType: 'DynamoDB:ConditionalCheckFailedException',
          }],
        }));
      }
      listCalls += 1;
      return Promise.resolve(jsonResponse(200, {
        data: {
          listSpaces: listCalls === 1
            ? { items: [{ id: 'space-1', name: 'One' }], nextToken: 'tok' }
            : { items: [{ id: 'space-2', name: 'Two' }], nextToken: null },
        },
      }));
    };
    const transport = Backend.createAppSyncTransport({
      config: CONFIG,
      auth: { getIdToken: () => Promise.resolve('t') },
      fetch,
    });
    assert.deepStrictEqual(
      await transport.ensureSpace({ id: 'space-1', name: 'One' }),
      { id: 'space-1', existed: true }
    );
    const spaces = await transport.listRemoteSpaces();
    assert.deepStrictEqual(spaces.map((s) => s.id), ['space-1', 'space-2']);
  });

  await check('transport: GraphQL errors map to sync codes', async () => {
    function transportReturning(status, payload) {
      return Backend.createAppSyncTransport({
        config: CONFIG,
        auth: { getIdToken: () => Promise.resolve('t') },
        fetch: () => Promise.resolve(jsonResponse(status, payload)),
      });
    }
    await assert.rejects(
      transportReturning(200, {
        errors: [{ message: '[FORBIDDEN] caller may not append to this space' }],
      }).appendOps('space-1', []),
      (err) => err.code === 'FORBIDDEN'
    );
    await assert.rejects(
      transportReturning(401, {
        errors: [{ message: 'Unauthorized', errorType: 'UnauthorizedException' }],
      }).opsSince('space-1', 0, 10),
      (err) => err.code === 'UNAUTHORIZED'
    );
    const offline = Backend.createAppSyncTransport({
      config: CONFIG,
      auth: { getIdToken: () => Promise.resolve('t') },
      fetch: () => Promise.reject(new Error('down')),
    });
    await assert.rejects(offline.opsSince('space-1', 0, 10), (err) => {
      assert.strictEqual(err.code, 'NETWORK');
      assert.strictEqual(err.retryable, true);
      return true;
    });
  });

  await check('app: ensureSpace errors surface, rename draft survives sync', async () => {
    const root = path.join(__dirname, '..');
    const app = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
    // ensureSpace rejects before the sync client runs, so its
    // error must be reported (with pending count) in syncOne,
    // not swallowed by syncAllSpaces.
    const syncOne = app.slice(
      app.indexOf('function syncOne('),
      app.indexOf('function discoverRemoteSpaces(')
    );
    assert.match(syncOne, /ensureSpace\(space\)\.then\(/);
    assert.match(syncOne, /reportSyncError\(spaceId, err\)/);
    const report = app.slice(
      app.indexOf('function reportSyncError('),
      app.indexOf('function syncOne(')
    );
    assert.match(report, /listOutbox\(spaceId\)/);
    assert.match(report, /Sync error: /);
    assert.match(report, /queued; edits are safe/);
    // Space rename saves only on change: a focused space-name
    // input is a draft renderSpace must not overwrite, and a
    // sync pull must not re-render over it either.
    const renderSpace = app.slice(
      app.indexOf('function renderSpace()'),
      app.indexOf('function renderNote(')
    );
    assert.match(
      renderSpace,
      /document\.activeElement !== els\['space-name'\]/
    );
    assert.match(syncOne, /active === els\['space-name'\]/);
  });

  await check('entry: index is the app shell, scripts in lane order', async () => {
    const root = path.join(__dirname, '..');
    const index = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
    assert.ok(!/pocket garden/i.test(index), 'pocket garden entry is gone');
    const order = [
      'js/model.js', 'js/oplog.js', 'js/storage.js', 'js/sync.js',
      'js/auth-ui.js', 'js/backend.js', 'js/app.js',
    ];
    let at = -1;
    for (const src of order) {
      const next = index.indexOf(src);
      assert.ok(next > at, src + ' loads in order');
      at = next;
    }
    for (const id of ['mode-banner', 'spaces', 'auth', 'notes', 'sync-status']) {
      assert.ok(index.includes('id="' + id + '"'), 'mount point #' + id);
    }
    const app = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
    assert.match(app, /loadConfig\(\)/);
    assert.match(app, /createSyncClient/);
    assert.match(app, /listRemoteSpaces/);
    assert.match(app, /localEdit/);
    // Remote-space discovery runs on every sync, not only at
    // sign-in: syncAllSpaces (the 30s poll + Sync now path)
    // discovers/materialises before enumerating local spaces,
    // so a second device's new space appears without reload.
    const syncAll = app.slice(
      app.indexOf('function syncAllSpaces()'),
      app.indexOf('function startSync(')
    );
    assert.ok(
      syncAll.indexOf('discoverRemoteSpaces()') >= 0 &&
        syncAll.indexOf('discoverRemoteSpaces()') <
          syncAll.indexOf('store.listSpaces()'),
      'syncAllSpaces discovers remote spaces before local sync'
    );
    assert.match(app, /function discoverRemoteSpaces\(\) \{[^}]*listRemoteSpaces/);
    // The real outputs file is deploy-placed, never committed.
    assert.ok(
      !fs.existsSync(path.join(root, 'public/amplify_outputs.json')),
      'amplify_outputs.json must not be in the repo'
    );
    const gitignore = fs.readFileSync(
      path.join(root, 'public/.gitignore'), 'utf8'
    );
    assert.match(gitignore, /^amplify_outputs\.json$/m);
  });

  console.log('\n' + checks + ' checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
