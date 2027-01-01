import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Report } from '../src/check.ts';
import { buildGraph, indirectHosts, layout, overview, rowsOf, type Graph } from '../src/graph.ts';

/** '*'가 붙은 앱은 expose가 있다. */
function graph(names: string[], links: [from: string, to: string][]): Graph {
  return {
    nodes: names.map((name) => ({ id: name.replace('*', ''), name, exposes: name.endsWith('*') ? [{ key: 'A', changed: false }] : [], stack: [], isExternal: false, unreadable: [] })),
    edges: links.map(([from, to]) => ({ from, to, usages: [], breakages: [] })),
  };
}

test('쓰는 앱을 왼쪽에, remote가 쓰는 remote를 더 오른쪽에 둔다', () => {
  const links: [string, string][] = [['shell', 'cart'], ['shell', 'kit'], ['admin', 'cart'], ['cart', 'kit']];
  assert.deepEqual(layout(graph(['kit*', 'cart*', 'shell', 'admin'], links)), [['shell', 'admin'], ['cart'], ['kit']]);
});

test('서로를 remote로 써도 열을 정한다', () => {
  const links: [string, string][] = [['shell', 'cart'], ['shell', 'search'], ['cart', 'shell']];
  assert.deepEqual(layout(graph(['cart*', 'search*', 'shell*'], links)), [['shell'], ['cart', 'search']]);
  assert.deepEqual(layout(graph(['a*', 'b*', 'c*'], [['a', 'b'], ['b', 'c'], ['c', 'a']])).flat().sort(), ['a', 'b', 'c']);
});

test('아무도 쓰지 않는 remote는 remote 열에 둔다', () => {
  assert.deepEqual(layout(graph(['shell', 'cart*', 'unused*'], [['shell', 'cart']])), [['shell'], ['cart', 'unused']]);
  // 아무도 쓰지 않는 expose를 가진 host가 다른 host와 remote 사이에 끼지 않아야 한다.
  assert.deepEqual(layout(graph(['next', 'host*', 'remote*'], [['next', 'remote'], ['host', 'remote']])), [['next', 'host'], ['remote']]);
  assert.deepEqual(layout(graph([], [])), []);
});

test('이어진 앱끼리 모으고, host를 자기 remote의 가운데에 둔다', () => {
  const links: [string, string][] = [['solo', 'x'], ['shell', 'a'], ['shell', 'b'], ['shell', 'c'], ['admin', 'b'], ['admin', 'c']];
  const shop = graph(['solo', 'shell', 'admin', 'x*', 'a*', 'b*', 'c*', 'unused*'], links);
  const columns = layout(shop);
  assert.deepEqual(columns, [['shell', 'admin', 'solo'], ['a', 'b', 'c', 'x', 'unused']]);
  const rows = rowsOf(columns, shop);
  assert.deepEqual(columns[1]!.map((id) => rows.get(id)), [0, 1, 2, 3, 4]);
  // shell은 1, admin은 1.5가 가운데라 겹치므로 함께 조금씩 비켜선다.
  assert.deepEqual(columns[0]!.map((id) => rows.get(id)), [0.75, 1.75, 3]);
});

test('검사가 끝나기 전에도 설정만으로 연결을 만들고, 끝나면 결과를 붙인다', () => {
  const place = { file: '/w/shell/a.ts', line: 1, column: 1 };
  const apps = [
    { dir: '/w/shell', name: 'shell', exposes: [], stack: [], isExternal: false, unreadable: [], remotes: [{ alias: 'cart', dir: '/w/cart' }, { alias: '@mf/cart', dir: '/w/cart' }] },
    { dir: '/w/cart', name: 'cart', exposes: ['Button'], stack: [], isExternal: false, unreadable: [], remotes: [] },
    { dir: '/w/other', name: 'other', exposes: [], stack: [], isExternal: false, unreadable: [], remotes: [] },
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
});

test('이름이 겹치는 앱만 폴더로 구분한다', () => {
  const app = (dir: string, name: string) => ({ dir, name, exposes: ['A'], stack: [], isExternal: false, unreadable: [], remotes: [] });
  const { nodes } = buildGraph([app('/w/react/host', 'host'), app('/w/vue/host', 'host'), app('/w/vue/island', 'island')], new Map());
  assert.deepEqual(nodes.map(({ name }) => name), ['react/host', 'vue/host', 'island']);
});

test('바뀐 expose, 영향이 큰 remote, 쓰지 않는 expose를 모은다', () => {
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

test('remote를 거쳐 영향받을 수 있는 앱을 찾는다', () => {
  const links: [string, string][] = [['cart', 'ui'], ['shell', 'cart'], ['shell', 'ui'], ['admin', 'cart'], ['portal', 'admin'], ['ui', 'cart'], ['idle', 'cart']];
  const shop = graph(['ui*', 'cart*', 'shell', 'admin*', 'portal', 'idle'], links);
  for (const edge of shop.edges) if (edge.from !== 'idle') edge.usages = [{ file: '', line: 1, column: 1, expose: 'A' }];
  // 직접 쓰는 shell, 순환하는 자기 자신, 설정에만 있는 idle은 나오지 않는다.
  assert.deepEqual(indirectHosts(shop, 'ui'), [{ id: 'admin', via: 'cart' }, { id: 'portal', via: 'admin' }]);
  assert.deepEqual(indirectHosts(shop, 'admin'), []);
});
