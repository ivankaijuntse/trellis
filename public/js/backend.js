/*
 * Trellis live-backend wiring (board #670).
 *
 * Connects the lane H shells to the deployed Amplify Gen 2 backend
 * without a build step or packages:
 *
 *   - Runtime config: `amplify_outputs.json` is fetched from beside
 *     index.html (`./amplify_outputs.json`, i.e. `public/` in the
 *     repo, the directory that gets uploaded). The real file is
 *     generated at deploy time and is never committed (see
 *     public/.gitignore); when it is missing or malformed the app
 *     runs in a clearly labelled local-only mode and never pretends
 *     to be live. No account ids or endpoints are baked into code.
 *   - Auth: a Cognito user-pool adapter behind the exact interface
 *     auth-ui.js expects. Sign-in uses USER_SRP_AUTH (the flow the
 *     Gen 2 default app client enables; USER_PASSWORD_AUTH is not
 *     enabled on it), so the password never leaves the device.
 *     Sessions persist in localStorage and refresh with
 *     REFRESH_TOKEN_AUTH. Sign-up/confirm use the plain Cognito
 *     JSON API; email only, no SMS.
 *   - Transport: AppSync GraphQL `appendOps` / `opsSince` behind
 *     the exact interface sync.js expects, plus `ensureSpace` /
 *     `listRemoteSpaces` for the owner-checked Space row the
 *     backend role check requires before any op is accepted.
 *     The Cognito ID token is the Authorization header (user-pool
 *     auth mode, no API key).
 *
 * Everything network-shaped is injectable ({ fetch, storage, now,
 * randomBytes }) so tests drive it against schema-shaped fixtures
 * and a mock Cognito/AppSync; nothing here deploys or holds AWS
 * credentials beyond the signed-in user's own tokens.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TrellisBackend = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var CONFIG_URL = './amplify_outputs.json';
  var SESSION_KEY = 'trellis.auth.v1';

  function codedError(code, message) {
    var err = new Error(message);
    err.code = code;
    return err;
  }

  /* ---------------- runtime config ---------------- */

  // Validate the subset of amplify_outputs.json the client uses.
  // Returns null (=> local-only mode) for anything missing or
  // malformed rather than guessing at endpoints.
  function parseOutputs(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var auth = raw.auth || {};
    var data = raw.data || {};
    var region = auth.aws_region || data.aws_region;
    var userPoolId = auth.user_pool_id;
    var clientId = auth.user_pool_client_id;
    var graphqlUrl = data.url;
    if (typeof region !== 'string' || !/^[a-z]{2}-[a-z]+-\d+$/.test(region)) {
      return null;
    }
    if (
      typeof userPoolId !== 'string' ||
      userPoolId.indexOf(region + '_') !== 0 ||
      userPoolId.length <= region.length + 1
    ) {
      return null;
    }
    if (typeof clientId !== 'string' || !/^[A-Za-z0-9]{10,}$/.test(clientId)) {
      return null;
    }
    if (typeof graphqlUrl !== 'string' || !/^https:\/\//.test(graphqlUrl)) {
      return null;
    }
    return {
      region: region,
      userPoolId: userPoolId,
      clientId: clientId,
      graphqlUrl: graphqlUrl,
    };
  }

  // Never throws: a missing/invalid outputs file is the expected
  // local-only state, reported as such so the UI can label it.
  function loadConfig(options) {
    options = options || {};
    var doFetch = options.fetch || defaultFetch();
    var url = options.url || CONFIG_URL;
    if (!doFetch) {
      return Promise.resolve({ mode: 'local', config: null, reason: 'no-fetch' });
    }
    return doFetch(url, { cache: 'no-store' })
      .then(function (res) {
        if (!res || !res.ok) {
          return { mode: 'local', config: null, reason: 'missing-config' };
        }
        return res.json().then(
          function (raw) {
            var config = parseOutputs(raw);
            return config
              ? { mode: 'live', config: config, reason: null }
              : { mode: 'local', config: null, reason: 'invalid-config' };
          },
          function () {
            return { mode: 'local', config: null, reason: 'invalid-config' };
          }
        );
      })
      .catch(function () {
        return { mode: 'local', config: null, reason: 'missing-config' };
      });
  }

  function defaultFetch() {
    return typeof fetch !== 'undefined' ? fetch : null;
  }

  /* ---------------- byte / hex helpers ---------------- */

  function utf8(text) {
    return new TextEncoder().encode(text);
  }

  function bytesToHex(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i += 1) {
      out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
  }

  function hexToBytes(hex) {
    var clean = hex.length % 2 ? '0' + hex : hex;
    var out = new Uint8Array(clean.length / 2);
    for (var i = 0; i < out.length; i += 1) {
      out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  function bytesToBase64(bytes) {
    var binary = '';
    for (var i = 0; i < bytes.length; i += 1) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  function base64ToBytes(text) {
    var binary = atob(text);
    var out = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  }

  function concatBytes(parts) {
    var total = parts.reduce(function (n, p) { return n + p.length; }, 0);
    var out = new Uint8Array(total);
    var offset = 0;
    parts.forEach(function (p) {
      out.set(p, offset);
      offset += p.length;
    });
    return out;
  }

  function subtle() {
    var c = typeof crypto !== 'undefined' ? crypto : null;
    if (!c || !c.subtle) {
      throw codedError('NO_CRYPTO', 'WebCrypto is required for sign-in');
    }
    return c.subtle;
  }

  function sha256(bytes) {
    return subtle().digest('SHA-256', bytes).then(function (buf) {
      return new Uint8Array(buf);
    });
  }

  function hmacSha256(keyBytes, messageBytes) {
    return subtle()
      .importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, [
        'sign',
      ])
      .then(function (key) {
        return subtle().sign('HMAC', key, messageBytes);
      })
      .then(function (buf) {
        return new Uint8Array(buf);
      });
  }

  /* ---------------- Cognito SRP (USER_SRP_AUTH) ----------------
   * SRP-6a variant Cognito uses: 3072-bit MODP prime (RFC 3526
   * group 15), g = 2, k = SHA256(pad(N) || pad(g)), session key
   * HKDF-HMAC-SHA256(salt = pad(u), ikm = pad(S),
   * info = "Caldera Derived Key", 16 bytes), claim signature
   * HMAC(key, poolName || userIdForSrp || secretBlock || timestamp)
   * with timestamp "ddd MMM D HH:mm:ss UTC YYYY". pad() is the
   * two's-complement-safe encoding: even-length hex, with a leading
   * zero byte when the top bit would read as a sign bit.
   */
  var SRP_N_HEX =
    'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD1' +
    '29024E088A67CC74020BBEA63B139B22514A08798E3404DD' +
    'EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245' +
    'E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED' +
    'EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3D' +
    'C2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F' +
    '83655D23DCA3AD961C62F356208552BB9ED529077096966D' +
    '670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B' +
    'E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9' +
    'DE2BCBF6955817183995497CEA956AE515D2261898FA0510' +
    '15728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64' +
    'ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7' +
    'ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6B' +
    'F12FFA06D98A0864D87602733EC86A64521F2B18177B200C' +
    'BBE117577A615D6C770988C0BAD946E208E24FA074E5AB31' +
    '43DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF';
  var SRP_N = BigInt('0x' + SRP_N_HEX);
  var SRP_G = 2n;

  function modPow(base, exponent, modulus) {
    var result = 1n;
    var b = ((base % modulus) + modulus) % modulus;
    var e = exponent;
    while (e > 0n) {
      if (e & 1n) result = (result * b) % modulus;
      b = (b * b) % modulus;
      e >>= 1n;
    }
    return result;
  }

  // padHex for a BigInt or a hex string, returned as bytes.
  function padBytes(value) {
    var hex = typeof value === 'bigint' ? value.toString(16) : String(value);
    if (hex.length % 2) hex = '0' + hex;
    if (parseInt(hex.slice(0, 2), 16) >= 0x80) hex = '00' + hex;
    return hexToBytes(hex);
  }

  function hashHex(bytes) {
    return sha256(bytes).then(bytesToHex);
  }

  var srpKPromise = null;
  function srpK() {
    if (!srpKPromise) {
      srpKPromise = sha256(concatBytes([padBytes(SRP_N), padBytes(SRP_G)]))
        .then(function (digest) {
          return BigInt('0x' + bytesToHex(digest));
        });
    }
    return srpKPromise;
  }

  function formatSrpTimestamp(date) {
    var days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    var months = [
      'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
      'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
    ];
    function two(n) { return String(n).padStart(2, '0'); }
    return (
      days[date.getUTCDay()] + ' ' + months[date.getUTCMonth()] + ' ' +
      date.getUTCDate() + ' ' + two(date.getUTCHours()) + ':' +
      two(date.getUTCMinutes()) + ':' + two(date.getUTCSeconds()) +
      ' UTC ' + date.getUTCFullYear()
    );
  }

  // One SRP exchange. `call(action, body)` is the Cognito JSON API;
  // returns the AuthenticationResult on success.
  function srpSignIn(call, config, email, password, helpers) {
    var poolName = config.userPoolId.split('_')[1];
    var aBytes = helpers.randomBytes(128);
    var a = BigInt('0x' + bytesToHex(aBytes)) % SRP_N;
    if (a === 0n) a = 1n;
    var A = modPow(SRP_G, a, SRP_N);
    if (A % SRP_N === 0n) {
      return Promise.reject(codedError('SRP_FAILED', 'SRP public value invalid'));
    }
    return call('InitiateAuth', {
      AuthFlow: 'USER_SRP_AUTH',
      ClientId: config.clientId,
      AuthParameters: { USERNAME: email, SRP_A: A.toString(16) },
    }).then(function (init) {
      if (!init || init.ChallengeName !== 'PASSWORD_VERIFIER') {
        throw codedError(
          'UNSUPPORTED_CHALLENGE',
          'Unexpected sign-in challenge: ' +
            ((init && init.ChallengeName) || 'none')
        );
      }
      var params = init.ChallengeParameters || {};
      var userIdForSrp = params.USER_ID_FOR_SRP || email;
      var B = BigInt('0x' + params.SRP_B);
      var saltHex = params.SALT;
      var secretBlock = params.SECRET_BLOCK;
      if (B % SRP_N === 0n) {
        throw codedError('SRP_FAILED', 'SRP server value invalid');
      }
      return Promise.all([
        srpK(),
        sha256(concatBytes([padBytes(A), padBytes(B)])),
        hashHex(utf8(poolName + userIdForSrp + ':' + password)),
      ]).then(function (values) {
        var k = values[0];
        var u = BigInt('0x' + bytesToHex(values[1]));
        if (u === 0n) throw codedError('SRP_FAILED', 'SRP scrambling value invalid');
        return sha256(concatBytes([padBytes(saltHex), hexToBytes(values[2])]))
          .then(function (xDigest) {
            var x = BigInt('0x' + bytesToHex(xDigest));
            var base = B - k * modPow(SRP_G, x, SRP_N);
            var S = modPow(base, a + u * x, SRP_N);
            // HKDF: extract with pad(u) as salt, expand once.
            return hmacSha256(padBytes(u), padBytes(S)).then(function (prk) {
              return hmacSha256(
                prk,
                concatBytes([utf8('Caldera Derived Key'), new Uint8Array([1])])
              );
            });
          })
          .then(function (expanded) {
            var key = expanded.slice(0, 16);
            var timestamp = formatSrpTimestamp(new Date(helpers.now()));
            var message = concatBytes([
              utf8(poolName),
              utf8(userIdForSrp),
              base64ToBytes(secretBlock),
              utf8(timestamp),
            ]);
            return hmacSha256(key, message).then(function (signature) {
              return call('RespondToAuthChallenge', {
                ChallengeName: 'PASSWORD_VERIFIER',
                ClientId: config.clientId,
                ChallengeResponses: {
                  USERNAME: userIdForSrp,
                  PASSWORD_CLAIM_SECRET_BLOCK: secretBlock,
                  PASSWORD_CLAIM_SIGNATURE: bytesToBase64(signature),
                  TIMESTAMP: timestamp,
                },
              });
            });
          });
      });
    }).then(function (result) {
      if (!result || !result.AuthenticationResult) {
        throw codedError(
          'UNSUPPORTED_CHALLENGE',
          'Unexpected sign-in challenge: ' +
            ((result && result.ChallengeName) || 'none')
        );
      }
      return result.AuthenticationResult;
    });
  }

  /* ---------------- Cognito auth adapter ---------------- */

  function mapCognitoError(err) {
    var type = (err && (err.__type || err.code)) || '';
    var name = String(type).split('#').pop();
    if (
      name === 'NotAuthorizedException' ||
      name === 'UserNotFoundException' ||
      name === 'PasswordResetRequiredException'
    ) {
      return codedError('INVALID_CREDENTIALS', 'Email or password did not match.');
    }
    if (name === 'UsernameExistsException') {
      return codedError('USER_EXISTS', 'An account with that email already exists.');
    }
    if (name === 'CodeMismatchException' || name === 'ExpiredCodeException') {
      return codedError('BAD_CODE', 'That confirmation code did not match.');
    }
    if (name === 'UserNotConfirmedException') {
      return codedError('USER_NOT_CONFIRMED', 'This account still needs its confirmation code.');
    }
    if (name === 'InvalidPasswordException') {
      return codedError(
        'WEAK_PASSWORD',
        'That password does not meet the account password policy.'
      );
    }
    if (name === 'LimitExceededException' || name === 'TooManyRequestsException') {
      return codedError('THROTTLED', 'Too many attempts; wait a moment and retry.');
    }
    if (err && err.code) return err;
    return codedError('AUTH_FAILED', 'Sign-in failed; please try again.');
  }

  function createCognitoAuth(options) {
    options = options || {};
    var config = options.config;
    if (!config) throw codedError('BAD_CONFIG', 'createCognitoAuth needs config');
    var doFetch = options.fetch || defaultFetch();
    var storage =
      options.storage ||
      (typeof localStorage !== 'undefined' ? localStorage : null);
    var now = options.now || Date.now;
    var randomBytes =
      options.randomBytes ||
      function (n) {
        var bytes = new Uint8Array(n);
        crypto.getRandomValues(bytes);
        return bytes;
      };
    var endpoint = 'https://cognito-idp.' + config.region + '.amazonaws.com/';
    // Held in memory only, between signUp and confirmSignUp, so a
    // freshly confirmed account can sign straight in. Never stored.
    var pendingPassword = null;
    var session = readSession();

    function readSession() {
      if (!storage) return null;
      try {
        var raw = storage.getItem(SESSION_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch (e) {
        return null;
      }
    }

    function writeSession(next) {
      session = next;
      if (!storage) return;
      try {
        if (next) storage.setItem(SESSION_KEY, JSON.stringify(next));
        else storage.removeItem(SESSION_KEY);
      } catch (e) {
        /* session simply will not persist */
      }
    }

    function call(action, body) {
      return doFetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-amz-json-1.1',
          'X-Amz-Target': 'AWSCognitoIdentityProviderService.' + action,
        },
        body: JSON.stringify(body),
      }).then(
        function (res) {
          return res.json().catch(function () { return {}; }).then(function (data) {
            if (!res.ok) throw mapCognitoError(data);
            return data;
          });
        },
        function () {
          throw codedError('OFFLINE', 'Network request to Cognito failed.');
        }
      );
    }

    function saveAuthResult(email, result) {
      var expiresIn = (result && result.ExpiresIn) || 3600;
      writeSession({
        email: email,
        idToken: result.IdToken,
        accessToken: result.AccessToken,
        // Refresh responses omit the refresh token; keep the old one.
        refreshToken:
          result.RefreshToken || (session && session.refreshToken) || null,
        expiresAt: now() + expiresIn * 1000,
      });
      return { email: email };
    }

    function refresh() {
      if (!session || !session.refreshToken) {
        return Promise.reject(codedError('SIGNED_OUT', 'No session to refresh.'));
      }
      var email = session.email;
      var refreshToken = session.refreshToken;
      return call('InitiateAuth', {
        AuthFlow: 'REFRESH_TOKEN_AUTH',
        ClientId: config.clientId,
        AuthParameters: { REFRESH_TOKEN: refreshToken },
      }).then(function (data) {
        // Sign-out (or a fresh sign-in) while the refresh was in
        // flight wins: a late completion must not saveAuthResult
        // over the newer session state and resurrect a signed-out
        // session. Identity is the refresh token captured above;
        // a concurrent refresh of the same session keeps it, so
        // duplicate refreshes still complete idempotently.
        if (
          !session ||
          session.email !== email ||
          session.refreshToken !== refreshToken
        ) {
          throw codedError('SIGNED_OUT', 'Session changed during refresh.');
        }
        if (!data.AuthenticationResult) {
          throw codedError('SIGNED_OUT', 'Session refresh was refused.');
        }
        return saveAuthResult(email, data.AuthenticationResult);
      });
    }

    // A currently-valid ID token, refreshing first when it has
    // expired (with a minute of slack). Rejects SIGNED_OUT when
    // there is no usable session; sync surfaces that as an error
    // state instead of pushing unauthenticated.
    function getIdToken() {
      if (session && session.idToken && session.expiresAt - 60000 > now()) {
        return Promise.resolve(session.idToken);
      }
      return refresh().then(function () {
        if (!session || !session.idToken) {
          throw codedError('SIGNED_OUT', 'No session to refresh.');
        }
        return session.idToken;
      });
    }

    return {
      currentUser: function () {
        if (!session || !session.email) return Promise.resolve(null);
        var checked = session;
        return getIdToken().then(
          function () {
            return session ? { email: session.email } : null;
          },
          function (err) {
            // Offline is not signed-out: keep the session so sync
            // resumes when the network returns. Only an auth
            // rejection clears it. A sign-out that raced the
            // refresh already cleared it; stay signed out.
            if (err && err.code === 'OFFLINE' && session === checked) {
              return { email: session.email };
            }
            // Only clear the session we checked; a fresh sign-in
            // that raced us is not ours to clear.
            if (session === checked) writeSession(null);
            return null;
          }
        );
      },
      signIn: function (email, password) {
        return srpSignIn(call, config, email, password, {
          now: now,
          randomBytes: randomBytes,
        }).then(function (result) {
          pendingPassword = null;
          return saveAuthResult(email, result);
        });
      },
      signUp: function (email, password) {
        var self = this;
        return call('SignUp', {
          ClientId: config.clientId,
          Username: email,
          Password: password,
          UserAttributes: [{ Name: 'email', Value: email }],
        }).then(function (data) {
          pendingPassword = password;
          if (data.UserConfirmed) {
            return self.signIn(email, password);
          }
          return { email: email, needsConfirm: true };
        });
      },
      confirmSignUp: function (email, code) {
        var self = this;
        return call('ConfirmSignUp', {
          ClientId: config.clientId,
          Username: email,
          ConfirmationCode: code,
        }).then(function () {
          if (pendingPassword) {
            var password = pendingPassword;
            pendingPassword = null;
            return self.signIn(email, password);
          }
          // Confirmed in a fresh session: no password in memory, so
          // there is no session yet. Say so; the shell routes back
          // to sign-in instead of claiming signed-in.
          throw codedError(
            'CONFIRMED_SIGN_IN',
            'Account confirmed; sign in to start syncing.'
          );
        });
      },
      signOut: function () {
        var accessToken = session && session.accessToken;
        writeSession(null);
        pendingPassword = null;
        if (!accessToken) return Promise.resolve();
        return call('GlobalSignOut', { AccessToken: accessToken }).catch(
          function () { /* local sign-out already done */ }
        );
      },
      getIdToken: getIdToken,
    };
  }

  /* ---------------- AppSync transport ---------------- */

  var APPEND_OPS_MUTATION =
    'mutation AppendOps($spaceId: ID!, $ops: [AWSJSON]!) ' +
    '{ appendOps(spaceId: $spaceId, ops: $ops) ' +
    '{ spaceId headSeq results { opId seq deduped } } }';
  var OPS_SINCE_QUERY =
    'query OpsSince($spaceId: ID!, $cursorSeq: Int, $limit: Int) ' +
    '{ opsSince(spaceId: $spaceId, cursorSeq: $cursorSeq, limit: $limit) ' +
    '{ spaceId headSeq hasMore ops } }';
  var CREATE_SPACE_MUTATION =
    'mutation CreateSpace($input: CreateSpaceInput!) ' +
    '{ createSpace(input: $input) { id name rootId theme autoTidy } }';
  var LIST_SPACES_QUERY =
    'query ListSpaces($limit: Int, $nextToken: String) ' +
    '{ listSpaces(limit: $limit, nextToken: $nextToken) ' +
    '{ items { id name rootId theme autoTidy } nextToken } }';

  // Only the contract envelope goes on the wire: local bookkeeping
  // (outbox queuedAt) and any seq stay home; actorId stays null for
  // the server to stamp.
  function wireOp(op) {
    return {
      v: op.v,
      opId: op.opId,
      spaceId: op.spaceId,
      deviceId: op.deviceId,
      actorId: null,
      hlc: op.hlc,
      type: op.type,
      payload: op.payload,
      clientTs: op.clientTs,
    };
  }

  function mapGraphqlError(errors, status) {
    var first = (errors && errors[0]) || {};
    var message = first.message || '';
    var type = first.errorType || '';
    if (status === 401 || /unauthor/i.test(type + ' ' + message)) {
      return codedError('UNAUTHORIZED', 'Session expired; sign in again.');
    }
    if (/FORBIDDEN|not authorized|unauthorized/i.test(message) && status !== 401) {
      return codedError('FORBIDDEN', message || 'Not allowed for this space.');
    }
    if (/throttl|too many/i.test(type + ' ' + message)) {
      var throttled = codedError('THROTTLED', 'Backend throttled the request.');
      throttled.retryable = true;
      return throttled;
    }
    var err = codedError(
      type || 'GRAPHQL_ERROR',
      message || 'GraphQL request failed (' + status + ').'
    );
    if (status >= 500) err.retryable = true;
    return err;
  }

  function createAppSyncTransport(options) {
    options = options || {};
    var config = options.config;
    var auth = options.auth;
    if (!config || !auth) {
      throw codedError('BAD_CONFIG', 'createAppSyncTransport needs config and auth');
    }
    var doFetch = options.fetch || defaultFetch();

    function graphql(query, variables) {
      return auth.getIdToken().then(function (idToken) {
        return doFetch(config.graphqlUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: idToken,
          },
          body: JSON.stringify({ query: query, variables: variables }),
        }).then(
          function (res) {
            return res.json().catch(function () { return {}; }).then(function (data) {
              if (data.errors && data.errors.length) {
                throw mapGraphqlError(data.errors, res.status);
              }
              if (!res.ok) throw mapGraphqlError(null, res.status);
              return data.data || {};
            });
          },
          function () {
            var err = codedError('NETWORK', 'Network request to AppSync failed.');
            err.retryable = true;
            throw err;
          }
        );
      });
    }

    return {
      appendOps: function (spaceId, ops) {
        // a.json() arguments are AWSJSON: each op travels as a JSON
        // string, which is the only encoding AppSync accepts here.
        return graphql(APPEND_OPS_MUTATION, {
          spaceId: spaceId,
          ops: ops.map(function (op) { return JSON.stringify(wireOp(op)); }),
        }).then(function (data) {
          var result = data.appendOps || {};
          return { results: result.results || [], headSeq: result.headSeq };
        });
      },
      opsSince: function (spaceId, cursorSeq, limit) {
        return graphql(OPS_SINCE_QUERY, {
          spaceId: spaceId,
          cursorSeq: cursorSeq,
          limit: limit,
        }).then(function (data) {
          var result = data.opsSince || {};
          var ops = (result.ops || []).map(function (op) {
            return typeof op === 'string' ? JSON.parse(op) : op;
          });
          return { ops: ops, headSeq: result.headSeq, hasMore: !!result.hasMore };
        });
      },
      // The backend role check needs a Space row owned by the
      // caller before appendOps/opsSince accept anything. Creating
      // an id that already exists (another device won the race, or
      // a retry) is success, not an error; ownership is still
      // enforced server-side on every op call.
      ensureSpace: function (space) {
        return graphql(CREATE_SPACE_MUTATION, {
          input: {
            id: space.id,
            name: space.name,
            rootId: space.rootId || null,
            theme: space.theme || null,
            autoTidy: !!space.autoTidy,
          },
        }).then(
          function (data) { return data.createSpace; },
          function (err) {
            if (
              /already exists|conditionalcheckfailed/i.test(
                (err.code || '') + ' ' + (err.message || '')
              )
            ) {
              return { id: space.id, existed: true };
            }
            throw err;
          }
        );
      },
      listRemoteSpaces: function () {
        var items = [];
        function page(nextToken) {
          return graphql(LIST_SPACES_QUERY, {
            limit: 100,
            nextToken: nextToken || null,
          }).then(function (data) {
            var result = data.listSpaces || {};
            items = items.concat(result.items || []);
            return result.nextToken ? page(result.nextToken) : items;
          });
        }
        return page(null);
      },
    };
  }

  return {
    CONFIG_URL: CONFIG_URL,
    SESSION_KEY: SESSION_KEY,
    parseOutputs: parseOutputs,
    loadConfig: loadConfig,
    createCognitoAuth: createCognitoAuth,
    createAppSyncTransport: createAppSyncTransport,
    wireOp: wireOp,
    // Exposed for tests pinning the SRP wire format.
    _srp: {
      N_HEX: SRP_N_HEX,
      formatTimestamp: formatSrpTimestamp,
      padBytes: padBytes,
    },
  };
});
