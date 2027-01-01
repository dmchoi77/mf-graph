import type { Location } from './check.ts';
import { layout, overview, type Graph, type GraphEdge, type GraphNode } from './graph.ts';

/** 로컬 서버가 보내는 화면 내용. 경로는 이 컴퓨터의 실제 경로다. */
export interface ViewState {
  graph: Graph;
  base: string;
  busy: boolean;
  problems: string[];
  /** 코드를 열 때 쓰는 URL scheme */
  editor: string;
}

const TOP = 28;
/** #scroll의 좌우 padding */
const PADDING = 24;
const ROW = 72;
const NODE_HEIGHT = 62;
const MIN_GAP = 96;
const MAX_GAP = 320;

const [summary, graphBox, detail] = ['summary', 'graph', 'detail'].map((id) => document.getElementById(id)!) as [HTMLElement, HTMLElement, HTMLElement];
let view: ViewState | undefined;
let selected = sessionStorage.getItem('selected') ?? undefined;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}
function select(id: string | undefined) {
  selected = id;
  if (id) sessionStorage.setItem('selected', id);
  else sessionStorage.removeItem('selected');
  render();
  detail.scrollTop = 0;
  // 요약이나 상세에서 고른 앱이 그래프 밖에 있으면 보이게 한다.
  const box = graphBox.parentElement!;
  const node = graphBox.querySelector<HTMLElement>('.node.selected');
  if (node && (node.offsetTop < box.scrollTop || node.offsetTop + NODE_HEIGHT + PADDING > box.scrollTop + box.clientHeight)) box.scrollTop = node.offsetTop - box.clientHeight / 2;
}
const nameOf = (id: string) => view!.graph.nodes.find((node) => node.id === id)!.name;
const sum = (edges: readonly GraphEdge[], count: (edge: GraphEdge) => number) => edges.reduce((total, edge) => total + count(edge), 0);
function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) groups.set(keyOf(item), [...(groups.get(keyOf(item)) ?? []), item]);
  return groups;
}

function render() {
  if (!view) return;
  const { nodes, edges } = view.graph;
  if (!nodes.some(({ id }) => id === selected)) selected = undefined;
  const broken = edges.filter(({ breakages }) => breakages.length);
  renderSummary(broken);
  renderGraph();
  const node = nodes.find(({ id }) => id === selected);
  detail.replaceChildren(...(node ? renderDetail(node) : nodes.length ? renderOverview() : []));
}

function renderSummary(broken: GraphEdge[]) {
  const { graph, base, busy, problems } = view!;
  const remotes = [...new Set(broken.map(({ to }) => to))];
  const cause = remotes.length === 1 ? nameOf(remotes[0]!) : `remote ${remotes.length}개`;
  const apps = new Set(broken.map(({ from }) => from)).size;
  const title = broken.length
    ? `${cause} 변경으로 ${apps}개 앱, ${sum(broken, ({ breakages }) => breakages.length)}곳이 깨집니다`
    : graph.nodes.length ? (busy ? '검사하는 중입니다' : graph.nodes.some(({ exposes, isExternal }) => exposes.length && !isExternal) ? '깨진 곳이 없습니다' : '이 저장소에는 검사할 remote가 없습니다') : busy ? 'Module Federation 설정을 찾는 중입니다' : 'Module Federation 설정을 찾지 못했습니다';
  document.title = broken.length ? title : 'Module Federation';
  const status = element('span', `status ${busy ? 'busy' : broken.length ? 'broken' : ''}`);
  // 검사 중에는 화면을 자주 다시 그리므로 회전이 처음으로 돌아가지 않게 한다.
  status.style.animationDelay = `-${performance.now() % 1000}ms`;
  const legend = (className: string, text: string) => element('span', '', element('i', className), text);
  summary.replaceChildren(
    status,
    element('h1', '', title),
    ...(graph.nodes.length
      ? [
          element('span', 'dim', `${busy && broken.length ? '검사하는 중, ' : ''}비교 기준 ${base}`),
          element('div', 'legend dim', legend('', '사용 (굵을수록 많음)'), legend('unused', '설정만 있음'), legend('broken', '깨짐')),
        ]
      : []),
    ...problems.map((problem) => element('p', 'problem', problem)),
  );
}

/** 노드 이름 아래에 보여줄 한 줄 */
function describe({ id, exposes, isExternal }: GraphNode): string {
  const { edges } = view!.graph;
  const incoming = edges.filter(({ to }) => to === id);
  const broken = sum(incoming, ({ breakages }) => breakages.length);
  if (broken) return `${broken}곳 깨짐`;
  const changed = exposes.filter((expose) => expose.changed).length;
  if (changed) return `공개 타입 ${changed}개 바뀜, 깨진 곳 없음`;
  if (!exposes.length && !isExternal) return `remote ${edges.filter(({ from }) => from === id).length}개 사용`;
  const used = sum(incoming, ({ usages }) => usages?.length ?? 0);
  const usage = used ? `${used}곳에서 사용` : incoming.every(({ usages }) => usages) ? '찾은 사용처 없음' : '사용처 찾는 중';
  return `${isExternal ? '외부' : `expose ${exposes.length}개`}, ${usage}`;
}

