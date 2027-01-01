import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Report } from '../src/check.ts';
import { buildGraph, layout, type Graph } from '../src/graph.ts';

/** '*'가 붙은 앱은 expose가 있다. */
function graph(names: string[], links: [from: string, to: string][]): Graph {
  return {
    nodes: names.map((name) => ({ id: name.replace('*', ''), name, exposes: name.endsWith('*') ? [{ key: 'A', changed: false }] : [], isExternal: false, unreadable: [] })),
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
  assert.deepEqual(layout(graph([], [])), []);
});

test('검사가 끝나기 전에도 설정만으로 연결을 만들고, 끝나면 결과를 붙인다', () => {
  const place = { file: '/w/shell/a.ts', line: 1, column: 1, endLine: 1, endColumn: 2 };
  const apps = [
    { dir: '/w/shell', name: 'shell', exposes: [], isExternal: false, unreadable: [], remotes: [{ alias: 'cart', dir: '/w/cart' }, { alias: '@mf/cart', dir: '/w/cart' }] },
    { dir: '/w/cart', name: 'cart', exposes: ['Button'], isExternal: false, unreadable: [], remotes: [] },
    { dir: '/w/other', name: 'other', exposes: [], isExternal: false, unreadable: [], remotes: [] },
  ];
  const before = buildGraph(apps, new Map());
  assert.deepEqual(before.nodes.map(({ name }) => name), ['shell', 'cart']);
  assert.deepEqual(before.edges, [{ from: '/w/shell', to: '/w/cart', usages: undefined, breakages: [] }]);

  const report: Report = {
    remote: 'cart', dir: '/w/cart', exposes: [{ key: 'Button', source: '/w/cart/Button.tsx', changed: true }], edits: [], warnings: [],
    hosts: [{ name: 'shell', dir: '/w/shell', usages: [{ ...place, expose: 'Button' }], breakages: [{ ...place, message: '', summary: '' }] }],
  };
  assert.deepEqual(buildGraph(apps, new Map([['/w/cart', { ...report, hosts: [] }]])).edges[0]!.usages, []);
  const after = buildGraph(apps, new Map([['/w/cart', report]]));
  assert.deepEqual([after.edges[0]!.usages!.length, after.edges[0]!.breakages.length, after.nodes[1]!.exposes], [1, 1, [{ key: 'Button', changed: true }]]);
});

test('이름이 겹치는 앱만 폴더로 구분한다', () => {
  const app = (dir: string, name: string) => ({ dir, name, exposes: ['A'], isExternal: false, unreadable: [], remotes: [] });
  const { nodes } = buildGraph([app('/w/react/host', 'host'), app('/w/vue/host', 'host'), app('/w/vue/island', 'island')], new Map());
  assert.deepEqual(nodes.map(({ name }) => name), ['react/host', 'vue/host', 'island']);
});
