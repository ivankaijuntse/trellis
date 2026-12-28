/*
 * Trellis public gardens frontend (board #721, lane I).
 *
 * Signed-out browse/search, read-only garden page, publish /
 * unpublish flow, plant-a-copy, report button and an admin
 * hide/restore page, per the #617 Phase 2 design: publishing is
 * a copy into public tables, never a view into private data, and
 * public pages show a display name only — never an owner email
 * or owner id (normalizeGarden whitelists fields and drops the
 * rest, so even a leaky backend response cannot render them).
 *
 * Transport: the gardens backend (board #720) is a parallel lane.
 * This file talks to a small adapter interface —
 *   list() search(query) get(slug) publish(form, snapshot)
 *   unpublish(slug) report(slug, reporterKey)
 *   adminList() adminHide(slug) adminRestore(slug)
 * taken from window.TrellisGardensTransport when the backend lane
 * provides one. Until then it uses a clearly labelled in-memory
 * stub with demo gardens: nothing leaves the device and the UI
 * says so. Plant-a-copy prefers window.TrellisGardenImport
 * (board #722) when present and otherwise falls back to a local
 * copy into IndexedDB storage.
 *
 * Rendering safety: garden content is untrusted. Everything is
 * rendered with textContent (no innerHTML anywhere in this
 * file), links in garden text are inert plain text (never
 * autolinked, https or not), and field lengths are capped on
 * normalize.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TrellisGardens = api;
  if (root && root.document) {
    var mountPoint = root.document.getElementById('gardens');
    if (mountPoint) api.mount(mountPoint, {});
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var MAX_TITLE = 120;
  var MAX_BLURB = 500;
  var MAX_DISPLAY_NAME = 60;
  var MAX_TAGS = 8;
  var MAX_TAG = 32;
  var MAX_NOTES = 500;
  var MAX_NOTE_TITLE = 1000;
  var MAX_NOTE_BODY = 100000;
  var REPORT_AUTO_HIDE = 3;
  // Provisional only: the licence wording is flagged for the
  // owner in the publish form and PR; do not treat this as a
  // settled legal choice.
  var PROVISIONAL_LICENCE = 'CC BY 4.0 (provisional — owner to confirm)';

  function text(value, max) {
    if (typeof value !== 'string') return '';
    return value.slice(0, max);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isValidSlug(slug) {
    return typeof slug === 'string' &&
      /^[a-z0-9][a-z0-9-]{2,63}$/.test(slug) &&
      slug.indexOf('--') === -1 && slug.slice(-1) !== '-';
  }

  function parseTags(raw) {
    var list = Array.isArray(raw) ? raw : String(raw || '').split(',');
    var seen = Object.create(null);
    var tags = [];
    list.forEach(function (item) {
      var tag = text(String(item || '').trim().toLowerCase(), MAX_TAG);
      if (tag && !seen[tag] && tags.length < MAX_TAGS) {
        seen[tag] = true;
        tags.push(tag);
      }
    });
    return tags;
  }

  // Whitelist-only projection of a public garden. ownerEmail,
  // ownerId and any other private field are dropped here, before
  // anything can render them.
  function normalizeGarden(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (!isValidSlug(raw.slug)) return null;
    var notes = (Array.isArray(raw.notes) ? raw.notes : [])
      .slice(0, MAX_NOTES)
      .filter(function (n) { return n && typeof n.id === 'string'; })
      .map(function (n) {
        return {
          id: n.id,
          title: text(n.title, MAX_NOTE_TITLE),
          body: text(n.body, MAX_NOTE_BODY),
          color: typeof n.color === 'string' ? n.color : null,
        };
      });
    var noteIds = Object.create(null);
    notes.forEach(function (n) { noteIds[n.id] = true; });
    var edges = (Array.isArray(raw.edges) ? raw.edges : [])
      .filter(function (e) {
        return e && noteIds[e.fromId] && noteIds[e.toId] &&
          (e.kind === 'branch' || e.kind === 'opposition');
      })
      .map(function (e) {
        return {
          kind: e.kind, fromId: e.fromId, toId: e.toId,
          tieNote: text(e.tieNote, MAX_NOTE_TITLE),
        };
      });
    return {
      slug: raw.slug,
      title: text(raw.title, MAX_TITLE) || raw.slug,
      blurb: text(raw.blurb, MAX_BLURB),
      tags: parseTags(raw.tags),
      displayName: text(raw.displayName, MAX_DISPLAY_NAME) || 'Anonymous gardener',
      licence: text(raw.licence, MAX_TITLE),
      status: raw.status === 'hidden' ? 'hidden' : 'published',
      notes: notes,
      edges: edges,
      publishedAt: typeof raw.publishedAt === 'number' ? raw.publishedAt : null,
      reportCount: typeof raw.reportCount === 'number' ? raw.reportCount : 0,
    };
  }

  function validatePublishForm(input) {
    var errors = [];
    var form = {
      slug: String((input && input.slug) || '').trim().toLowerCase(),
      title: text(String((input && input.title) || '').trim(), MAX_TITLE),
      blurb: text(String((input && input.blurb) || '').trim(), MAX_BLURB),
      tags: parseTags(input && input.tags),
      displayName: text(
        String((input && input.displayName) || '').trim(), MAX_DISPLAY_NAME
      ),
      licence: PROVISIONAL_LICENCE,
      licenceAccepted: !!(input && input.licenceAccepted),
    };
    if (!isValidSlug(form.slug)) {
      errors.push('Slug must be 3-64 chars: lowercase letters, digits, single hyphens.');
    }
    if (!form.title) errors.push('Title is required.');
    if (!form.displayName) {
      errors.push('Display name is required (shown publicly instead of your email).');
    }
    if (!form.licenceAccepted) {
      errors.push('Please accept the licence/attribution terms to publish.');
    }
    return { form: form, errors: errors };
  }

  function tokenize(query) {
    return String(query || '').toLowerCase().split(/[^a-z0-9]+/)
      .filter(function (t) { return t.length > 1; });
  }

  // Client-side ranking for the stub / small result sets; the
  // live backend search (board #720) ranks server-side and this
  // only orders what it returns. Hidden gardens never appear.
  function searchGardens(gardens, query) {
    var terms = tokenize(query);
    var visible = (gardens || []).map(normalizeGarden).filter(function (g) {
      return g && g.status === 'published';
    });
    if (!terms.length) {
      return visible.sort(function (a, b) {
        return a.title.localeCompare(b.title);
      });
    }
    var scored = [];
    visible.forEach(function (g) {
      var score = 0;
      var hayTitle = g.title.toLowerCase();
      var hayBlurb = g.blurb.toLowerCase();
      var hayName = g.displayName.toLowerCase();
      var hayNotes = g.notes.map(function (n) {
        return (n.title + ' ' + n.body).toLowerCase();
      }).join('\n');
      terms.forEach(function (term) {
        if (hayTitle.indexOf(term) !== -1) score += 8;
        if (g.tags.indexOf(term) !== -1) score += 6;
        if (hayBlurb.indexOf(term) !== -1) score += 3;
        if (hayName.indexOf(term) !== -1) score += 2;
        if (hayNotes.indexOf(term) !== -1) score += 1;
      });
      if (score > 0) scored.push({ garden: g, score: score });
    });
    return scored.sort(function (a, b) {
      return b.score - a.score ||
        a.garden.title.localeCompare(b.garden.title);
    }).map(function (s) { return s.garden; });
  }

  // Garden text is never autolinked: URLs stay inert text so a
  // published garden cannot send readers anywhere, https or not.
  function inertTextSegments(value) {
    return [{ text: String(value == null ? '' : value), href: null }];
  }

  function snapshotFromSpace(space, form) {
    var notes = Object.keys((space && space.notes) || {}).map(function (id) {
      var n = space.notes[id];
      return { id: n.id, title: n.title, body: n.body, color: n.color || null };
    });
    var edges = Object.keys((space && space.links) || {}).map(function (id) {
      var l = space.links[id];
      return { kind: l.kind, fromId: l.fromId, toId: l.toId, tieNote: l.tieNote || '' };
    });
    return normalizeGarden({
      slug: form.slug, title: form.title, blurb: form.blurb,
      tags: form.tags, displayName: form.displayName,
      licence: form.licence, status: 'published',
      notes: notes, edges: edges, publishedAt: Date.now(),
    });
  }

  function attributionLine(garden) {
    return 'Planted from the public garden "' + garden.title +
      '" (' + garden.slug + ') by ' + garden.displayName +
      (garden.licence ? ' · ' + garden.licence : '');
  }

  /* ---------- stub transport (labelled demo state) ---------- */

  function demoGardens() {
    return [
      {
        slug: 'tidepool-notes', title: 'Tidepool Notes',
        blurb: 'Small observations from rock pools, branching by habitat.',
        tags: ['nature', 'field-notes'], displayName: 'Wren',
        licence: PROVISIONAL_LICENCE, status: 'published',
        notes: [
          { id: 'n1', title: 'Low tide', body: 'Pools keep their own weather. See https://example.com/tides for tables (shown as plain text).', color: 'dew' },
          { id: 'n2', title: 'Anemones', body: 'Close up when touched; open again in minutes.', color: 'petal' },
          { id: 'n3', title: 'Crabs', body: 'Hermit crabs trade shells in size order.', color: 'clay' },
        ],
        edges: [
          { kind: 'branch', fromId: 'n1', toId: 'n2', tieNote: '' },
          { kind: 'branch', fromId: 'n1', toId: 'n3', tieNote: '' },
        ],
        publishedAt: 1767225600000, reportCount: 0,
      },
      {
        slug: 'sourdough-log', title: 'Sourdough Log',
        blurb: 'A starter diary: feeds, folds, and what the crumb said.',
        tags: ['baking', 'log'], displayName: 'Moss',
        licence: PROVISIONAL_LICENCE, status: 'published',
        notes: [
          { id: 'n1', title: 'Starter, day 1', body: 'Flour, water, patience.', color: 'butter' },
          { id: 'n2', title: 'First loaf', body: 'Dense but honest. More folds next time.', color: 'leaf' },
        ],
        edges: [{ kind: 'branch', fromId: 'n1', toId: 'n2', tieNote: '' }],
        publishedAt: 1767225600000, reportCount: 2,
      },
      {
        slug: 'chess-endings', title: 'Chess Endings, Slowly',
        blurb: 'King and pawn endings worked out one branch at a time.',
        tags: ['chess', 'study'], displayName: 'Wren',
        licence: PROVISIONAL_LICENCE, status: 'published',
        notes: [
          { id: 'n1', title: 'Opposition', body: 'Whoever must move, loses ground.', color: 'lilac' },
        ],
        edges: [],
        publishedAt: 1767225600000, reportCount: 0,
      },
    ];
  }

  // In-memory stand-in for the #720 backend, with the same
  // visible rules: slug first-come, report auto-hide at 3
  // distinct reporters, admin hide/restore, unpublish removes
  // the public copy only. Seeded report keys make the demo
  // auto-hide reachable with one report on sourdough-log.
  function createStubTransport(seed) {
    var gardens = Object.create(null);
    var reporters = Object.create(null);
    (seed || demoGardens()).forEach(function (raw) {
      var g = normalizeGarden(raw);
      if (!g) return;
      gardens[g.slug] = g;
      reporters[g.slug] = Object.create(null);
      for (var i = 0; i < g.reportCount; i += 1) {
        reporters[g.slug]['seed-reporter-' + i] = true;
      }
    });
    function copy(g) { return g ? normalizeGarden(JSON.parse(JSON.stringify(g))) : null; }
    function visible() {
      return Object.keys(gardens).map(function (s) { return copy(gardens[s]); })
        .filter(function (g) { return g.status === 'published'; });
    }
    return {
      stub: true,
      list: function () { return Promise.resolve(visible()); },
      search: function (query) {
        return Promise.resolve(searchGardens(visible(), query));
      },
      get: function (slug) {
        var g = gardens[slug];
        return Promise.resolve(g && g.status === 'published' ? copy(g) : null);
      },
      publish: function (form, snapshot) {
        var checked = validatePublishForm(form);
        if (checked.errors.length) {
          return Promise.reject(new Error(checked.errors.join(' ')));
        }
        if (gardens[form.slug]) {
          return Promise.reject(new Error('That slug is already taken.'));
        }
        var g = normalizeGarden(Object.assign({}, snapshot, checked.form, {
          status: 'published', publishedAt: Date.now(), reportCount: 0,
        }));
        if (!g) return Promise.reject(new Error('Invalid garden snapshot.'));
        gardens[g.slug] = g;
        reporters[g.slug] = Object.create(null);
        return Promise.resolve(copy(g));
      },
      unpublish: function (slug) {
        if (!gardens[slug]) return Promise.reject(new Error('No such garden.'));
        delete gardens[slug];
        delete reporters[slug];
        return Promise.resolve({ slug: slug, unpublished: true });
      },
      report: function (slug, reporterKey) {
        var g = gardens[slug];
        if (!g) return Promise.reject(new Error('No such garden.'));
        var key = String(reporterKey || 'anonymous');
        if (!reporters[slug][key]) {
          reporters[slug][key] = true;
          g.reportCount = Object.keys(reporters[slug]).length;
        }
        if (g.reportCount >= REPORT_AUTO_HIDE) g.status = 'hidden';
        return Promise.resolve({
          slug: slug, reportCount: g.reportCount, status: g.status,
        });
      },
      adminList: function () {
        return Promise.resolve(Object.keys(gardens).map(function (s) {
          return copy(gardens[s]);
        }));
      },
      adminHide: function (slug) {
        if (!gardens[slug]) return Promise.reject(new Error('No such garden.'));
        gardens[slug].status = 'hidden';
        return Promise.resolve(copy(gardens[slug]));
      },
      adminRestore: function (slug) {
        if (!gardens[slug]) return Promise.reject(new Error('No such garden.'));
        gardens[slug].status = 'published';
        gardens[slug].reportCount = 0;
        reporters[slug] = Object.create(null);
        return Promise.resolve(copy(gardens[slug]));
      },
    };
  }

  /* ---------- DOM UI ---------- */

  function mount(rootEl, options) {
    options = options || {};
    var doc = rootEl.ownerDocument;
    var transport = options.transport ||
      (typeof window !== 'undefined' && window.TrellisGardensTransport) ||
      createStubTransport();
    var reporterKey = options.reporterKey || null;
    if (!reporterKey && typeof window !== 'undefined') {
      try {
        reporterKey = window.localStorage.getItem('trellis.gardens.reporter');
        if (!reporterKey) {
          reporterKey = 'reporter-' + Math.random().toString(36).slice(2);
          window.localStorage.setItem('trellis.gardens.reporter', reporterKey);
        }
      } catch (err) { reporterKey = 'anonymous'; }
    }

    function el(tag, className, textContent) {
      var node = doc.createElement(tag);
      if (className) node.className = className;
      if (textContent != null) node.textContent = textContent;
      return node;
    }
    function button(label, onClick) {
      var b = el('button', 'gardens-btn', label);
      b.type = 'button';
      b.addEventListener('click', onClick);
      return b;
    }
    function field(labelText, input) {
      var label = el('label', 'gardens-field');
      label.appendChild(el('span', null, labelText));
      label.appendChild(input);
      return label;
    }
    function input(placeholder) {
      var node = el('input', 'gardens-input');
      node.placeholder = placeholder || '';
      return node;
    }

    rootEl.replaceChildren();
    rootEl.appendChild(el('h2', 'gardens-title', '✳ Public gardens'));
    var status = el('p', 'gardens-status');
    status.setAttribute('aria-live', 'polite');
    if (transport.stub) {
      status.textContent =
        'Demo data: the gardens backend is not wired up on this ' +
        'deployment yet, so browsing, publishing, reporting and ' +
        'admin actions below run against a local stub and nothing ' +
        'leaves this device.';
    }
    rootEl.appendChild(status);
    var view = el('div', 'gardens-view');
    rootEl.appendChild(view);

    function setStatus(message) { status.textContent = message; }
    function fail(err) { setStatus('Error: ' + ((err && err.message) || err)); }

    function gardenCard(g) {
      var card = el('article', 'gardens-card');
      card.appendChild(el('h3', null, g.title));
      card.appendChild(el('p', 'gardens-byline',
        'by ' + g.displayName + ' · ' + g.slug));
      if (g.blurb) card.appendChild(el('p', null, g.blurb));
      if (g.tags.length) {
        card.appendChild(el('p', 'gardens-tags', g.tags.join(' · ')));
      }
      card.appendChild(button('Open garden', function () { showGarden(g.slug); }));
      return card;
    }

    function showBrowse(query) {
      view.replaceChildren();
      var searchRow = el('div', 'gardens-search');
      var searchInput = input('Search gardens, tags, notes…');
      searchInput.value = query || '';
      searchInput.setAttribute('aria-label', 'Search public gardens');
      function runSearch() { showBrowse(searchInput.value.trim()); }
      searchInput.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') runSearch();
      });
      searchRow.appendChild(searchInput);
      searchRow.appendChild(button('Search', runSearch));
      searchRow.appendChild(button('Publish a garden', showPublish));
      searchRow.appendChild(button('Admin', showAdmin));
      view.appendChild(searchRow);
      var results = el('div', 'gardens-results');
      view.appendChild(results);
      var load = query ? transport.search(query) : transport.list();
      load.then(function (gardens) {
        var visible = searchGardens(gardens, query);
        if (!visible.length) {
          results.appendChild(el('p', null,
            query ? 'No gardens match that search.' : 'No public gardens yet.'));
          return;
        }
        visible.forEach(function (g) { results.appendChild(gardenCard(g)); });
      }).catch(fail);
    }

    function showGarden(slug) {
      transport.get(slug).then(function (raw) {
        var g = normalizeGarden(raw);
        view.replaceChildren();
        view.appendChild(button('← All gardens', function () { showBrowse(''); }));
        if (!g) {
          view.appendChild(el('p', null,
            'That garden is not available (unpublished or hidden).'));
          return;
        }
        view.appendChild(el('h3', 'gardens-garden-title', g.title));
        view.appendChild(el('p', 'gardens-byline',
          'by ' + g.displayName + ' · ' + g.slug +
          (g.licence ? ' · ' + g.licence : '')));
        if (g.blurb) view.appendChild(el('p', null, g.blurb));
        if (g.tags.length) {
          view.appendChild(el('p', 'gardens-tags', g.tags.join(' · ')));
        }
        var byId = Object.create(null);
        g.notes.forEach(function (n) { byId[n.id] = n; });
        g.notes.forEach(function (n) {
          var card = el('article', 'gardens-note');
          card.appendChild(el('h4', null, n.title || 'Untitled note'));
          // Text only: inert segments, never anchors or markup.
          inertTextSegments(n.body).forEach(function (seg) {
            card.appendChild(el('p', null, seg.text));
          });
          view.appendChild(card);
        });
        if (g.edges.length) {
          var links = el('ul', 'gardens-links');
          g.edges.forEach(function (e) {
            var from = byId[e.fromId];
            var to = byId[e.toId];
            if (!from || !to) return;
            links.appendChild(el('li', null,
              (from.title || 'Untitled') +
              (e.kind === 'branch' ? ' → ' : ' ⇄ ') +
              (to.title || 'Untitled') +
              (e.tieNote ? ' — ' + e.tieNote : '')));
          });
          view.appendChild(el('h4', null, 'Links'));
          view.appendChild(links);
        }
        var actions = el('div', 'gardens-actions');
        actions.appendChild(button('Plant a copy', function () {
          plantCopy(g);
        }));
        actions.appendChild(button('Report', function () {
          transport.report(g.slug, reporterKey).then(function (result) {
            if (result.status === 'hidden') {
              setStatus('Thanks — that garden has been hidden pending review.');
              showBrowse('');
            } else {
              setStatus('Report recorded. Gardens auto-hide at ' +
                REPORT_AUTO_HIDE + ' distinct reports.');
            }
          }).catch(fail);
        }));
        actions.appendChild(button('Unpublish (owner)', function () {
          transport.unpublish(g.slug).then(function () {
            setStatus('Unpublished. The public copy is removed; ' +
              'your private space is untouched.');
            showBrowse('');
          }).catch(fail);
        }));
        view.appendChild(actions);
      }).catch(fail);
    }

    function plantCopy(g) {
      var importer = typeof window !== 'undefined' &&
        window.TrellisGardenImport;
      if (importer && typeof importer.importGarden === 'function') {
        Promise.resolve(importer.importGarden(g)).then(function () {
          setStatus('Planted a copy of "' + g.title + '" in your spaces. ' +
            attributionLine(g));
        }).catch(fail);
        return;
      }
      // Fallback until the #722 import lane merges: copy into a
      // fresh local space with remapped ids and an attribution
      // note, through the same storage the app shell uses.
      var Model = typeof window !== 'undefined' && window.TrellisModel;
      var Storage = typeof window !== 'undefined' && window.TrellisStorage;
      if (!Model || !Storage) {
        setStatus('Plant-a-copy needs the local app storage, ' +
          'which is not available here.');
        return;
      }
      Storage.openStore().then(function (store) {
        var space = Model.createSpace({ name: g.title + ' (planted copy)' });
        var idMap = Object.create(null);
        g.notes.forEach(function (n, i) {
          var id = Model.newId('note');
          idMap[n.id] = id;
          space.notes[id] = {
            id: id, title: n.title, body: n.body,
            x: 40 + (i % 3) * 250, y: 40 + Math.floor(i / 3) * 190,
            color: n.color, pinned: false, collapsed: false,
            createdAt: Date.now(), updatedAt: Date.now(),
          };
        });
        var attributionId = Model.newId('note');
        space.notes[attributionId] = {
          id: attributionId, title: 'Attribution',
          body: attributionLine(g), x: 40, y: 40,
          color: null, pinned: true, collapsed: false,
          createdAt: Date.now(), updatedAt: Date.now(),
        };
        g.edges.forEach(function (e) {
          if (!idMap[e.fromId] || !idMap[e.toId]) return;
          var linkId = e.kind + ':' + idMap[e.fromId] + ':' + idMap[e.toId];
          space.links[linkId] = {
            id: linkId, kind: e.kind,
            fromId: idMap[e.fromId], toId: idMap[e.toId],
            tieNote: e.tieNote,
          };
        });
        space.rootId = attributionId;
        return store.putSpace(Model.normalizeSpace(space));
      }).then(function () {
        setStatus('Planted a copy of "' + g.title +
          '" — reload to see it in your spaces. ' + attributionLine(g));
      }).catch(fail);
    }

    function showPublish() {
      view.replaceChildren();
      view.appendChild(button('← All gardens', function () { showBrowse(''); }));
      view.appendChild(el('h3', null, 'Publish a garden'));
      view.appendChild(el('p', null,
        'Publishing copies a snapshot of one of your spaces into ' +
        'the public gardens. Your private space stays private; ' +
        'only the fields below and the snapshot notes are public, ' +
        'under your display name — never your email. You must be ' +
        'signed in with a verified email on the live backend.'));
      var form = el('div', 'gardens-form');
      var slug = input('my-garden');
      var title = input('Garden title');
      var blurb = input('One-line description');
      var tags = input('tags, comma, separated');
      var displayName = input('Name shown publicly');
      var spaceSelect = el('select', 'gardens-input');
      spaceSelect.setAttribute('aria-label', 'Space to publish');
      var licenceBox = el('input');
      licenceBox.type = 'checkbox';
      var licenceLabel = el('label', 'gardens-field');
      licenceLabel.appendChild(licenceBox);
      licenceLabel.appendChild(el('span', null,
        'I agree to publish this snapshot under ' + PROVISIONAL_LICENCE +
        ', with attribution to my display name. (Wording provisional ' +
        'pending owner confirmation.)'));
      form.appendChild(field('Slug (public URL name, first-come)', slug));
      form.appendChild(field('Title', title));
      form.appendChild(field('Blurb', blurb));
      form.appendChild(field('Tags', tags));
      form.appendChild(field('Display name', displayName));
      form.appendChild(field('Space to copy', spaceSelect));
      form.appendChild(licenceLabel);
      var errors = el('p', 'gardens-errors');
      errors.setAttribute('aria-live', 'polite');
      form.appendChild(errors);
      form.appendChild(button('Publish', function () {
        var checked = validatePublishForm({
          slug: slug.value, title: title.value, blurb: blurb.value,
          tags: tags.value, displayName: displayName.value,
          licenceAccepted: licenceBox.checked,
        });
        if (checked.errors.length) {
          errors.textContent = checked.errors.join(' ');
          return;
        }
        loadSelectedSpace(spaceSelect.value).then(function (space) {
          var snapshot = snapshotFromSpace(space, checked.form);
          return transport.publish(checked.form, snapshot);
        }).then(function (g) {
          setStatus('Published "' + g.title + '" as ' + g.slug + '.');
          showGarden(g.slug);
        }).catch(function (err) { errors.textContent = err.message; });
      }));
      view.appendChild(form);
      loadSpaceOptions(spaceSelect);
    }

    var cachedStore = null;
    function openStore() {
      var Storage = typeof window !== 'undefined' && window.TrellisStorage;
      if (!Storage) return Promise.reject(new Error('Local storage unavailable.'));
      if (!cachedStore) cachedStore = Storage.openStore();
      return cachedStore;
    }
    function loadSpaceOptions(select) {
      openStore().then(function (store) { return store.listSpaces(); })
        .then(function (spaces) {
          spaces.forEach(function (s) {
            var option = el('option', null, s.name);
            option.value = s.id;
            select.appendChild(option);
          });
          if (!spaces.length) {
            var option = el('option', null, 'No local spaces yet');
            option.value = '';
            select.appendChild(option);
          }
        }).catch(function () {
          var option = el('option', null, 'Local spaces unavailable');
          option.value = '';
          select.appendChild(option);
        });
    }
    function loadSelectedSpace(spaceId) {
      if (!spaceId) {
        return Promise.reject(new Error('Choose a space to publish.'));
      }
      return openStore().then(function (store) {
        return store.getSpace(spaceId);
      }).then(function (space) {
        if (!space) throw new Error('That space could not be loaded.');
        return space;
      });
    }

    function showAdmin() {
      view.replaceChildren();
      view.appendChild(button('← All gardens', function () { showBrowse(''); }));
      view.appendChild(el('h3', null, 'Admin: hide / restore'));
      view.appendChild(el('p', null,
        'On the live backend this needs the Admins group; ' +
        'unauthorized calls are refused server-side.'));
      var list = el('div', 'gardens-results');
      view.appendChild(list);
      transport.adminList().then(function (gardens) {
        gardens.map(normalizeGarden).filter(Boolean).forEach(function (g) {
          var row = el('article', 'gardens-card');
          row.appendChild(el('h4', null, g.title + ' (' + g.slug + ')'));
          row.appendChild(el('p', 'gardens-byline',
            'by ' + g.displayName + ' · status: ' + g.status +
            ' · reports: ' + g.reportCount));
          if (g.status === 'published') {
            row.appendChild(button('Hide', function () {
              transport.adminHide(g.slug).then(showAdmin).catch(fail);
            }));
          } else {
            row.appendChild(button('Restore', function () {
              transport.adminRestore(g.slug).then(showAdmin).catch(fail);
            }));
          }
          list.appendChild(row);
        });
        if (!list.children.length) {
          list.appendChild(el('p', null, 'No gardens.'));
        }
      }).catch(fail);
    }

    showBrowse('');
    return { transport: transport, showBrowse: showBrowse };
  }

  return {
    escapeHtml: escapeHtml,
    isValidSlug: isValidSlug,
    parseTags: parseTags,
    normalizeGarden: normalizeGarden,
    validatePublishForm: validatePublishForm,
    searchGardens: searchGardens,
    inertTextSegments: inertTextSegments,
    snapshotFromSpace: snapshotFromSpace,
    attributionLine: attributionLine,
    createStubTransport: createStubTransport,
    demoGardens: demoGardens,
    mount: mount,
    PROVISIONAL_LICENCE: PROVISIONAL_LICENCE,
    REPORT_AUTO_HIDE: REPORT_AUTO_HIDE,
  };
});
