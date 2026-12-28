'use strict';
/*
 * Gardens frontend suite (board #721): rendering/escaping,
 * publish-form validation, search ranking, and the stub
 * transport rules (slug first-come, report auto-hide, admin
 * hide/restore, unpublish) the live #720 backend must match.
 */
const assert = require('node:assert');
const Gardens = require('../public/js/gardens.js');

let checks = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    checks += 1;
    console.log('ok - ' + name);
  });
}

async function main() {
  await check('escapeHtml neutralizes markup', () => {
    assert.strictEqual(
      Gardens.escapeHtml('<img src=x onerror="pwn"> & \'q\''),
      '&lt;img src=x onerror=&quot;pwn&quot;&gt; &amp; &#39;q&#39;'
    );
  });

  await check('normalizeGarden drops owner email/id and caps fields', () => {
    const g = Gardens.normalizeGarden({
      slug: 'ok-garden', title: 'T'.repeat(500),
      displayName: 'Wren', ownerEmail: 'secret@example.com',
      ownerId: 'user-123', status: 'published',
      notes: [{ id: 'n1', title: '<b>x</b>', body: 'y'.repeat(200000) }],
      edges: [{ kind: 'branch', fromId: 'n1', toId: 'ghost' }],
    });
    assert.strictEqual(g.ownerEmail, undefined);
    assert.strictEqual(g.ownerId, undefined);
    assert.strictEqual(g.title.length, 120);
    assert.strictEqual(g.notes[0].body.length, 100000);
    assert.strictEqual(g.edges.length, 0, 'dangling edge dropped');
    assert.ok(!JSON.stringify(g).includes('secret@example.com'));
  });

  await check('normalizeGarden refuses bad slugs, defaults display name', () => {
    assert.strictEqual(Gardens.normalizeGarden({ slug: 'Bad Slug!' }), null);
    assert.strictEqual(Gardens.normalizeGarden(null), null);
    const g = Gardens.normalizeGarden({ slug: 'fine-slug' });
    assert.strictEqual(g.displayName, 'Anonymous gardener');
    assert.strictEqual(g.status, 'published');
  });

  await check('garden links are inert text, https or not', () => {
    const segs = Gardens.inertTextSegments(
      'see https://example.com and javascript:alert(1)'
    );
    assert.strictEqual(segs.length, 1);
    assert.strictEqual(segs[0].href, null);
  });

  await check('publish form validation: slug, name, licence', () => {
    const bad = Gardens.validatePublishForm({
      slug: 'No!', title: '', displayName: '', licenceAccepted: false,
    });
    assert.strictEqual(bad.errors.length, 4);
    const good = Gardens.validatePublishForm({
      slug: 'My-Garden', title: 'Mine', blurb: 'b',
      tags: 'Nature, nature, Field Notes', displayName: 'Wren',
      licenceAccepted: true,
    });
    assert.deepStrictEqual(good.errors, []);
    assert.strictEqual(good.form.slug, 'my-garden');
    assert.deepStrictEqual(good.form.tags, ['nature', 'field notes']);
    assert.ok(good.form.licence.includes('provisional'));
  });

  await check('search ranks title/tag hits and hides hidden gardens', () => {
    const gardens = [
      { slug: 'a-garden', title: 'Tidepools', blurb: '', tags: [],
        displayName: 'Wren', status: 'published', notes: [] },
      { slug: 'b-garden', title: 'Other', blurb: 'tidepools mentioned',
        tags: [], displayName: 'Moss', status: 'published', notes: [] },
      { slug: 'c-garden', title: 'Tidepools hidden', blurb: '', tags: [],
        displayName: 'Wren', status: 'hidden', notes: [] },
    ];
    const found = Gardens.searchGardens(gardens, 'tidepools');
    assert.deepStrictEqual(found.map((g) => g.slug), ['a-garden', 'b-garden']);
    assert.strictEqual(Gardens.searchGardens(gardens, '').length, 2);
    assert.strictEqual(Gardens.searchGardens(gardens, 'zzz').length, 0);
  });

  await check('snapshotFromSpace copies notes/links, no private fields', () => {
    const form = Gardens.validatePublishForm({
      slug: 'snap-garden', title: 'Snap', displayName: 'Wren',
      licenceAccepted: true,
    }).form;
    const snap = Gardens.snapshotFromSpace({
      id: 'space-1', name: 'Private name',
      notes: { n1: { id: 'n1', title: 'A', body: 'B', color: 'leaf' } },
      links: {},
    }, form);
    assert.strictEqual(snap.slug, 'snap-garden');
    assert.strictEqual(snap.notes.length, 1);
    assert.ok(!JSON.stringify(snap).includes('space-1'));
    assert.ok(Gardens.attributionLine(snap).includes('Wren'));
  });

  const stub = Gardens.createStubTransport();
  await check('stub: browse/search/get demo gardens', async () => {
    const all = await stub.list();
    assert.strictEqual(all.length, 3);
    const found = await stub.search('sourdough');
    assert.deepStrictEqual(found.map((g) => g.slug), ['sourdough-log']);
    assert.strictEqual((await stub.get('tidepool-notes')).title, 'Tidepool Notes');
    assert.strictEqual(await stub.get('nope-nope'), null);
  });

  await check('stub: publish is slug first-come, unpublish removes copy', async () => {
    const form = {
      slug: 'new-garden', title: 'New', blurb: '', tags: [],
      displayName: 'Wren', licenceAccepted: true,
    };
    const published = await stub.publish(form, { notes: [], edges: [] });
    assert.strictEqual(published.status, 'published');
    await assert.rejects(
      stub.publish(form, { notes: [], edges: [] }), /already taken/);
    await stub.unpublish('new-garden');
    assert.strictEqual(await stub.get('new-garden'), null);
    await assert.rejects(stub.unpublish('new-garden'), /No such garden/);
  });

  await check('stub: report auto-hides at 3 distinct, admin restores', async () => {
    // sourdough-log is seeded with 2 distinct reports.
    const same = await stub.report('sourdough-log', 'seed-reporter-0');
    assert.strictEqual(same.reportCount, 2, 'duplicate reporter not counted');
    const third = await stub.report('sourdough-log', 'fresh-reporter');
    assert.strictEqual(third.status, 'hidden');
    assert.strictEqual(await stub.get('sourdough-log'), null);
    assert.strictEqual((await stub.list()).length, 2);
    const admin = await stub.adminList();
    assert.strictEqual(
      admin.find((g) => g.slug === 'sourdough-log').status, 'hidden');
    const restored = await stub.adminRestore('sourdough-log');
    assert.strictEqual(restored.status, 'published');
    assert.strictEqual(restored.reportCount, 0);
    await stub.adminHide('chess-endings');
    assert.strictEqual(await stub.get('chess-endings'), null);
    await stub.adminRestore('chess-endings');
  });

  await check('stub: returned gardens are copies, not live objects', async () => {
    const g = await stub.get('tidepool-notes');
    g.title = 'mutated';
    g.notes[0].title = 'mutated';
    const again = await stub.get('tidepool-notes');
    assert.strictEqual(again.title, 'Tidepool Notes');
    assert.notStrictEqual(again.notes[0].title, 'mutated');
  });

  console.log(checks + ' checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
