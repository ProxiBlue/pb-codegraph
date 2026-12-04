import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { parseTicketRefs, isThirdPartyPath } from '../mcp/src/ticket-refs.ts';
import { findSymbol } from '../mcp/src/find-symbol.ts';
import { getContext } from '../mcp/src/context.ts';
import { getImpact } from '../mcp/src/impact.ts';
import { runQuery } from '../mcp/src/query.ts';
import { buildIsolatedFixtureDb } from './helpers/isolated-fixture-db.ts';
import { injectMagentoEdges } from './helpers/inject-magento-edges.ts';

// Real node ids from the fixture (see tests/mcp-impact-plugin-wrap.test.ts).
const CLASS_FOO_ID = 'class:8a4d752448b6fec30dc789fc478809fe';
const FOO_PLUGIN_CLASS_ID = 'class:a120baa1ff63d157886f598a63e014fd';
const FOO_QUALIFIED_NAME = 'Acme\\ModuleA\\Model::Foo';

test('parseTicketRefs reads #NNN, GH #NNN and GITHUB_NNN, deduped, in order', () => {
  assert.deepEqual(parseTicketRefs('Around-plugin on toHtml() (GH #465 task 005).'), ['#465']);
  assert.deepEqual(parseTicketRefs('#346/#512 -- true if the list is empty'), ['#346', '#512']);
  assert.deepEqual(parseTicketRefs('Branch GITHUB_452. See #490, then #490 again; gh#33.'), ['#452', '#490', '#33']);
  assert.deepEqual(parseTicketRefs('#0494 zero-padded'), ['#494']);
});

test('parseTicketRefs skips URL fragments, entities, colours, order numbers and odd lengths', () => {
  assert.deepEqual(parseTicketRefs('@see https://php.net/manual/en/function.parse-url.php#114817'), []);
  assert.deepEqual(parseTicketRefs('viewtopic.php?p=191404#191404'), []);
  assert.deepEqual(parseTicketRefs('Escapes &#039; and &#39;'), []);
  assert.deepEqual(parseTicketRefs('color: #000; border-color:#333'), []);
  assert.deepEqual(parseTicketRefs('Builds "Order #1234 by Jane Doe"'), []);
  assert.deepEqual(parseTicketRefs('step #1 and id #123456'), []);
  assert.deepEqual(parseTicketRefs(null), []);
  assert.deepEqual(parseTicketRefs(''), []);
});

test('isThirdPartyPath flags vendor/ paths only', () => {
  assert.equal(isThirdPartyPath('vendor/mage-os/framework/App/Http.php'), true);
  assert.equal(isThirdPartyPath('app/code/vendor/Foo.php'), true);
  assert.equal(isThirdPartyPath('app/code/Acme/ModuleA/Model/Foo.php'), false);
  assert.equal(isThirdPartyPath('tests/apps/pps/pages/vendorish.page.ts'), false);
});

/** Isolated fixture with docblocks set on Foo and FooPlugin, plus the di.xml wraps edge. */
function fixtureWithRefs() {
  const fixture = buildIsolatedFixtureDb();
  injectMagentoEdges(fixture.dbPath, {
    nodes: [],
    edges: [
      {
        sourceId: CLASS_FOO_ID,
        targetId: FOO_PLUGIN_CLASS_ID,
        type: 'WRAPS',
        reason: 'magento:di:plugin',
        metadata: { sortOrder: 10, area: 'global' },
      },
    ],
  });
  const db = new Database(fixture.dbPath);
  try {
    const set = db.prepare('UPDATE nodes SET docstring = ? WHERE id = ?');
    set.run('Model kept per the owner decision in #494.', CLASS_FOO_ID);
    set.run('Around-plugin (GH #465 task 005). Retained by #490.', FOO_PLUGIN_CLASS_ID);
  } finally {
    db.close();
  }
  return { fixture, registry: { fixture_repo: { db_path: fixture.dbPath } } };
}

test('find_symbol, context and impact carry ticket_refs from docblocks', { timeout: 120_000 }, () => {
  const { fixture, registry } = fixtureWithRefs();
  try {
    const found = findSymbol(registry, { query: FOO_QUALIFIED_NAME, repo: 'fixture_repo' });
    const foo = found.results.find((r) => r.id === CLASS_FOO_ID);
    assert.ok(foo, 'Foo found');
    assert.deepEqual(foo.ticket_refs, ['#494']);

    const ctx = getContext(registry, { symbol: CLASS_FOO_ID, repo: 'fixture_repo' });
    assert.deepEqual(ctx.results[0].node.ticket_refs, ['#494']);
    const plugin = ctx.results[0].neighbors.wraps?.find((e) => e.node.id === FOO_PLUGIN_CLASS_ID);
    assert.ok(plugin, 'plugin is a wraps neighbor');
    assert.deepEqual(plugin.node.ticket_refs, ['#465', '#490']);

    const impact = getImpact(registry, { symbol: CLASS_FOO_ID, repo: 'fixture_repo' });
    assert.deepEqual(impact.results[0].node.ticket_refs, ['#494']);
    const rows = Object.values(impact.results[0].results_by_depth).flat();
    const wrapped = rows.find((r) => r.node.id === FOO_PLUGIN_CLASS_ID);
    assert.ok(wrapped, 'plugin in impact');
    assert.deepEqual(wrapped.node.ticket_refs, ['#465', '#490']);

    // Nodes without refs carry no ticket_refs key at all (output stays as before).
    const other = rows.find((r) => r.node.id !== FOO_PLUGIN_CLASS_ID && r.node.id !== CLASS_FOO_ID);
    if (other) assert.equal('ticket_refs' in other.node, false);
  } finally {
    fixture.cleanup();
  }
});

test('symbols_for_ticket lists project code citing the ticket, never vendor code', { timeout: 120_000 }, () => {
  const { fixture, registry } = fixtureWithRefs();
  try {
    for (const ticket of ['465', '#465', 'GH #465', 'GITHUB_465']) {
      const res = runQuery(registry, { template: 'symbols_for_ticket', params: { ticket }, repo: 'fixture_repo' });
      const ids = res.results[0].rows.map((r) => r.node.id);
      assert.deepEqual(ids, [FOO_PLUGIN_CLASS_ID], `ticket ${ticket}`);
      assert.deepEqual(res.results[0].rows[0].metadata, { ticket: '#465' });
      assert.equal(res.results[0].rows[0].edge_kind, 'ticket_ref');
    }

    // A partial number must not match: LIKE '%46%' hits the docblock, the ref parse rejects it.
    const none = runQuery(registry, { template: 'symbols_for_ticket', params: { ticket: '46' }, repo: 'fixture_repo' });
    assert.equal(none.results[0].rows.length, 0);

    // Same docblock on a vendor/ path is an upstream ref: skipped.
    const db = new Database(fixture.dbPath);
    try {
      db.prepare("UPDATE nodes SET file_path = 'vendor/acme/lib/FooPlugin.php' WHERE id = ?").run(FOO_PLUGIN_CLASS_ID);
    } finally {
      db.close();
    }
    const vendor = runQuery(registry, { template: 'symbols_for_ticket', params: { ticket: '465' }, repo: 'fixture_repo' });
    assert.equal(vendor.results[0].rows.length, 0);

    assert.throws(
      () => runQuery(registry, { template: 'symbols_for_ticket', params: { ticket: 'abc' }, repo: 'fixture_repo' }),
      /needs a ticket number/,
    );
  } finally {
    fixture.cleanup();
  }
});
