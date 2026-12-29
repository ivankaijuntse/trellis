/*
 * Trellis app shell (board #670): the entry page is the real app.
 *
 * Local-first: spaces/notes live in IndexedDB through lane 0/A
 * storage, every edit is an op through `localEdit` (optimistic
 * apply + offline outbox), and rendering is from the stored space.
 * When deploy-generated `amplify_outputs.json` is present and the
 * user signs in, the lane H sync client drains the outbox to
 * AppSync appendOps and pulls by cursor via opsSince; remote
 * spaces owned by the account are discovered and materialised
 * locally so a second device converges on the same gardens.
 * Without the config file the shell says so plainly (local-only
 * mode) and edits simply stay queued in the outbox.
 */
(function () {
  'use strict';

  var Model = window.TrellisModel;
  var Oplog = window.TrellisOplog;
  var Storage = window.TrellisStorage;
  var Sync = window.TrellisSync;
  var AuthUi = window.TrellisAuthUi;
  var Backend = window.TrellisBackend;

  var els = {};
  ['mode-banner', 'spaces', 'new-space', 'auth', 'sync-status',
   'sync-now', 'space-name', 'add-note', 'canvas', 'links', 'notes',
   'empty'].forEach(function (id) {
    els[id] = document.getElementById(id);
  });

  var store = null;
  var deviceId = null;
  var clock = null;
  var currentSpaceId = null;
  var currentSpace = null;
  var mode = 'local';
  var auth = null;        // Cognito adapter, live mode only
  var transport = null;   // AppSync transport, live mode only
  var syncClient = null;
  var signedInEmail = null;
  var syncTimer = null;
  var startingSync = null;

  function setStatus(text) {
    els['sync-status'].textContent = text;
  }

  function el(tag, text) {
    var node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  }

  /* ---------- rendering ---------- */

  function renderSpaces(summaries) {
    els.spaces.replaceChildren();
    summaries.forEach(function (summary) {
      var item = el('li');
      var button = el(
        'button',
        summary.name + ' (' + summary.noteCount + ')'
      );
      button.type = 'button';
      if (summary.id === currentSpaceId) {
        button.setAttribute('aria-current', 'true');
      }
      button.addEventListener('click', function () {
        selectSpace(summary.id);
      });
      item.appendChild(button);
      els.spaces.appendChild(item);
    });
  }

  function refreshSpaces() {
    return store.listSpaces().then(renderSpaces);
  }

  function noteCenter(note) {
    return { x: note.x + 105, y: note.y + 42 };
  }

  // A re-render replaces every note card, so a focused note
  // field (e.g. tabbing into the body while a title save is
  // still in flight) would lose its uncommitted draft and
  // focus when the save completes and renderSpace runs.
  // Capture the focused field before replacing the cards and
  // restore draft, focus and selection on its replacement.
  // A restored unsaved draft is committed on blur (see
  // restoreFocusedNoteField), since native change does not
  // fire for a programmatic value set before focus.
  // Only a genuinely dirty draft (value differs from what
  // renderNote rendered into the field) may overwrite the
  // re-rendered value: an unchanged focused field must let a
  // remote edit that landed in the re-render stand, instead of
  // restoring the stale value over it and queueing it as a new
  // edit on blur (board #822). Baselines live in a WeakMap so
  // note text is not duplicated into DOM attributes.
  var fieldBaselines = new WeakMap();

  function captureFocusedNoteField() {
    var active = document.activeElement;
    if (!active || !els.notes.contains(active)) return null;
    if (active.tagName !== 'INPUT' && active.tagName !== 'TEXTAREA') {
      return null;
    }
    if (!active.dataset || !active.dataset.noteId) return null;
    return {
      noteId: active.dataset.noteId,
      field: active.dataset.field,
      value: active.value,
      dirty: !fieldBaselines.has(active) ||
        active.value !== fieldBaselines.get(active),
      selectionStart: active.selectionStart,
      selectionEnd: active.selectionEnd,
    };
  }

  function restoreFocusedNoteField(draft) {
    if (!draft) return;
    var stack = Array.prototype.slice.call(els.notes.children);
    while (stack.length) {
      var node = stack.pop();
      if (node.dataset && node.dataset.noteId === draft.noteId &&
          node.dataset.field === draft.field) {
        var rendered = node.value;
        // Unchanged focused field: keep the rendered (possibly
        // remote-edited) value and restore only focus/selection
        // below; no blur commit is armed, so blur queues nothing.
        if (draft.dirty) node.value = draft.value;
        if (draft.dirty && draft.value !== rendered) {
          // The draft was restored programmatically, before
          // focus, so native change will not fire on blur if
          // the user types nothing further — the restored
          // draft would never persist. Track it and commit on
          // blur unless a native change (further typing, or
          // Enter) already committed this field. Capture the
          // space now: blur may race a space switch.
          var spaceId = currentSpaceId;
          var committed = false;
          node.addEventListener('change', function () {
            committed = true;
          });
          node.addEventListener('blur', function () {
            if (committed || node.value !== draft.value) return;
            committed = true;
            if (draft.field === 'title') {
              edit(
                'note.setTitle',
                { noteId: draft.noteId, title: draft.value },
                spaceId
              );
            } else {
              edit(
                'note.setBody',
                { noteId: draft.noteId, body: draft.value },
                spaceId
              );
            }
          });
        }
        node.focus();
        if (typeof node.setSelectionRange === 'function' &&
            typeof draft.selectionStart === 'number') {
          try {
            node.setSelectionRange(
              draft.selectionStart, draft.selectionEnd
            );
          } catch (err) { /* selection is best-effort */ }
        }
        return;
      }
      Array.prototype.forEach.call(node.children || [], function (child) {
        stack.push(child);
      });
    }
  }

  function renderSpace() {
    if (!currentSpace) return;
    var draft = captureFocusedNoteField();
    // Rename saves only on change (blur/Enter), so a focused
    // space-name input holds an unsaved draft: never overwrite
    // it on re-render (e.g. the 30s sync pull landing mid-type).
    if (document.activeElement !== els['space-name']) {
      els['space-name'].value = currentSpace.name;
    }
    var notes = Object.keys(currentSpace.notes).map(function (id) {
      return currentSpace.notes[id];
    });
    els.empty.hidden = notes.length > 0;

    els.links.replaceChildren();
    Object.keys(currentSpace.links).forEach(function (id) {
      var link = currentSpace.links[id];
      var from = currentSpace.notes[link.fromId];
      var to = currentSpace.notes[link.toId];
      if (!from || !to) return;
      var a = noteCenter(from);
      var b = noteCenter(to);
      var line = document.createElementNS(
        'http://www.w3.org/2000/svg', 'line'
      );
      line.setAttribute('x1', a.x);
      line.setAttribute('y1', a.y);
      line.setAttribute('x2', b.x);
      line.setAttribute('y2', b.y);
      if (link.kind === 'opposition') line.setAttribute('class', 'opposition');
      els.links.appendChild(line);
    });

    els.notes.replaceChildren();
    notes.forEach(function (note) {
      els.notes.appendChild(renderNote(note));
    });
    restoreFocusedNoteField(draft);
  }

  function renderNote(note) {
    var card = el('article');
    card.className = 'note';
    card.style.left = note.x + 'px';
    card.style.top = note.y + 'px';

    var drag = el('div', '✿ note');
    drag.className = 'drag';
    drag.title = 'Drag to move';
    card.appendChild(drag);
    enableDrag(card, drag, note);

    var title = el('input');
    title.dataset.noteId = note.id;
    title.dataset.field = 'title';
    title.value = note.title;
    fieldBaselines.set(title, note.title);
    title.placeholder = 'Title';
    title.setAttribute('aria-label', 'Note title');
    title.addEventListener('change', function () {
      edit('note.setTitle', { noteId: note.id, title: title.value });
    });
    card.appendChild(title);

    var body = el('textarea');
    body.dataset.noteId = note.id;
    body.dataset.field = 'body';
    body.value = note.body;
    fieldBaselines.set(body, note.body);
    body.placeholder = 'Write…';
    body.setAttribute('aria-label', 'Note body');
    body.addEventListener('change', function () {
      edit('note.setBody', { noteId: note.id, body: body.value });
    });
    card.appendChild(body);

    var row = el('div');
    row.className = 'row';
    var branch = el('button', 'Branch');
    branch.type = 'button';
    branch.addEventListener('click', function () {
      // Capture the originating space: edit() otherwise reads
      // currentSpaceId at call time, so switching spaces while
      // note.create is pending would send edge.add to the new
      // space, where its endpoints do not exist.
      var spaceId = currentSpaceId;
      var childId = Model.newId('note');
      edit('note.create', {
        noteId: childId, title: '', body: '',
        x: note.x + 250, y: note.y + 90,
      }, spaceId).then(function () {
        return edit('edge.add', {
          kind: 'branch', fromId: note.id, toId: childId,
        }, spaceId);
      });
    });
    var remove = el('button', 'Delete');
    remove.type = 'button';
    remove.addEventListener('click', function () {
      edit('note.delete', { noteId: note.id });
    });
    row.appendChild(branch);
    row.appendChild(remove);
    card.appendChild(row);
    return card;
  }

  function enableDrag(card, handle, note) {
    handle.addEventListener('pointerdown', function (event) {
      event.preventDefault();
      var startX = event.clientX - note.x;
      var startY = event.clientY - note.y;
      var moved = null;
      function onMove(moveEvent) {
        moved = {
          x: Math.max(0, Math.round(moveEvent.clientX - startX)),
          y: Math.max(0, Math.round(moveEvent.clientY - startY)),
        };
        card.style.left = moved.x + 'px';
        card.style.top = moved.y + 'px';
      }
      function onUp() {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        if (moved && (moved.x !== note.x || moved.y !== note.y)) {
          edit('note.move', { noteId: note.id, x: moved.x, y: moved.y });
        }
      }
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }

  /* ---------- edits ---------- */

  // Backend ops-core text limits (amplify/functions/shared/
  // ops-core.mjs): titles and space names cap at 1000 chars,
  // bodies at 100000, and appendOps validates the whole batch.
  // Queueing an oversized edit would poison the outbox: every
  // later batch (including the correction) is rejected too.
  // Enforce the same limits before an op is created, keep the
  // oversized text in its field so it can be shortened, and
  // say why nothing was saved.
  var MAX_TITLE_CHARS = 1000;
  var MAX_BODY_CHARS = 100000;

  function oversizedTextField(type, payload) {
    var fields = [];
    if (type === 'note.setTitle' || type === 'note.create') {
      fields.push(['Title', payload.title, MAX_TITLE_CHARS]);
    }
    if (type === 'note.setBody' || type === 'note.create') {
      fields.push(['Body', payload.body, MAX_BODY_CHARS]);
    }
    if (type === 'space.rename') {
      fields.push(['Space name', payload.name, MAX_TITLE_CHARS]);
    }
    for (var i = 0; i < fields.length; i += 1) {
      if (typeof fields[i][1] === 'string' &&
          fields[i][1].length > fields[i][2]) {
        return { label: fields[i][0], max: fields[i][2] };
      }
    }
    return null;
  }

  // Every edit is an op: optimistic local apply + outbox queue in
  // one storage transaction, then a sync push when signed in. A
  // locally rejected op never enters the log; say so instead of
  // silently dropping it.
  function edit(type, payload, spaceId) {
    var oversized = oversizedTextField(type, payload || {});
    if (oversized) {
      setStatus(
        oversized.label + ' is too long (max ' + oversized.max +
        ' characters); edit not saved. Shorten it and try again.'
      );
      return Promise.resolve({ applied: false, reason: 'text-too-long' });
    }
    var op = Oplog.createOp({
      spaceId: spaceId || currentSpaceId,
      deviceId: deviceId,
      clock: clock,
      type: type,
      payload: payload,
    });
    return store.localEdit(op).then(function (result) {
      if (!result.applied) {
        setStatus('Edit not applied (' + result.reason + ').');
        return result;
      }
      // op.spaceId was captured when the edit started; if the
      // user switched spaces while it was in flight, installing
      // its result would render the old space under the new
      // selection.
      if (op.spaceId === currentSpaceId) {
        currentSpace = result.space;
        renderSpace();
      }
      refreshSpaces();
      if (signedInEmail && syncClient) {
        syncOne(op.spaceId).catch(function () { /* status shows it */ });
      } else if (mode === 'live') {
        setStatus('Saved on this device; sign in to sync.');
      }
      return result;
    });
  }

  function selectSpace(spaceId) {
    return store.getSpace(spaceId).then(function (space) {
      if (!space) return;
      currentSpaceId = spaceId;
      currentSpace = space;
      renderSpace();
      return refreshSpaces();
    });
  }

  function createSpace(name) {
    var space = Model.createSpace({ name: name || 'Untitled space' });
    return store.putSpace(space).then(function () {
      var noteId = Model.newId('note');
      return edit(
        'note.create',
        { noteId: noteId, title: 'First note', body: '', x: 40, y: 40 },
        space.id
      ).then(function () {
        return edit('space.setRoot', { rootId: noteId }, space.id);
      });
    }).then(function () {
      return selectSpace(space.id);
    });
  }

  /* ---------- sync ---------- */

  function onSyncStatus(status) {
    if (!signedInEmail) return;
    if (status.state === 'syncing') {
      setStatus('Syncing…');
    } else if (status.state === 'offline') {
      setStatus(
        'Offline; ' + status.pending + ' edit(s) queued in the outbox.'
      );
    } else if (status.state === 'error') {
      setStatus(
        'Sync error: ' + (status.lastError || 'unknown') +
        ' (' + status.pending + ' queued; edits are safe on this device.)'
      );
    } else {
      setStatus(
        'Synced as ' + signedInEmail + '; ' + status.pending + ' queued.'
      );
    }
  }

  // ensureSpace runs before the sync client, so its rejection
  // never reaches the client's onStatus callback: surface it
  // here with the outbox pending count, in the same shape
  // onSyncStatus uses for sync errors, instead of letting
  // syncAllSpaces swallow it silently.
  function reportSyncError(spaceId, err) {
    if (!signedInEmail) return Promise.resolve();
    var message = (err && err.message) || 'unknown';
    return store.listOutbox(spaceId).then(
      function (ops) {
        if (!signedInEmail) return;
        setStatus(
          'Sync error: ' + message + ' (' + ops.length +
          ' queued; edits are safe on this device.)'
        );
      },
      function () {
        if (!signedInEmail) return;
        setStatus(
          'Sync error: ' + message +
          ' (edits are safe on this device.)'
        );
      }
    );
  }

  // A space still being planted from a public garden (board
  // #770) must not sync until its whole op chain has queued,
  // or another device discovers a partial copy. gardens.js
  // owns the marker; read its localStorage key directly too,
  // so exclusion holds even if that script failed to load.
  function isPlantingSpace(spaceId) {
    var Gardens = window.TrellisGardens;
    if (Gardens && typeof Gardens.isPlanting === 'function') {
      return Gardens.isPlanting(spaceId);
    }
    try {
      var ids = JSON.parse(
        window.localStorage.getItem('trellis.gardens.planting') || '[]');
      return Array.isArray(ids) && ids.indexOf(spaceId) !== -1;
    } catch (err) { return false; }
  }

  // Ensure the owner-checked Space row exists, then push/pull.
  // The sync client coalesces concurrent runs per space.
  function syncOne(spaceId) {
    if (isPlantingSpace(spaceId)) return Promise.resolve(null);
    return store.getSpace(spaceId).then(function (space) {
      if (!space) return null;
      return transport.ensureSpace(space).then(
        function () {
          return syncClient.syncSpace(spaceId);
        },
        function (err) {
          return reportSyncError(spaceId, err).then(function () {
            throw err;
          });
        }
      );
    }).then(function (summary) {
      if (spaceId === currentSpaceId) {
        return store.getSpace(spaceId).then(function (space) {
          // Re-check inside the callback: selection of another
          // space may have completed while this read was
          // pending, and installing this space would render it
          // under that selection (edits would then target the
          // selected space using these displayed notes).
          if (!space || spaceId !== currentSpaceId) return;
          currentSpace = space;
          // Do not clobber a note being typed in when a pull
          // lands; the next render picks the remote state up.
          var active = document.activeElement;
          var editing =
            active &&
            (active === els['space-name'] ||
              (els.notes.contains(active) &&
                (active.tagName === 'INPUT' ||
                  active.tagName === 'TEXTAREA')));
          if (!editing) renderSpace();
        });
      }
      return summary;
    }).then(refreshSpaces);
  }

  // Discover spaces this account owns on the server and
  // materialise any we do not have locally (second-device
  // convergence). Runs on every sync — sign-in, the 30s poll,
  // and Sync now — so a space created on another signed-in
  // device appears without a reload (board #673).
  function discoverRemoteSpaces() {
    if (!transport || !signedInEmail) return Promise.resolve();
    return transport.listRemoteSpaces().then(function (remoteSpaces) {
      return store.listSpaces().then(function (local) {
        var known = Object.create(null);
        local.forEach(function (s) { known[s.id] = true; });
        return remoteSpaces.reduce(function (chain, remote) {
          if (known[remote.id]) return chain;
          return chain.then(function () {
            return store.putSpace(Model.createSpace({
              id: remote.id,
              name: remote.name || 'Untitled space',
              rootId: remote.rootId || null,
              theme: remote.theme || null,
              autoTidy: !!remote.autoTidy,
            }));
          });
        }, Promise.resolve());
      });
    });
  }

  function syncAllSpaces() {
    // Discovery first, then push/pull every local space
    // (including any just materialised). A discovery failure
    // (e.g. offline) must not block syncing local spaces;
    // per-space status reports real sync errors.
    return discoverRemoteSpaces()
      .catch(function () { /* local sync still attempted */ })
      .then(function () { return store.listSpaces(); })
      .then(function (summaries) {
        return summaries
          .filter(function (summary) {
            return !isPlantingSpace(summary.id);
          })
          .reduce(function (chain, summary) {
            return chain.then(function () {
              return syncOne(summary.id).catch(function () {
                /* per-space status already reported (sync client
                   onStatus, or reportSyncError for ensureSpace) */
              });
            });
          }, Promise.resolve());
      });
  }

  // Sign-in path: discover + push/pull every space (via
  // syncAllSpaces). Local spaces created signed-out keep their
  // queued outbox ops and push now.
  function startSync(email) {
    signedInEmail = email;
    els['sync-now'].hidden = false;
    if (startingSync) return startingSync;
    setStatus('Signed in as ' + email + '; syncing…');
    startingSync = syncAllSpaces()
      .then(function () {
        if (!currentSpaceId) {
          return store.listSpaces().then(function (summaries) {
            if (summaries.length) return selectSpace(summaries[0].id);
          });
        }
        return selectSpace(currentSpaceId);
      })
      .catch(function (err) {
        setStatus(
          'Sync could not start: ' + err.message +
          ' Edits stay queued on this device.'
        );
      })
      .then(function () {
        startingSync = null;
        if (!syncTimer) {
          // Cursor pull is the correctness path (no subscription
          // in P1); poll while signed in.
          syncTimer = window.setInterval(function () {
            if (signedInEmail) syncAllSpaces();
          }, 30000);
        }
      });
    return startingSync;
  }

  function stopSync() {
    signedInEmail = null;
    els['sync-now'].hidden = true;
    if (syncTimer) {
      window.clearInterval(syncTimer);
      syncTimer = null;
    }
    setStatus('Signed out. Trellis keeps working locally; edits queue.');
  }

  /* ---------- boot ---------- */

  els['new-space'].addEventListener('click', function () {
    createSpace('Untitled space');
  });
  els['add-note'].addEventListener('click', function () {
    if (!currentSpace) return;
    var count = Object.keys(currentSpace.notes).length;
    edit('note.create', {
      noteId: Model.newId('note'),
      title: '',
      body: '',
      x: 40 + (count % 3) * 250,
      y: 40 + Math.floor(count / 3) * 190,
    });
  });
  els['space-name'].addEventListener('change', function () {
    var name = els['space-name'].value.trim();
    if (name && currentSpace && name !== currentSpace.name) {
      edit('space.rename', { name: name });
    }
  });
  els['sync-now'].addEventListener('click', function () {
    if (signedInEmail) syncAllSpaces();
  });

  Backend.loadConfig().then(function (loaded) {
    mode = loaded.mode;
    if (mode === 'live') {
      els['mode-banner'].textContent =
        'Live backend configured · sign in to sync';
      els['mode-banner'].className = 'live';
      auth = Backend.createCognitoAuth({ config: loaded.config });
      transport = Backend.createAppSyncTransport({
        config: loaded.config,
        auth: auth,
      });
    } else {
      els['mode-banner'].textContent =
        'Local only · no backend config deployed';
    }
    return Storage.openStore();
  }).then(function (opened) {
    store = opened;
    return store.deviceId();
  }).then(function (id) {
    deviceId = id;
    clock = Oplog.createClock(deviceId);
    if (mode === 'live') {
      syncClient = Sync.createSyncClient({
        store: store,
        transport: transport,
        onStatus: onSyncStatus,
      });
      AuthUi.mountAuthShell(els.auth, {
        auth: auth,
        onSignedIn: startSync,
        onSignedOut: stopSync,
      });
    } else {
      els.auth.appendChild(el(
        'p',
        'Sync is not configured on this deployment ' +
        '(amplify_outputs.json is not present), so this garden ' +
        'lives on this device only. Edits still queue in the ' +
        'offline outbox for when sync is deployed.'
      ));
      setStatus('Local-only mode.');
    }
    return store.listSpaces();
  }).then(function (summaries) {
    if (!summaries.length) return createSpace('My garden');
    return selectSpace(summaries[0].id);
  }).then(function () {
    if (mode === 'live' && auth) {
      // Restored session: start syncing without a form round trip.
      return auth.currentUser().then(function (user) {
        if (user && user.email) return startSync(user.email);
        setStatus('Signed out. Edits queue on this device until sign-in.');
      });
    }
  }).catch(function (err) {
    els['mode-banner'].textContent = 'Could not start';
    setStatus('Trellis could not start: ' + err.message);
  });
})();
