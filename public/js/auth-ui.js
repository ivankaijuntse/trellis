/*
 * Trellis auth UI shell — lane H (board #627).
 *
 * Signed-out is a fully local app; sign-in is opt-in sync (board
 * #617). This module is the shell only: a small state machine plus a
 * DOM mount, talking to an injected auth adapter. It makes no real
 * Cognito (or any network) calls itself — backend.js supplies the
 * live Cognito adapter (board #670) behind this exact interface:
 *
 *   auth.currentUser()            -> Promise<{ email } | null>
 *   auth.signIn(email, password)  -> Promise<{ email }>
 *   auth.signUp(email, password)  -> Promise<{ email, needsConfirm }>
 *   auth.confirmSignUp(email, code) -> Promise<{ email }>
 *   auth.signOut()                -> Promise<void>
 *
 * Email sign-in only, no SMS (board #617 cost rules). Passwords are
 * passed straight to the adapter and never stored, logged or put in
 * state snapshots. The default adapter rejects with code
 * 'AUTH_NOT_CONFIGURED' so the shell can ship before the backend and
 * say so honestly instead of pretending to sign in.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.TrellisAuthUi = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MIN_PASSWORD_LENGTH = 8;

  function codedError(code, message) {
    var err = new Error(message);
    err.code = code;
    return err;
  }

  function validateEmail(email) {
    if (typeof email !== 'string') return 'Enter an email address.';
    var trimmed = email.trim();
    // Deliberately permissive: the backend is the authority; this
    // only catches obvious typos before a round trip.
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      return 'That email address does not look complete.';
    }
    return null;
  }

  function validatePassword(password) {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
      return 'Use at least ' + MIN_PASSWORD_LENGTH + ' characters.';
    }
    return null;
  }

  function notConfigured() {
    return Promise.reject(
      codedError(
        'AUTH_NOT_CONFIGURED',
        'Sync accounts are not available yet; Trellis keeps working locally.'
      )
    );
  }

  var stubAuth = {
    currentUser: function () {
      return Promise.resolve(null);
    },
    signIn: notConfigured,
    signUp: notConfigured,
    confirmSignUp: notConfigured,
    signOut: function () {
      return Promise.resolve();
    },
  };

  /*
   * States: 'signed-out' | 'busy' | 'confirm' | 'signed-in'.
   * Snapshot: { state, email, error, mode: 'sign-in'|'sign-up' }.
   * `error` is a display string or null; adapter error codes are
   * mapped to plain language, raw adapter messages never surface.
   */
  function createAuthController(options) {
    options = options || {};
    var auth = options.auth || stubAuth;
    var onChange = options.onChange || function () {};
    var snapshot = {
      state: 'signed-out',
      email: null,
      error: null,
      mode: 'sign-in',
    };
    // Generation guard (board #645): every auth operation captures
    // the current generation; signOut (and each new operation)
    // bumps it, so a stale async resolution can never overwrite a
    // newer state — e.g. signOut during a busy signIn stays
    // signed-out, and a restore() that started before signIn cannot
    // clobber the signed-in result.
    var generation = 0;
    var busy = false;

    function emit(patch) {
      snapshot = Object.assign({}, snapshot, patch);
      onChange(Object.assign({}, snapshot));
      return Object.assign({}, snapshot);
    }

    function friendlyError(err) {
      var code = err && err.code;
      if (code === 'AUTH_NOT_CONFIGURED') return err.message;
      if (code === 'INVALID_CREDENTIALS') {
        return 'Email or password did not match.';
      }
      if (code === 'USER_EXISTS') {
        return 'An account with that email already exists; sign in instead.';
      }
      if (code === 'BAD_CODE') return 'That confirmation code did not match.';
      if (code === 'OFFLINE') {
        return 'You appear to be offline; your garden is safe on this device.';
      }
      if (code === 'CONFIRMED_SIGN_IN') {
        return 'Account confirmed; sign in to start syncing.';
      }
      if (code === 'WEAK_PASSWORD') {
        return 'That password does not meet the account password policy.';
      }
      if (code === 'THROTTLED') {
        return 'Too many attempts; wait a moment and retry.';
      }
      return 'Something went wrong; please try again.';
    }

    // `errorPatch(err)` may return a snapshot patch for coded
    // errors that need a state other than the default settle
    // (e.g. an unconfirmed account goes to the confirm form).
    function run(work, errorPatch) {
      var before = snapshot.state;
      generation += 1;
      var gen = generation;
      busy = true;
      emit({ state: 'busy', error: null });
      function settle(patch) {
        if (gen !== generation) return Object.assign({}, snapshot);
        busy = false;
        return emit(patch);
      }
      return work(settle).catch(function (err) {
        var patch = errorPatch && errorPatch(err);
        if (patch) return settle(patch);
        // A confirmed-but-not-signed-in account lands back on
        // the sign-in form, not the confirm form: both the mode
        // and the state must leave 'confirm' (board #673).
        var confirmed = err && err.code === 'CONFIRMED_SIGN_IN';
        return settle({
          state: confirmed
            ? 'signed-out'
            : before === 'confirm'
              ? 'confirm'
              : 'signed-out',
          error: friendlyError(err),
          mode: confirmed ? 'sign-in' : snapshot.mode,
        });
      });
    }

    function guarded() {
      // Double-submit / overlapping operations are ignored while
      // one is in flight (signOut is the exception: always allowed).
      return busy ? Promise.resolve(Object.assign({}, snapshot)) : null;
    }

    return {
      getState: function () {
        return Object.assign({}, snapshot);
      },
      setMode: function (mode) {
        return emit({
          mode: mode === 'sign-up' ? 'sign-up' : 'sign-in',
          error: null,
        });
      },
      restore: function () {
        var blocked = guarded();
        if (blocked) return blocked;
        // Bump like every other operation: a second restore (or a
        // signIn) supersedes this one, whose stale resolution must
        // never emit (board #652).
        generation += 1;
        var gen = generation;
        return auth
          .currentUser()
          .then(function (user) {
            if (gen !== generation) return Object.assign({}, snapshot);
            if (user && user.email) {
              return emit({ state: 'signed-in', email: user.email, error: null });
            }
            return emit({ state: 'signed-out', email: null });
          })
          .catch(function () {
            if (gen !== generation) return Object.assign({}, snapshot);
            return emit({ state: 'signed-out', email: null });
          });
      },
      signIn: function (email, password) {
        var blocked = guarded();
        if (blocked) return blocked;
        var problem = validateEmail(email) || validatePassword(password);
        if (problem) return Promise.resolve(emit({ error: problem }));
        var clean = email.trim();
        return run(
          function (settle) {
            return auth.signIn(clean, password).then(function (user) {
              return settle({
                state: 'signed-in',
                email: (user && user.email) || clean,
                error: null,
              });
            });
          },
          function (err) {
            // Account exists but was never confirmed: route to
            // the confirmation-code form instead of a dead end.
            if (err && err.code === 'USER_NOT_CONFIRMED') {
              return {
                state: 'confirm',
                email: clean,
                error:
                  'This account still needs its confirmation code.',
              };
            }
            return null;
          }
        );
      },
      signUp: function (email, password) {
        var blocked = guarded();
        if (blocked) return blocked;
        var problem = validateEmail(email) || validatePassword(password);
        if (problem) return Promise.resolve(emit({ error: problem }));
        var clean = email.trim();
        return run(function (settle) {
          return auth.signUp(clean, password).then(function (result) {
            if (result && result.needsConfirm) {
              return settle({ state: 'confirm', email: clean, error: null });
            }
            return settle({
              state: 'signed-in',
              email: (result && result.email) || clean,
              error: null,
            });
          });
        });
      },
      confirmSignUp: function (code) {
        var blocked = guarded();
        if (blocked) return blocked;
        if (!code || !String(code).trim()) {
          return Promise.resolve(emit({ error: 'Enter the confirmation code.' }));
        }
        var email = snapshot.email;
        return run(function (settle) {
          return auth
            .confirmSignUp(email, String(code).trim())
            .then(function (user) {
              return settle({
                state: 'signed-in',
                email: (user && user.email) || email,
                error: null,
              });
            });
        });
      },
      signOut: function () {
        // Bump first so any in-flight signIn/restore resolution is
        // stale, then capture: if a newer operation (e.g. signIn)
        // starts while signOut is pending, this signOut's own
        // resolution is stale and must not clobber it (#652).
        generation += 1;
        var gen = generation;
        busy = false;
        return auth
          .signOut()
          .catch(function () {})
          .then(function () {
            if (gen !== generation) return Object.assign({}, snapshot);
            // Local data is untouched by sign-out; sync simply stops.
            return emit({ state: 'signed-out', email: null, error: null });
          });
      },
    };
  }

  /*
   * Minimal DOM shell. Builds nodes with textContent only (no
   * innerHTML), so emails and errors can never inject markup.
   * `onSignedIn(email)` / `onSignedOut()` let the app start/stop
   * the sync client. Returns { destroy }.
   */
  function mountAuthShell(element, options) {
    options = options || {};
    if (!element || typeof document === 'undefined') {
      throw codedError('BAD_CONFIG', 'mountAuthShell needs a DOM element');
    }
    var controller =
      options.controller ||
      createAuthController(
        Object.assign({}, options, {
          onChange: function (state) {
            render(state);
            if (options.onChange) options.onChange(state);
          },
        })
      );
    var doc = element.ownerDocument || document;

    function el(tag, text) {
      var node = doc.createElement(tag);
      if (text) node.textContent = text;
      return node;
    }

    function field(labelText, type, autocomplete) {
      var label = el('label', labelText);
      var input = doc.createElement('input');
      input.type = type;
      input.autocomplete = autocomplete;
      input.required = true;
      label.appendChild(input);
      return { label: label, input: input };
    }

    function render(state) {
      element.replaceChildren();
      var box = el('div');
      box.className = 'trellis-auth';
      var status = el('p');
      status.setAttribute('aria-live', 'polite');
      if (state.error) status.textContent = state.error;
      box.appendChild(status);

      if (state.state === 'busy') {
        var working = el('button', 'Working…');
        working.type = 'button';
        working.disabled = true;
        box.appendChild(working);
      } else if (state.state === 'signed-in') {
        box.appendChild(el('p', 'Syncing as ' + state.email));
        var out = el('button', 'Sign out');
        out.type = 'button';
        out.addEventListener('click', function () {
          controller.signOut().then(function () {
            if (options.onSignedOut) options.onSignedOut();
          });
        });
        box.appendChild(out);
      } else if (state.state === 'confirm') {
        box.appendChild(
          el('p', 'Enter the code emailed to ' + state.email + '.')
        );
        var code = field('Confirmation code', 'text', 'one-time-code');
        var confirmForm = el('form');
        confirmForm.appendChild(code.label);
        var confirmButton = el('button', 'Confirm');
        confirmButton.type = 'submit';
        confirmButton.disabled = state.state === 'busy';
        confirmForm.appendChild(confirmButton);
        confirmForm.addEventListener('submit', function (event) {
          event.preventDefault();
          controller.confirmSignUp(code.input.value).then(afterAuth);
        });
        box.appendChild(confirmForm);
      } else {
        var signUp = state.mode === 'sign-up';
        box.appendChild(
          el(
            'p',
            signUp
              ? 'Create an account to sync this garden across devices.'
              : 'Sign in to sync this garden across devices. ' +
                  'Trellis works fully without an account.'
          )
        );
        var email = field('Email', 'email', 'email');
        var password = field(
          'Password',
          'password',
          signUp ? 'new-password' : 'current-password'
        );
        var form = el('form');
        form.appendChild(email.label);
        form.appendChild(password.label);
        var submit = el('button', signUp ? 'Create account' : 'Sign in');
        submit.type = 'submit';
        submit.disabled = state.state === 'busy';
        form.appendChild(submit);
        form.addEventListener('submit', function (event) {
          event.preventDefault();
          var action = signUp ? controller.signUp : controller.signIn;
          action(email.input.value, password.input.value).then(afterAuth);
        });
        box.appendChild(form);
        var toggle = el(
          'button',
          signUp ? 'Already have an account? Sign in' : 'New here? Create an account'
        );
        toggle.type = 'button';
        toggle.addEventListener('click', function () {
          controller.setMode(signUp ? 'sign-in' : 'sign-up');
        });
        box.appendChild(toggle);
      }
      element.appendChild(box);
    }

    function afterAuth(state) {
      if (state.state === 'signed-in' && options.onSignedIn) {
        options.onSignedIn(state.email);
      }
    }

    var previousOnChange = options.onChange;
    // Re-wrap: controller was possibly created by caller without our
    // render hook, so poll through a subscription shim if provided.
    if (options.controller && typeof options.controller.subscribe === 'function') {
      options.controller.subscribe(render);
    }
    render(controller.getState());
    controller.restore().then(render);

    // When we created the controller, route its changes to render by
    // recreating with a chained onChange is overkill; instead wrap
    // the mutating methods so the shell always re-renders.
    ['setMode', 'signIn', 'signUp', 'confirmSignUp', 'signOut'].forEach(
      function (name) {
        var original = controller[name].bind(controller);
        controller[name] = function () {
          var result = original.apply(null, arguments);
          // Render synchronously so the busy/disabled state is
          // visible while the operation is in flight, not only
          // after it settles.
          render(controller.getState());
          if (result && typeof result.then === 'function') {
            return result.then(function (state) {
              render(state);
              if (previousOnChange) previousOnChange(state);
              return state;
            });
          }
          render(controller.getState());
          return result;
        };
      }
    );

    return {
      controller: controller,
      destroy: function () {
        element.replaceChildren();
      },
    };
  }

  return {
    MIN_PASSWORD_LENGTH: MIN_PASSWORD_LENGTH,
    validateEmail: validateEmail,
    validatePassword: validatePassword,
    stubAuth: stubAuth,
    createAuthController: createAuthController,
    mountAuthShell: mountAuthShell,
  };
});