function renderGraph() {
  const { nodes, edges } = view!.graph;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.id : undefined;
  const columns = layout(view!.graph);
  const gaps = Math.max(columns.length - 1, 1);
  const available = graphBox.parentElement!.clientWidth - 2 * PADDING;
  const width = Math.max(110, Math.min(260, Math.floor((available - gaps * MIN_GAP) / Math.max(columns.length, 1))));
  const gap = Math.max(MIN_GAP, Math.min(MAX_GAP, (available - columns.length * width) / gaps));
  const total = Math.max(columns.length, 1) * width + (columns.length - 1) * gap;
  const rows = Math.max(0, ...columns.map((ids) => ids.length));
  graphBox.style.width = `${total}px`;
  graphBox.style.height = rows ? `${TOP + rows * ROW - (ROW - NODE_HEIGHT)}px` : '0';

  const positions = new Map<string, { x: number; y: number }>();
  const hosts = new Set(edges.map(({ from }) => from));
  const headings = columns.map((ids, index) => {
    const x = index * (width + gap);
    ids.forEach((id, row) => positions.set(id, { x, y: TOP + ((rows - ids.length) * ROW) / 2 + row * ROW }));
    const heading = element('div', 'heading', index === 0 && ids.some((id) => hosts.has(id)) ? 'host' : index <= 1 ? 'remote' : 'remote가 쓰는 remote');
    if (index <= 1) heading.append(element('span', '', heading.textContent === 'host' ? '가져다 쓰는 앱' : '내보내는 앱'));
    heading.style.left = `${x}px`;
    heading.style.width = `${width}px`;
    return heading;
  });

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const badges: HTMLElement[] = [];
  const near = new Set([selected]);
  // 깨진 선이 다른 선에 가리지 않게 마지막에 그린다.
  for (const edge of edges.toSorted((a, b) => Number(!!a.breakages.length) - Number(!!b.breakages.length))) {
    const from = positions.get(edge.from)!;
    const to = positions.get(edge.to)!;
    // 서로를 remote로 쓰면 두 선을 위아래로 벌려 숫자까지 겹치지 않게 한다.
    const back = to.x < from.x;
    const mutual = edges.some((other) => other.from === edge.to && other.to === edge.from);
    const center = NODE_HEIGHT / 2 + (mutual ? (back ? 11 : -11) : 0);
    const [x1, y1] = [back ? from.x : from.x + width, from.y + center];
    const [x2, y2] = [back ? to.x + width : to.x, to.y + center];
    const middle = (x1 + x2) / 2;
    const isBroken = edge.breakages.length > 0;
    const related = selected !== undefined && (edge.from === selected || edge.to === selected);
    if (related) near.add(edge.from).add(edge.to);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', `M${x1} ${y1}C${middle} ${y1} ${middle} ${y2} ${x2} ${y2}`);
    path.setAttribute('class', [isBroken && 'broken', edge.usages?.length === 0 && 'unused', related ? 'related' : selected && 'faded'].filter(Boolean).join(' '));
    // 1곳은 1.5px, 10곳은 4.5px
    path.style.strokeWidth = `${Math.min(6, 1.5 + Math.sqrt(Math.max(0, (edge.usages?.length ?? 1) - 1)))}px`;
    svg.append(path);
    const count = isBroken ? edge.breakages.length : edge.usages?.length;
    if (count !== undefined && (related || (!selected && isBroken))) {
      const badge = element('span', `badge${isBroken ? ' broken' : ''}`, String(count));
      badge.style.left = `${middle}px`;
      badge.style.top = `${(y1 + y2) / 2}px`;
      badges.push(badge);
    }
  }

  const buttons = nodes.map((node) => {
    const { id, name, stack, exposes, isExternal } = node;
    const count = sum(edges.filter(({ to }) => to === id), ({ breakages }) => breakages.length);
    const button = element('button', ['node', isExternal && 'external', count ? 'broken' : exposes.some(({ changed }) => changed) && 'changed', id === selected ? 'selected' : selected && !near.has(id) && 'faded'].filter(Boolean).join(' '), element('span', 'name', name), ...(stack.length ? [element('span', 'stack', stack.join(' · '))] : []), element('span', 'meta', describe(node)));
    const { x, y } = positions.get(id)!;
    Object.assign(button.style, { left: `${x}px`, top: `${y}px`, width: `${width}px` });
    button.dataset.id = id;
    button.title = `${name}${count ? `: ${count}곳 깨짐` : ''}\n${stack.length ? `${stack.join(' · ')}\n` : ''}${isExternal ? '이 저장소에서 찾지 못한 remote' : id}`;
    button.setAttribute('aria-pressed', String(id === selected));
    button.onclick = () => select(id === selected ? undefined : id);
    return button;
  });
  graphBox.replaceChildren(svg, ...headings, ...buttons, ...badges);
  buttons.find((button) => button.dataset.id === focused)?.focus({ preventScroll: true });
}

