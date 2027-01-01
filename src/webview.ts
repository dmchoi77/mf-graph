import type { Location } from './check.ts';
import { layout, type Graph, type GraphEdge, type GraphNode } from './graph.ts';

/** VS Code 확장이나 로컬 서버가 보내는 화면 내용. 경로는 이 컴퓨터의 실제 경로다. */
export interface ViewState {
  graph: Graph;
  base: string;
  busy: boolean;
  problems: string[];
  /** 브라우저에서 코드를 열 때 쓰는 URL scheme. VS Code 안에서는 없다. */
  editor?: string;
}
export type ViewMessage = { type: 'ready' } | { type: 'open'; place: Location };

declare function acquireVsCodeApi(): {
  postMessage(message: ViewMessage): void;
  getState(): { selected?: string } | undefined;
  setState(state: { selected?: string }): void;
};

const TOP = 28;
/** #scroll의 좌우 padding */
const PADDING = 24;
const ROW = 64;
const NODE_HEIGHT = 50;
const MIN_GAP = 96;
const MAX_GAP = 320;

/** 브라우저에서는 undefined */
const vscode = 'acquireVsCodeApi' in globalThis ? acquireVsCodeApi() : undefined;
const [summary, graphBox, detail] = ['summary', 'graph', 'detail'].map((id) => document.getElementById(id)!) as [HTMLElement, HTMLElement, HTMLElement];
let view: ViewState | undefined;
let selected = vscode ? vscode.getState()?.selected : (sessionStorage.getItem('selected') ?? undefined);

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}
function select(id: string | undefined) {
  selected = id;
  if (vscode) vscode.setState({ selected });
  else if (id) sessionStorage.setItem('selected', id);
  else sessionStorage.removeItem('selected');
  render();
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
  const shown = selected ?? broken[0]?.to;
  detail.replaceChildren(...(shown ? renderDetail(nodes.find(({ id }) => id === shown)!) : nodes.length ? [element('p', 'dim', '앱을 누르면 expose와 사용처를 볼 수 있습니다.')] : []));
}

function renderSummary(broken: GraphEdge[]) {
  const { graph, base, busy, problems } = view!;
  const remotes = [...new Set(broken.map(({ to }) => to))];
  const cause = remotes.length === 1 ? nameOf(remotes[0]!) : `remote ${remotes.length}개`;
  const apps = new Set(broken.map(({ from }) => from)).size;
  const title = broken.length
    ? `${cause} 변경으로 ${apps}개 앱, ${sum(broken, ({ breakages }) => breakages.length)}곳이 깨집니다`
    : graph.nodes.length ? (busy ? '검사하는 중입니다' : graph.nodes.some(({ exposes, isExternal }) => exposes.length && !isExternal) ? '깨진 곳이 없습니다' : '이 저장소에는 검사할 remote가 없습니다') : busy ? 'Module Federation 설정을 찾는 중입니다' : 'Module Federation 설정을 찾지 못했습니다';
  if (!vscode) document.title = broken.length ? title : 'Module Federation';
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
          element('div', 'legend dim', legend('', '사용'), legend('unused', '설정만 있음'), legend('broken', '깨짐')),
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
    const { id, name, isExternal } = node;
    const count = sum(edges.filter(({ to }) => to === id), ({ breakages }) => breakages.length);
    const button = element('button', ['node', isExternal && 'external', count && 'broken', id === selected ? 'selected' : selected && !near.has(id) && 'faded'].filter(Boolean).join(' '), element('span', 'name', name), element('span', 'meta', describe(node)));
    const { x, y } = positions.get(id)!;
    Object.assign(button.style, { left: `${x}px`, top: `${y}px`, width: `${width}px` });
    button.dataset.id = id;
    button.title = `${name}${count ? `: ${count}곳 깨짐` : ''}\n${isExternal ? '이 저장소에서 찾지 못한 remote' : id}`;
    button.setAttribute('aria-pressed', String(id === selected));
    button.onclick = () => select(id === selected ? undefined : id);
    return button;
  });
  graphBox.replaceChildren(svg, ...headings, ...buttons, ...badges);
  buttons.find((button) => button.dataset.id === focused)?.focus({ preventScroll: true });
}

