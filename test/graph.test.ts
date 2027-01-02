import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Report } from '../src/check.ts';
import { buildGraph, indirectHosts, layout, overview, rowsOf, search, verdict, type Graph } from '../src/graph.ts';

/** Apps marked with '*' have exposes. */
function graph(names: string[], links: [from: string, to: string][]): Graph {
  return {
    nodes: names.map((name) => ({ id: name.replace('*', ''), name, exposes: name.endsWith('*') ? [{ key: 'A', changed: false }] : [], stack: [], isExternal: false, unreadable: [], computedLoads: [] })),
    edges: links.map(([from, to]) => ({ from, to, usages: [], breakages: [] })),
  };
}

test('puts using apps on the left and remotes used by remotes further right', () => {
  const links: [string, string][] = [['shell', 'cart'], ['shell', 'kit'], ['admin', 'cart'], ['cart', 'kit']];
  assert.deepEqual(layout(graph(['kit*', 'cart*', 'shell', 'admin'], links)), [['shell', 'admin'], ['cart'], ['kit']]);
});

test('assigns columns even when apps use each other as remotes', () => {
  const links: [string, string][] = [['shell', 'cart'], ['shell', 'search'], ['cart', 'shell']];
  assert.deepEqual(layout(graph(['cart*', 'search*', 'shell*'], links)), [['shell'], ['cart', 'search']]);
  assert.deepEqual(layout(graph(['a*', 'b*', 'c*'], [['a', 'b'], ['b', 'c'], ['c', 'a']])).flat().sort(), ['a', 'b', 'c']);
});

test('puts a remote that no one uses in the remote column', () => {
  assert.deepEqual(layout(graph(['shell', 'cart*', 'unused*'], [['shell', 'cart']])), [['shell'], ['cart', 'unused']]);
  // A host with an unused expose must not end up between the other hosts and remotes.
  assert.deepEqual(layout(graph(['next', 'host*', 'remote*'], [['next', 'remote'], ['host', 'remote']])), [['next', 'host'], ['remote']]);
  assert.deepEqual(layout(graph([], [])), []);
});

test('groups connected apps and centers a host on its remotes', () => {
  const links: [string, string][] = [['solo', 'x'], ['shell', 'a'], ['shell', 'b'], ['shell', 'c'], ['admin', 'b'], ['admin', 'c']];
  const shop = graph(['solo', 'shell', 'admin', 'x*', 'a*', 'b*', 'c*', 'unused*'], links);
  const columns = layout(shop);
  assert.deepEqual(columns, [['shell', 'admin', 'solo'], ['a', 'b', 'c', 'x', 'unused']]);
  const rows = rowsOf(columns, shop);
  assert.deepEqual(columns[1]!.map((id) => rows.get(id)), [0, 1, 2, 3, 4]);
  // The middle is 1 for shell and 1.5 for admin, which overlap, so both move a little.
  assert.deepEqual(columns[0]!.map((id) => rows.get(id)), [0.75, 1.75, 3]);
});

test('links apps from the config alone before the check ends, and adds the results afterwards', () => {
  const place = { file: '/w/shell/a.ts', line: 1, column: 1 };
  const apps = [
    { dir: '/w/shell', name: 'shell', exposes: [], stack: [], isExternal: false, unreadable: [], computedLoads: [], remotes: [{ alias: 'cart', dir: '/w/cart' }, { alias: '@mf/cart', dir: '/w/cart' }] },
    { dir: '/w/cart', name: 'cart', exposes: ['Button'], stack: [], isExternal: false, unreadable: [], computedLoads: [], remotes: [] },
    { dir: '/w/other', name: 'other', exposes: [], stack: [], isExternal: false, unreadable: [], computedLoads: [], remotes: [] },
  ];
  const before = buildGraph(apps, new Map());
  assert.deepEqual(before.nodes.map(({ name }) => name), ['shell', 'cart']);
  assert.deepEqual(before.edges, [{ from: '/w/shell', to: '/w/cart', usages: undefined, breakages: [] }]);

  const report: Report = {
    remote: 'cart', dir: '/w/cart', exposes: [{ key: 'Button', source: '/w/cart/Button.tsx', changed: true }], warnings: [],
    hosts: [{ name: 'shell', dir: '/w/shell', usages: [{ ...place, expose: 'Button' }], breakages: [{ ...place, message: '', cause: { kind: 'other', name: '' } }] }],
  };
  assert.deepEqual(buildGraph(apps, new Map([['/w/cart', { ...report, hosts: [] }]])).edges[0]!.usages, []);
  const after = buildGraph(apps, new Map([['/w/cart', report]]));
  assert.deepEqual([after.edges[0]!.usages!.length, after.edges[0]!.breakages.length, after.nodes[1]!.exposes], [1, 1, [{ key: 'Button', changed: true }]]);
  // A remote whose last expose was removed stays as long as a host is connected to it.
  const emptied = apps.map((app) => ({ ...app, exposes: [] }));
  assert.deepEqual(buildGraph(emptied, new Map()).nodes.map(({ name }) => name), ['shell', 'cart']);
});