function openLink(location: Location, className: string, text: string) {
  const link = element('a', className, text);
  link.title = `${location.file}:${location.line}`;
  link.setAttribute('aria-label', `${location.file.split(/[\\/]/).pop()}:${location.line}`);
  const path = location.file.replaceAll('\\', '/').replace(/^\//, '').split('/').map(encodeURIComponent).join('/');
  link.href = `${view!.editor}://file/${path}:${location.line}:${location.column}`;
  return link;
}

/** 같은 파일의 위치를 한 묶음으로 보여준다. */
function files(places: { app: string; location: Location; note?: string }[]) {
  return [...groupBy(places, ({ location, note }) => `${location.file}\0${note ?? ''}`).values()].map((group) => {
    const { app, location, note } = group[0]!;
    const path = `${nameOf(app)}${location.file.slice(app.length)}`.split(/[\\/]/);
    const name = path.pop()!;
    const lines = new Map(group.map((item) => [item.location.line, item.location]));
    return element(
      'div', 'file',
      openLink(location, 'place', name), ...(note ? [element('span', 'note', note)] : []),
      element('div', 'lines', ...[...lines.values()].map((place) => openLink(place, 'line', String(place.line)))),
      element('div', 'folder dim', ...path.flatMap((part, index) => (index ? ['/', element('wbr'), part] : [part]))),
    );
  });
}

function reasons(edges: readonly GraphEdge[]) {
  const breakages = edges.flatMap((edge) => edge.breakages.map((breakage) => ({ app: edge.from, location: breakage, reason: breakage.summary })));
  return [...groupBy(breakages, ({ reason }) => reason)].map(([reason, places]) => element('div', 'reason', element('h4', '', reason), ...files(places)));
}

const dim = (text: string) => element('span', 'dim', text);
const section = (title: string, tags: Node[], ...children: Node[]) => element('section', '', element('h3', '', title, ...tags), ...children);

/** 누르면 앱을 고르는 줄. share를 주면 그 비율만큼 막대를 그린다. */
function appRow(id: string, note: string, { title = nameOf(id), share, isBroken }: { title?: string; share?: number; isBroken?: boolean } = {}) {
  const row = element('button', `row${isBroken ? ' broken' : ''}`, element('span', 'name', title), element('span', 'note-text', note));
  if (share !== undefined) {
    const bar = element('span', 'bar');
    bar.style.width = `${share * 100}%`;
    row.append(element('span', 'track', bar));
  }
  row.onclick = () => select(id);
  return row;
}

/** 앱을 고르지 않았을 때: 지금 봐야 할 것부터 순서대로 */
function renderOverview(): Node[] {
  const { graph, busy } = view!;
  const { changed, impact, unused } = overview(graph);
  const broken = [...groupBy(graph.edges.filter(({ breakages }) => breakages.length), ({ to }) => to)];
  const idle = graph.edges.filter(({ usages }) => usages && !usages.length);
  const external = graph.nodes.filter(({ isExternal }) => isExternal);
  const unreadable = graph.nodes.filter((node) => node.unreadable.length);
  const most = impact[0]?.usages ?? 1;
  const checks = [
    ...unused.map(({ id, keys }) => appRow(id, `사용처를 찾지 못한 expose: ${keys.map((key) => key || nameOf(id)).join(', ')}`)),
    ...idle.map(({ from, to }) => appRow(from, `${nameOf(to)}: 설정만 있고 찾은 사용처 없음`)),
    ...external.map(({ id }) => appRow(id, '이 저장소에서 찾지 못해 깨짐을 검사하지 않음')),
    ...unreadable.map(({ id, unreadable: texts }) => appRow(id, `읽지 못한 설정 ${texts.length}개, 연결이 빠졌을 수 있음`)),
  ];
  return [
    element('h2', '', '요약'),
    ...broken.map(([to, edges]) => element('section', 'broken', appRow(to, `${sum(edges, ({ breakages }) => breakages.length)}곳 깨짐`), ...reasons(edges))),
    ...(graph.nodes.some(({ exposes, isExternal }) => exposes.length && !isExternal) ? [section(
      '내가 바꾼 공개 타입', changed.length ? [element('span', 'note changed', `${changed.length}개`)] : [],
      ...(changed.length
        ? changed.map(({ id, key, hosts, usages }) => appRow(id, hosts.length ? `${hosts.map(nameOf).join(', ')}에서 ${usages}곳 사용` : '찾은 사용처 없음', { title: `${nameOf(id)} / ${key || nameOf(id)}` }))
        : [element('p', 'dim', busy ? '검사하는 중입니다.' : `${view!.base}와 비교해 바뀐 것이 없습니다. remote를 고쳐 저장하면 영향받는 앱이 여기에 나옵니다.`)]),
    )] : []),
    ...(impact.length
      ? [section('고칠 때 영향이 큰 remote', [dim('사용처가 많은 순서')], ...impact.slice(0, 5).map(({ id, hosts, usages }) => appRow(id, `앱 ${hosts}개, ${usages}곳`, { share: usages / most })))]
      : []),
    ...(checks.length ? [section('살펴볼 것', [element('span', 'note', `${checks.length}개`)], ...checks)] : []),
  ];
}

function renderDetail(node: GraphNode): Node[] {
  const { edges } = view!.graph;
  const incoming = edges.filter(({ to }) => to === node.id);
  const outgoing = edges.filter(({ from }) => from === node.id);
  const back = element('button', 'back', '← 요약');
  back.onclick = () => select(undefined);
  const roles = [...(node.exposes.length || node.isExternal ? ['remote'] : []), ...(outgoing.length ? ['host'] : [])];
  const broken = reasons([...incoming, ...outgoing]);
  const nodes: Node[] = [
    back,
    element('h2', '', node.name, ...[...roles, ...node.stack].map((text) => element('span', 'note', text))),
    ...(node.isExternal ? [element('p', 'dim', '이 저장소에서 찾지 못한 remote입니다. 사용처만 보여주고 깨짐은 검사하지 않습니다.')] : []),
    ...(broken.length ? [element('section', 'broken', ...broken)] : []),
  ];
  if (node.unreadable.length) {
    nodes.push(section('읽지 못한 설정', [dim('코드로 계산해 그래프에서 빠졌을 수 있음')], ...node.unreadable.map((text) => element('pre', '', text))));
  }

  if (incoming.length) {
    const most = Math.max(1, ...incoming.map(({ usages }) => usages?.length ?? 0));
    const rows = incoming
      .toSorted((a, b) => (b.usages?.length ?? 0) - (a.usages?.length ?? 0))
      .map(({ from, usages, breakages }) =>
        appRow(from, breakages.length ? `${usages?.length ?? 0}곳 사용, ${breakages.length}곳 깨짐` : !usages ? '사용처를 찾는 중' : usages.length ? `${usages.length}곳` : '설정만 있음', { share: (usages?.length ?? 0) / most, isBroken: breakages.length > 0 }));
    nodes.push(section('고치면 영향받는 앱', [element('span', 'note', `${incoming.filter(({ usages }) => usages?.length).length}개`)], ...rows));
  }
  const isKnown = incoming.every((edge) => edge.usages);
  const usages = incoming.flatMap((edge) => (edge.usages ?? []).map((usage) => ({ app: edge.from, location: usage, expose: usage.expose, note: usage.checked === false ? '타입 검사 불가' : '' })));
  const tag = element('span', 'note changed', '공개 타입이 바뀜');
  const unused: string[] = [];
  for (const { key, changed } of node.exposes) {
    const used = usages.filter(({ expose }) => expose === key);
    if (used.length || changed) nodes.push(section(key || node.name, [dim(used.length ? `${used.length}곳에서 사용` : '찾은 사용처 없음'), ...(changed ? [tag.cloneNode(true)] : [])], ...files(used)));
    else unused.push(key || node.name);
  }
  if (unused.length) nodes.push(section(isKnown ? '사용처를 찾지 못한 expose' : '사용처를 찾는 중', [element('span', 'note', `${unused.length}개`)], element('p', 'names', unused.join(', '))));
  for (const edge of outgoing) {
    const note = `사용하는 remote, ${!edge.usages ? '사용처를 찾는 중' : edge.usages.length ? `${edge.usages.length}곳` : '설정만 있고 찾은 사용처 없음'}`;
    nodes.push(section(nameOf(edge.to), [dim(note)], ...files((edge.usages ?? []).map((usage) => ({ app: edge.from, location: usage, note: usage.expose })))));
  }
  return nodes;
}

function receive(state: ViewState) {
  view = state;
  render();
}
new ResizeObserver(() => view && renderGraph()).observe(graphBox.parentElement!);
const events = new EventSource('/events');
events.onmessage = ({ data }) => receive(JSON.parse(data) as ViewState);
// 다시 실행하면 자동으로 이어진다.
events.onerror = () => view && receive({ ...view, busy: false, problems: ['연결이 끊겨 화면이 갱신되지 않습니다. 명령을 다시 실행하세요.'] });
