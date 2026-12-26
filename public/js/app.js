/*
 * Trellis app shell — UI lane (board #626).
 *
 * STUB: the lane 0/A model (board #625: IndexedDB store + op log) has not
 * merged yet, so this shell runs against the in-memory stub store below.
 * The stub implements exactly the surface the UI needs:
 *   listSpaces() / createSpace(name)
 *   listNotes(spaceId) / createNote(spaceId, fields) /
 *   updateNote(id, fields) / deleteNote(id)
 *   listBranches(spaceId) / createBranch(spaceId, fromId, toId)
 * When #625 lands, replace createStubStore() with an adapter over its
 * model API (same method names) and drop the stub banner in index.html.
 * Nothing here persists notes; only the theme preference uses
 * localStorage (tiny prefs only, per the #625 constraints).
 */
(function () {
  'use strict';
  var C = window.TrellisCanvas;

  /* ---------------- stub store (replace with #625 model) ---------------- */
  function createStubStore() {
    var seq = 0;
    function id(prefix) { return prefix + '-' + (++seq); }
    var spaces = [
      { id: id('space'), name: 'First planting' },
      { id: id('space'), name: 'Reading notes' },
    ];
    var notes = [
      { id: id('note'), spaceId: spaces[0].id, title: 'Start here', body: 'Plant a note, then branch it.', x: 48, y: 64 },
      { id: id('note'), spaceId: spaces[0].id, title: 'A branch', body: 'Ideas climb the lattice.', x: 380, y: 64 },
      { id: id('note'), spaceId: spaces[0].id, title: 'Another shoot', body: 'Connect me to a neighbour.', x: 380, y: 230 },
    ];
    var branches = [
      { id: id('branch'), spaceId: spaces[0].id, fromId: notes[0].id, toId: notes[1].id },
    ];
    return {
      isStub: true,
      listSpaces: function () { return spaces.slice(); },
      createSpace: function (name) {
        var space = { id: id('space'), name: name };
        spaces.push(space);
        return space;
      },
      listNotes: function (spaceId) {
        return notes.filter(function (n) { return n.spaceId === spaceId; });
      },
      createNote: function (spaceId, fields) {
        var note = {
          id: id('note'), spaceId: spaceId,
          title: fields.title || 'Untitled note',
          body: fields.body || '', x: fields.x, y: fields.y,
        };
        notes.push(note);
        return note;
      },
      updateNote: function (noteId, fields) {
        var note = notes.find(function (n) { return n.id === noteId; });
        if (note) Object.assign(note, fields);
        return note;
      },
      deleteNote: function (noteId) {
        var kept = C.removeNote(notes, branches, noteId);
        notes = kept.notes;
        branches = kept.branches;
      },
      listBranches: function (spaceId) {
        return branches.filter(function (b) { return b.spaceId === spaceId; });
      },
      createBranch: function (spaceId, fromId, toId) {
        if (!C.canBranch(branches, fromId, toId)) return null;
        var branch = { id: id('branch'), spaceId: spaceId, fromId: fromId, toId: toId };
        branches.push(branch);
        return branch;
      },
    };
  }

  var store = createStubStore();

  /* ---------------- state + elements ---------------- */
  var state = {
    spaceId: store.listSpaces()[0].id,
    selectedId: null,
    connectingFromId: null,
  };
  var el = {};
  ['space-list', 'space-title', 'canvas', 'notes', 'branches', 'empty', 'hint',
   'new-space', 'new-note', 'branch-note', 'connect-note', 'delete-note',
   'theme-toggle', 'stub-note'].forEach(function (name) {
    el[name] = document.getElementById(name);
  });
  if (!store.isStub) el['stub-note'].hidden = true;

  function notes() { return store.listNotes(state.spaceId); }
  function branches() { return store.listBranches(state.spaceId); }
  function selected() {
    return notes().find(function (n) { return n.id === state.selectedId; }) || null;
  }
  function surface() {
    return { w: el.canvas.clientWidth, h: el.canvas.clientHeight };
  }

  /* ---------------- rendering ---------------- */
  function renderSpaces() {
    el['space-list'].replaceChildren();
    store.listSpaces().forEach(function (space) {
      var li = document.createElement('li');
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('aria-current', space.id === state.spaceId ? 'true' : 'false');
      var name = document.createElement('span');
      name.textContent = space.name;
      var count = document.createElement('span');
      count.className = 'count';
      count.textContent = store.listNotes(space.id).length;
      btn.append(name, count);
      btn.addEventListener('click', function () {
        state.spaceId = space.id;
        state.selectedId = null;
        state.connectingFromId = null;
        render();
      });
      li.append(btn);
      el['space-list'].append(li);
    });
    var current = store.listSpaces().find(function (s) { return s.id === state.spaceId; });
    el['space-title'].textContent = current ? current.name : 'Space';
  }

  function renderBranches() {
    var byId = {};
    notes().forEach(function (n) { byId[n.id] = n; });
    el.branches.setAttribute('viewBox', '0 0 ' + surface().w + ' ' + surface().h);
    el.branches.replaceChildren();
    branches().forEach(function (branch) {
      var from = byId[branch.fromId];
      var to = byId[branch.toId];
      if (!from || !to) return;
      var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', C.branchPath(from, to));
      var bloom = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      var a = C.branchAnchors(from, to);
      bloom.setAttribute('cx', a.x2);
      bloom.setAttribute('cy', a.y2);
      bloom.setAttribute('r', 4);
      el.branches.append(path, bloom);
    });
  }

  function renderNotes() {
    el.notes.replaceChildren();
    notes().forEach(function (note) {
      var card = document.createElement('article');
      card.className = 'note' + (note.id === state.selectedId ? ' selected' : '');
      card.style.left = note.x + 'px';
      card.style.top = note.y + 'px';
      card.tabIndex = 0;
      card.dataset.noteId = note.id;
      card.setAttribute('aria-label', 'Note: ' + note.title);

      var title = document.createElement('input');
      title.value = note.title;
      title.setAttribute('aria-label', 'Note title');
      title.addEventListener('input', function () {
        store.updateNote(note.id, { title: title.value });
      });
      var body = document.createElement('textarea');
      body.value = note.body;
      body.placeholder = 'Write something worth climbing toward…';
      body.setAttribute('aria-label', 'Note body');
      body.addEventListener('input', function () {
        store.updateNote(note.id, { body: body.value });
      });
      card.append(title, body);
      card.addEventListener('pointerdown', function (event) {
        onNotePointerDown(event, note, card);
      });
      card.addEventListener('focus', function () { select(note.id); });
      el.notes.append(card);
    });
    el.empty.hidden = notes().length > 0;
  }

  function renderTools() {
    var has = !!selected();
    el['branch-note'].disabled = !has;
    el['delete-note'].disabled = !has;
    el['connect-note'].disabled = !has;
    el['connect-note'].setAttribute('aria-pressed', state.connectingFromId ? 'true' : 'false');
    el.hint.textContent = state.connectingFromId
      ? 'Connect mode: click another note to grow a branch to it. Esc cancels.'
      : 'Double-click the lattice to plant a note. Drag notes to move them; select one to branch, connect, or delete it. Keys: N new, B branch, Delete removes.';
  }

  function render() {
    renderSpaces();
    renderNotes();
    renderBranches();
    renderTools();
  }

  /* ---------------- actions ---------------- */
  function select(noteId) {
    if (state.connectingFromId && noteId && noteId !== state.connectingFromId) {
      store.createBranch(state.spaceId, state.connectingFromId, noteId);
      state.connectingFromId = null;
      state.selectedId = noteId;
      render();
      return;
    }
    // Lightweight select: no re-render, so an in-progress drag or a
    // focused editor on the card is not detached from the DOM.
    state.selectedId = noteId;
    el.notes.querySelectorAll('.note').forEach(function (card) {
      card.classList.toggle('selected', card.dataset.noteId === noteId);
    });
    renderTools();
  }

  function addNote(x, y, focusTitle) {
    var s = surface();
    var pos = C.clampPosition(x, y, s.w, s.h);
    var note = store.createNote(state.spaceId, { x: pos.x, y: pos.y });
    state.selectedId = note.id;
    render();
    if (focusTitle) {
      var input = el.notes.querySelector('[data-note-id="' + note.id + '"] input');
      if (input) { input.focus(); input.select(); }
    }
    return note;
  }

  function branchSelected() {
    var parent = selected();
    if (!parent) return;
    var s = surface();
    var pos = C.childPosition(parent, notes(), s.w, s.h);
    var child = addNote(pos.x, pos.y, true);
    store.createBranch(state.spaceId, parent.id, child.id);
    render();
    var input = el.notes.querySelector('[data-note-id="' + child.id + '"] input');
    if (input) { input.focus(); input.select(); }
  }

  function deleteSelected() {
    if (!state.selectedId) return;
    store.deleteNote(state.selectedId);
    state.selectedId = null;
    state.connectingFromId = null;
    render();
  }

  /* ---------------- pointer: drag to move ---------------- */
  function onNotePointerDown(event, note, card) {
    if (state.connectingFromId && note.id !== state.connectingFromId) {
      select(note.id);
      return;
    }
    select(note.id);
    if (event.target.closest('input, textarea')) return; // editing, not dragging
    var startX = event.clientX - note.x;
    var startY = event.clientY - note.y;
    card.classList.add('dragging');
    card.setPointerCapture(event.pointerId);
    function move(ev) {
      var s = surface();
      var pos = C.clampPosition(ev.clientX - startX, ev.clientY - startY, s.w, s.h);
      store.updateNote(note.id, pos);
      card.style.left = pos.x + 'px';
      card.style.top = pos.y + 'px';
      renderBranches();
    }
    function up() {
      card.classList.remove('dragging');
      card.removeEventListener('pointermove', move);
      card.removeEventListener('pointerup', up);
      card.removeEventListener('pointercancel', up);
    }
    card.addEventListener('pointermove', move);
    card.addEventListener('pointerup', up);
    card.addEventListener('pointercancel', up);
  }

  el.canvas.addEventListener('dblclick', function (event) {
    if (event.target.closest('.note')) return;
    var rect = el.canvas.getBoundingClientRect();
    addNote(event.clientX - rect.left - 20, event.clientY - rect.top - 16, true);
  });
  el.canvas.addEventListener('pointerdown', function (event) {
    if (!event.target.closest('.note')) select(null);
  });

  /* ---------------- toolbar + keyboard ---------------- */
  el['new-note'].addEventListener('click', function () {
    var n = notes().length;
    addNote(48 + (n % 5) * 36, 48 + (n % 5) * 36, true);
  });
  el['branch-note'].addEventListener('click', branchSelected);
  el['delete-note'].addEventListener('click', deleteSelected);
  el['connect-note'].addEventListener('click', function () {
    state.connectingFromId = state.connectingFromId ? null : state.selectedId;
    renderTools();
  });
  el['new-space'].addEventListener('click', function () {
    var name = window.prompt('Name the new space', 'New space');
    if (!name || !name.trim()) return;
    var space = store.createSpace(name.trim());
    state.spaceId = space.id;
    state.selectedId = null;
    render();
  });

  document.addEventListener('keydown', function (event) {
    var editing = /INPUT|TEXTAREA/.test(document.activeElement.tagName);
    if (event.key === 'Escape') {
      state.connectingFromId = null;
      if (editing) document.activeElement.blur();
      renderTools();
      return;
    }
    if (editing || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'n' || event.key === 'N') el['new-note'].click();
    else if (event.key === 'b' || event.key === 'B') branchSelected();
    else if (event.key === 'Delete' || event.key === 'Backspace') deleteSelected();
  });

  /* ---------------- theme (tiny pref only) ---------------- */
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    el['theme-toggle'].textContent = theme === 'dark' ? 'Light' : 'Dark';
    el['theme-toggle'].setAttribute('aria-pressed', theme === 'dark' ? 'true' : 'false');
    try { localStorage.setItem('trellis-theme', theme); } catch (e) { /* private mode */ }
  }
  var saved = null;
  try { saved = localStorage.getItem('trellis-theme'); } catch (e) { /* ignore */ }
  applyTheme(saved || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  el['theme-toggle'].addEventListener('click', function () {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });

  window.addEventListener('resize', renderBranches);
  render();
})();