test('tells only apps with the same name apart by folder', () => {
  const app = (dir: string, name: string) => ({ dir, name, exposes: ['A'], stack: [], isExternal: false, unreadable: [], computedLoads: [], remotes: [] });
  const { nodes } = buildGraph([app('/w/react/host', 'host'), app('/w/vue/host', 'host'), app('/w/vue/island', 'island')], new Map());
  assert.deepEqual(nodes.map(({ name }) => name), ['react/host', 'vue/host', 'island']);
});

test('collects changed exposes, remotes with a wide impact and unused exposes', () => {
  const usage = (expose: string) => ({ file: '/w/a.ts', line: 1, column: 1, expose });
  const { nodes } = graph(['shell', 'admin', 'cart*', 'kit*', 'busy*'], []);
  nodes[2]!.exposes = [{ key: 'A', changed: true }, { key: 'B', changed: false }];
  const edge = (from: string, to: string, usages?: ReturnType<typeof usage>[]) => ({ from, to, usages, breakages: [] });
  const edges = [edge('shell', 'kit', [usage('A')]), edge('shell', 'cart', [usage('A'), usage('A')]), edge('admin', 'cart', [usage('A')]), edge('admin', 'busy')];
  assert.deepEqual(overview({ nodes, edges }), {
    changed: [{ id: 'cart', key: 'A', hosts: ['shell', 'admin'], usages: 3 }],
    impact: [{ id: 'cart', hosts: 2, usages: 3 }, { id: 'kit', hosts: 1, usages: 1 }],
    unused: [{ id: 'cart', keys: ['B'] }],
  });
});

test('finds apps that may be affected through a remote', () => {
  const links: [string, string][] = [['cart', 'ui'], ['shell', 'cart'], ['shell', 'ui'], ['admin', 'cart'], ['portal', 'admin'], ['ui', 'cart'], ['idle', 'cart']];
  const shop = graph(['ui*', 'cart*', 'shell', 'admin*', 'portal', 'idle'], links);
  for (const edge of shop.edges) if (edge.from !== 'idle') edge.usages = [{ file: '', line: 1, column: 1, expose: 'A' }];
  // shell, which uses it directly, the app itself through a cycle, and idle, which is only in the config, are left out.
  assert.deepEqual(indirectHosts(shop, 'ui'), [{ id: 'admin', via: 'cart' }, { id: 'portal', via: 'admin' }]);
  assert.deepEqual(indirectHosts(shop, 'admin'), []);
});

test('searches apps by name and by expose, ignoring case and outer spaces', () => {
  const shop = graph(['Shell', 'cart*', 'search'], []);
  assert.deepEqual([...search(shop, ' SHE ')], ['Shell']);
  // Only cart has an expose, and it is called A.
  shop.nodes[1]!.exposes[0]!.key = 'Button';
  assert.deepEqual([...search(shop, 'butt')], ['cart']);
  assert.deepEqual([...search(shop, 'ar')], ['cart', 'search']);
  assert.deepEqual([...search(shop, 'none'), ...search(shop, ' ')], []);
});

test('says what finding no issues means', () => {
  const use = { file: '/w/shell/App.tsx', line: 1, column: 1, expose: 'A' };
  const shop = graph(['shell', 'cart*', 'unused*'], [['shell', 'cart']]);
  assert.equal(verdict(shop), 'noUses');
  assert.equal(verdict(graph(['cart*'], [])), 'noUses');
  shop.edges[0]!.usages = [use];
  assert.equal(verdict(shop), 'noBreakage');
  shop.nodes[0]!.unchecked = ['reason'];
  assert.equal(verdict(shop), 'incomplete');
  shop.nodes[0]!.unchecked = [];
  shop.nodes[0]!.computedLoads = [use];
  assert.equal(verdict(shop), 'incomplete');

  // Uses of a remote outside the repository cannot be checked.
  const external = graph(['shell', 'cart*'], [['shell', 'cart']]);
  external.nodes[1]!.isExternal = true;
  external.edges[0]!.usages = [use];
  external.nodes[0]!.computedLoads = [use];
  assert.equal(verdict(external), 'nothingToCheck');
});
