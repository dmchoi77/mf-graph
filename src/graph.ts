import type { Breakage, Report, Usage } from './check.ts';
import type { AppIndex } from './worker.ts';

export interface GraphNode {
  id: string;
  name: string;
  /** UI 라이브러리와 빌드 도구. 예: ['React 19', 'Vite'] */
  stack: string[];
  /** changed는 기준 시점과 공개 타입이 달라졌는지 */
  exposes: { key: string; changed: boolean }[];
  /** workspace에 소스가 없어 사용처만 아는 remote. exposes에는 쓰고 있는 것만 있다. */
  isExternal: boolean;
  /** 다른 remote의 변경 때문에 타입이 바뀌었으면 그 remote */
  causedBy?: string[];
  /** 정적으로 읽지 못해 그래프에서 빠졌을 수 있는 설정 */
  unreadable: string[];
}
/** from이 to를 remote로 쓴다. */
export interface GraphEdge {
  from: string;
  to: string;
  /** 설정에만 있고 쓰는 곳이 없으면 비어 있고, 아직 찾지 않았으면 undefined */
  usages: Usage[] | undefined;
  breakages: Breakage[];
}
export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export function buildGraph(apps: readonly AppIndex[], reports: ReadonlyMap<string, Report>): Graph {
  const edges = apps.flatMap((app) =>
    [...new Set(app.remotes.map(({ dir }) => dir))].map((to): GraphEdge => {
      const report = reports.get(to);
      const host = report?.hosts.find(({ dir }) => dir === app.dir);
      return { from: app.dir, to, usages: host?.usages ?? (report && []), breakages: host?.breakages ?? [] };
    }),
  );
  const names = labels(apps);
  const nodes = apps
    .filter((app) => app.exposes.length || app.remotes.length || app.isExternal || app.unreadable.length)
    .map(({ dir, stack, exposes, isExternal, unreadable }): GraphNode => {
      const changed = new Set(reports.get(dir)?.exposes.filter((expose) => expose.changed).map(({ key }) => key));
      const used = new Set(edges.filter(({ to }) => to === dir).flatMap(({ usages }) => usages?.map(({ expose }) => expose) ?? []));
      const keys = isExternal ? [...used].sort() : exposes;
      return { id: dir, name: names.get(dir)!, stack, exposes: keys.map((key) => ({ key, changed: changed.has(key) })), isExternal, unreadable, causedBy: reports.get(dir)?.causedBy };
    });
  return { nodes, edges };
}

export interface Overview {
  /** 공개 타입이 바뀐 expose와 그것을 쓰는 앱 */
  changed: { id: string; key: string; hosts: string[]; usages: number }[];
  /** 사용처가 많은 순서로 나열한 remote */
  impact: { id: string; hosts: number; usages: number }[];
  /** 사용처를 찾지 못한 expose. 아직 찾는 중인 remote는 뺀다. */
  unused: { id: string; keys: string[] }[];
}

export function overview({ nodes, edges }: Graph): Overview {
  const result: Overview = { changed: [], impact: [], unused: [] };
  for (const { id, exposes, isExternal } of nodes) {
    const incoming = edges.filter(({ to }) => to === id);
    const usagesOf = (key: string) => incoming.flatMap(({ from, usages }) => (usages ?? []).filter(({ expose }) => expose === key).map(() => from));
    for (const { key, changed } of exposes) {
      if (changed) result.changed.push({ id, key, hosts: [...new Set(usagesOf(key))], usages: usagesOf(key).length });
    }
    const using = incoming.filter(({ usages }) => usages?.length);
    if (using.length) result.impact.push({ id, hosts: using.length, usages: using.reduce((total, { usages }) => total + usages!.length, 0) });
    const keys = exposes.filter(({ key }) => !usagesOf(key).length).map(({ key }) => key);
    if (keys.length && !isExternal && incoming.every(({ usages }) => usages)) result.unused.push({ id, keys });
  }
  result.impact.sort((a, b) => b.usages - a.usages || b.hosts - a.hosts);
  return result;
}

/** 이 remote를 쓰는 앱을 거쳐 영향받을 수 있는 앱. 직접 쓰는 앱은 뺀다. via는 바로 앞에서 거치는 앱이다. */
export function indirectHosts({ edges }: Graph, id: string): { id: string; via: string }[] {
  const hostsOf = (remote: string) => edges.filter(({ to, usages }) => to === remote && usages?.length).map(({ from }) => from);
  const direct = hostsOf(id);
  const seen = new Set([id, ...edges.filter(({ to }) => to === id).map(({ from }) => from)]);
  const found = direct.map((host) => ({ id: host, via: id }));
  for (const { id: via } of found) {
    for (const host of hostsOf(via)) {
      if (seen.has(host)) continue;
      seen.add(host);
      found.push({ id: host, via });
    }
  }
  return found.slice(direct.length);
}

/** 화면에 보여줄 이름. 이름이 겹치는 앱은 폴더로 구분한다. */
function labels(apps: readonly AppIndex[]): Map<string, string> {
  const paths = apps.filter(({ isExternal }) => !isExternal).map(({ dir }) => dir.split('/'));
  const shared = paths[0]?.findIndex((part, index) => paths.some((path) => path[index] !== part)) ?? 0;
  const isUnique = (name: string) => apps.filter((app) => app.name === name).length === 1;
  return new Map(apps.map(({ dir, name, isExternal }) => [dir, isExternal || isUnique(name) ? name : dir.split('/').slice(shared).join('/')]));
}