function renderDetail(node: GraphNode): Node[] {
  const { edges } = view!.graph;
  const incoming = edges.filter(({ to }) => to === node.id);
  const open = (location: Location, className: string, text: string) => {
    const link = element(vscode ? 'button' : 'a', className, text);
    link.title = `${location.file}:${location.line}`;
    link.setAttribute('aria-label', `${location.file.split(/[\\/]/).pop()}:${location.line}`);
    if (link instanceof HTMLAnchorElement) {
      const path = location.file.replaceAll('\\', '/').replace(/^\//, '').split('/').map(encodeURIComponent).join('/');
      link.href = `${view!.editor}://file/${path}:${location.line}:${location.column}`;
    } else {
      link.onclick = () => vscode!.postMessage({ type: 'open', place: location });
    }
    return link;
  };
  /** 같은 파일의 위치를 한 묶음으로 보여준다. */
  const files = (places: { app: string; location: Location; note?: string }[]) =>
    [...groupBy(places, ({ location, note }) => `${location.file}\0${note ?? ''}`).values()].map((group) => {
      const { app, location, note } = group[0]!;
      const path = `${nameOf(app)}${location.file.slice(app.length)}`.split(/[\\/]/);
      const name = path.pop()!;
      const lines = new Map(group.map((item) => [item.location.line, item.location]));
      return element(
        'div', 'file',
        open(location, 'place', name), ...(note ? [element('span', 'note', note)] : []),
        element('div', 'lines', ...[...lines.values()].map((place) => open(place, 'line', String(place.line)))),
        element('div', 'folder dim', ...path.flatMap((part, index) => (index ? ['/', element('wbr'), part] : [part]))),
      );
    });
  const reasons = (from: readonly GraphEdge[]) => {
    const breakages = from.flatMap((edge) => edge.breakages.map((breakage) => ({ app: edge.from, location: breakage, reason: breakage.summary })));
    return [...groupBy(breakages, ({ reason }) => reason)].map(([reason, places]) => element('section', 'broken', element('h3', '', reason), ...files(places)));
  };
  const outgoing = edges.filter(({ from }) => from === node.id);
  const section = (title: string, tags: Node[], ...children: Node[]) => element('section', '', element('h3', '', title, ...tags), ...children);
  const dim = (text: string) => element('span', 'dim', text);
  const sections: Node[] = [
    element('h2', '', node.name),
    ...(node.isExternal ? [element('p', 'dim', '이 저장소에서 찾지 못한 remote입니다. 사용처만 보여주고 깨짐은 검사하지 않습니다.')] : []),
    ...(node.isExternal && !node.exposes.length ? [element('p', 'dim', '설정만 있고 찾은 사용처가 없습니다.')] : []),
    ...reasons(incoming),
    ...reasons(outgoing),
  ];
  if (node.unreadable.length) {
    sections.push(section('읽지 못한 설정', [dim('코드로 계산해 그래프에서 빠졌을 수 있음')], ...node.unreadable.map((text) => element('pre', '', text))));
  }

  const isKnown = incoming.every((edge) => edge.usages);
  const usages = incoming.flatMap((edge) => (edge.usages ?? []).map((usage) => ({ app: edge.from, location: usage, expose: usage.expose, note: usage.checked === false ? '타입 검사 불가' : '' })));
  for (const { key, changed } of node.exposes) {
    const used = usages.filter(({ expose }) => expose === key);
    const note = used.length ? `${used.length}곳에서 사용` : isKnown ? '이 저장소에서 찾은 사용처 없음' : '사용처를 찾는 중';
    sections.push(section(key || node.name, [dim(note), ...(changed ? [element('span', 'note changed', '공개 타입이 바뀜')] : [])], ...files(used)));
  }
  for (const edge of outgoing) {
    const note = `사용하는 remote, ${!edge.usages ? '사용처를 찾는 중' : edge.usages.length ? `${edge.usages.length}곳` : '설정만 있고 찾은 사용처 없음'}`;
    sections.push(section(nameOf(edge.to), [dim(note)], ...files((edge.usages ?? []).map((usage) => ({ app: edge.from, location: usage, note: usage.expose })))));
  }
  return sections;
}

function receive(state: ViewState) {
  view = state;
  render();
}
new ResizeObserver(() => view && renderGraph()).observe(graphBox.parentElement!);
if (vscode) {
  window.addEventListener('message', ({ data }: MessageEvent<ViewState>) => receive(data));
  vscode.postMessage({ type: 'ready' });
} else {
  const events = new EventSource('/events');
  events.onmessage = ({ data }) => receive(JSON.parse(data) as ViewState);
  // 다시 실행하면 자동으로 이어진다.
  events.onerror = () => view && receive({ ...view, busy: false, problems: ['연결이 끊겨 화면이 갱신되지 않습니다. 명령을 다시 실행하세요.'] });
}