/** 쓰는 앱이 왼쪽, remote가 오른쪽에 오도록 나눈 열. 서로를 remote로 쓰면 먼저 방문한 앱이 왼쪽이다. */
export function layout({ nodes, edges }: Graph): string[][] {
  const targets = new Map(nodes.map(({ id }) => [id, edges.filter((edge) => edge.from === id).map(({ to }) => to)]));
  const sources = new Map(nodes.map(({ id }) => [id, edges.filter((edge) => edge.to === id).map(({ from }) => from)]));
  // expose가 있어도 아무도 쓰지 않고 remote를 쓰기만 하면 host로 본다.
  const column = new Map(nodes.map(({ id, exposes }) => [id, sources.get(id)!.length || (exposes.length && !targets.get(id)!.length) ? 1 : 0]));

  // 방문을 마친 순서를 뒤집으면 쓰는 앱이 항상 먼저 온다. 순환을 만드는 연결은 무시한다.
  const order: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const cyclic = new Set<string>();
  const visit = (id: string) => {
    state.set(id, 'visiting');
    for (const to of targets.get(id)!) {
      if (state.get(to) === 'visiting') cyclic.add(`${id}\0${to}`);
      else if (!state.has(to)) visit(to);
    }
    state.set(id, 'done');
    order.unshift(id);
  };
  const spread = (id: string) => targets.get(id)!.length - sources.get(id)!.length;
  const roots = nodes.toSorted((a, b) => column.get(a.id)! - column.get(b.id)! || spread(b.id) - spread(a.id));
  for (const { id } of roots) if (!state.has(id)) visit(id);
  for (const id of order) {
    for (const to of targets.get(id)!) {
      if (!cyclic.has(`${id}\0${to}`)) column.set(to, Math.max(column.get(to)!, column.get(id)! + 1));
    }
  }

  const columns: string[][] = [];
  for (const { id } of nodes) (columns[column.get(id)!] ??= []).push(id);
  const filled = columns.filter((ids) => ids?.length);
  // 서로 이어진 앱끼리 한 묶음으로 모은다. 큰 묶음이 위로 온다.
  const group = new Map<string, string[]>();
  for (const { id } of nodes) {
    if (group.has(id)) continue;
    const members = [id];
    for (const member of members) {
      group.set(member, members);
      for (const next of [...targets.get(member)!, ...sources.get(member)!]) if (!members.includes(next)) members.push(next);
    }
  }
  const groups = [...new Set(group.values())].sort((a, b) => b.length - a.length);
  // 묶음 안에서는 이어진 앱의 평균 위치를 따라 여러 번 정렬해 선이 덜 교차하게 한다.
  for (let pass = 0; pass < 4; pass++) {
    for (const index of filled.length > 1 ? [...filled.keys(), ...[...filled.keys()].reverse()] : []) {
      const row = new Map(filled.flatMap((ids, other) => (other === index ? [] : ids.map((id, at) => [id, at / ids.length] as const))));
      const center = new Map(filled[index]!.map((id, at) => [id, mean([...sources.get(id)!, ...targets.get(id)!].flatMap((other) => row.get(other) ?? [])) ?? at / filled[index]!.length]));
      filled[index] = filled[index]!.toSorted((a, b) => groups.indexOf(group.get(a)!) - groups.indexOf(group.get(b)!) || center.get(a)! - center.get(b)!);
    }
  }
  return filled;
}

const mean = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined);

/** 가장 긴 열은 위에서부터 채우고, 나머지 앱은 순서를 지키면서 이어진 앱의 가운데에 가깝게 둔 세로 위치 */
export function rowsOf(columns: readonly string[][], { edges }: Graph): Map<string, number> {
  const count = Math.max(0, ...columns.map((ids) => ids.length));
  const longest = columns.findIndex((ids) => ids.length === count);
  const rows = new Map<string, number>();
  const nearest = [...columns.keys()].sort((a, b) => Math.abs(a - longest) - Math.abs(b - longest));
  for (const ids of nearest.map((index) => columns[index]!)) {
    // 바라는 위치에서 순서를 뺀 값. 서로 겹치는 앱은 한 덩어리로 합쳐 평균에 둔다.
    const blocks: { shift: number; size: number }[] = [];
    for (const [index, id] of ids.entries()) {
      const wanted = mean(edges.flatMap(({ from, to }) => (from === id ? rows.get(to) : to === id ? rows.get(from) : undefined) ?? []));
      let block = { shift: ids.length === count ? 0 : wanted === undefined ? (blocks.at(-1)?.shift ?? 0) : wanted - index, size: 1 };
      while (blocks.length && blocks.at(-1)!.shift >= block.shift) {
        const last = blocks.pop()!;
        block = { shift: (last.shift * last.size + block.shift * block.size) / (last.size + block.size), size: last.size + block.size };
      }
      blocks.push(block);
    }
    const shifts = blocks.flatMap(({ shift, size }) => Array<number>(size).fill(shift));
    for (const [index, id] of ids.entries()) rows.set(id, index + Math.min(count - ids.length, Math.max(0, shifts[index]!)));
  }
  return rows;
}
