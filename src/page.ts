import type { Location } from './check.ts';
import { layout, overview, rowsOf, type Graph, type GraphEdge, type GraphNode } from './graph.ts';
import { ICONS } from './icons.ts';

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
const ROW = 70;
const NODE_HEIGHT = 58;
const MIN_GAP = 96;
const MAX_GAP = 320;
/** 이만큼 움직여야 누르기가 아니라 끌기로 본다. */
const DRAG_START = 4;

const [summary, graphBox, detail] = ['summary', 'graph', 'detail'].map((id) => document.getElementById(id)!) as [HTMLElement, HTMLElement, HTMLElement];
let view: ViewState | undefined;
let selected = sessionStorage.getItem('selected') ?? undefined;
let hovered: string | undefined;
let isDragging = false;

interface Point { x: number; y: number }
/** 끌어서 옮긴 거리. 화면 크기나 앱 구성이 바뀌어도 자동 배치를 기준으로 유지된다. */
const offsets = JSON.parse(localStorage.getItem('offsets') ?? '{}') as Record<string, Point>;
const positions = new Map<string, Point>();
let nodeWidth = 0;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}
function shape<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number>, ...children: Node[]): SVGElementTagNameMap[K] {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  node.append(...children);
  return node;
}
/** 'React 19'의 로고. 로고가 없으면 머리글자를 보여준다. */
function icon(label: string, className = '') {
  const name = label.replace(/ \d+$/, '');
  const { color, path } = ICONS[name] ?? {};
  const box = element('span', `icon ${className}`, path ? shape('svg', { viewBox: '0 0 24 24' }, shape('path', { d: path })) : name[0]!.toUpperCase());
  box.setAttribute('aria-hidden', 'true');
  if (color) box.style.setProperty('--brand', color);
  return box;
}
const appIcon = ({ name, stack }: GraphNode, className = '') => icon(stack[0] ?? name, className);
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
const nodeOf = (id: string) => view!.graph.nodes.find((node) => node.id === id)!;
const nameOf = (id: string) => nodeOf(id).name;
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
  const isChecked = graph.nodes.some(({ exposes, isExternal }) => exposes.length && !isExternal);
  const title = broken.length
    ? `${cause} 변경으로 ${apps}개 앱, ${sum(broken, ({ breakages }) => breakages.length)}곳이 깨집니다`
    : graph.nodes.length ? (busy ? '검사하는 중입니다' : isChecked ? '깨진 곳이 없습니다' : '이 저장소에는 검사할 remote가 없습니다') : busy ? 'Module Federation 설정을 찾는 중입니다' : 'Module Federation 설정을 찾지 못했습니다';
  document.title = broken.length ? title : 'Module Federation';
  const status = element('span', `status ${busy ? 'busy' : broken.length ? 'broken' : isChecked && !problems.length ? 'ok' : ''}`);
  // 검사 중에는 화면을 자주 다시 그리므로 회전이 처음으로 돌아가지 않게 한다.
  status.style.animationDelay = `-${performance.now() % 1000}ms`;
  const reset = element('button', 'reset', '배치 초기화');
  reset.onclick = () => {
    for (const { id } of graph.nodes) delete offsets[id];
    localStorage.setItem('offsets', JSON.stringify(offsets));
    render();
  };
  const legend = (className: string, text: string) => element('span', '', element('i', className), text);
  summary.replaceChildren(
    status,
    element('h1', '', title),
    ...(graph.nodes.length
      ? [
          element('span', 'dim', `${busy && broken.length ? '검사하는 중, ' : ''}비교 기준 ${base}`),
          ...(graph.nodes.some(({ id }) => offsets[id]) ? [reset] : []),
          element('div', 'legend dim', legend('', '사용 (굵을수록 많음)'), legend('unused', '설정만 있음'), legend('broken', '깨짐')),
        ]
      : []),
    ...problems.map((problem) => element('p', 'problem', problem)),
  );
}

/** 노드에서 가장 눈에 띄어야 할 사실 하나 */
function describe({ id, exposes, isExternal }: GraphNode): string {
  const { edges } = view!.graph;
  const incoming = edges.filter(({ to }) => to === id);
  const broken = sum(incoming, ({ breakages }) => breakages.length);
  if (broken) return `${broken}곳 깨짐`;
  const changed = exposes.filter((expose) => expose.changed).length;
  if (changed) return `타입 ${changed}개 바뀜`;
  if (!exposes.length && !isExternal) return `remote ${edges.filter(({ from }) => from === id).length}개`;
  const used = sum(incoming, ({ usages }) => usages?.length ?? 0);
  return used ? `${used}곳 사용` : incoming.every(({ usages }) => usages) ? '찾은 사용처 없음' : '찾는 중';
}

function renderGraph() {
  const { nodes, edges } = view!.graph;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.id : undefined;
  const columns = layout(view!.graph);
  const gaps = Math.max(columns.length - 1, 1);
  const available = graphBox.parentElement!.clientWidth - 2 * PADDING;
  nodeWidth = Math.max(110, Math.min(330, Math.floor((available - gaps * MIN_GAP) / Math.max(columns.length, 1))));
  const gap = Math.max(MIN_GAP, Math.min(MAX_GAP, (available - columns.length * nodeWidth) / gaps));
  const left = Math.max(0, (available - columns.length * nodeWidth - (columns.length - 1) * gap) / 2);
  const rows = rowsOf(columns, view!.graph);
  graphBox.classList.toggle('compact', nodeWidth < 190);

  positions.clear();
  const hosts = new Set(edges.map(({ from }) => from));
  const headings = columns.map((ids, index) => {
    const x = left + index * (nodeWidth + gap);
    ids.forEach((id) => {
      const offset = offsets[id] ?? { x: 0, y: 0 };
      positions.set(id, inside({ x: x + offset.x, y: TOP + rows.get(id)! * ROW + offset.y }));
    });
    const role = index === 0 && ids.some((id) => hosts.has(id)) ? 'host' : 'remote';
    const heading = element('div', `heading ${role}`, index <= 1 ? role : 'remote가 쓰는 remote');
    if (index <= 1) heading.append(element('span', '', role === 'host' ? '가져다 쓰는 앱' : '내보내는 앱'));
    heading.style.left = `${x}px`;
    return heading;
  });

  const near = new Set([selected, ...edges.flatMap(({ from, to }) => (from === selected || to === selected ? [from, to] : []))]);
  const buttons = nodes.map((node) => {
    const { id, name, stack, exposes, isExternal } = node;
    const count = sum(edges.filter(({ to }) => to === id), ({ breakages }) => breakages.length);
    const tools = stack.flatMap((label, index) => (index ? [' · ', icon(label), label] : [label]));
    const button = element(
      'button', ['node', isExternal && 'external', count ? 'broken' : exposes.some(({ changed }) => changed) && 'changed', id === selected ? 'selected' : selected && !near.has(id) && 'faded'].filter(Boolean).join(' '),
      appIcon(node, 'tile'),
      element('span', 'body', element('span', 'name', name), element('span', 'facts', element('span', 'stack', ...(isExternal ? ['외부'] : tools)), element('span', 'meta', describe(node)))),
    );
    const { x, y } = positions.get(id)!;
    Object.assign(button.style, { left: `${x}px`, top: `${y}px`, width: `${nodeWidth}px` });
    button.dataset.id = id;
    button.title = `${name}${count ? `: ${count}곳 깨짐` : ''}\n${stack.length ? `${stack.join(' · ')}\n` : ''}${isExternal ? '이 저장소에서 찾지 못한 remote' : id}`;
    button.setAttribute('aria-pressed', String(id === selected));
    button.onclick = () => !isDragging && select(id === selected ? undefined : id);
    button.onpointerdown = (event) => startDrag(event, button, id);
    return button;
  });
  const lines = shape('svg', { 'aria-hidden': 'true' });
  const badges = element('div', 'badges');
  drawEdges = () => renderEdges(lines, badges);
  drawEdges();
  graphBox.replaceChildren(lines, ...headings, ...buttons, badges);
  fitCanvas();
  buttons.find((button) => button.dataset.id === focused)?.focus({ preventScroll: true });
}
let drawEdges = () => {};

/** 왼쪽과 위로는 스크롤할 수 없으므로 그쪽으로는 나가지 않게 한다. */
const inside = ({ x, y }: Point): Point => ({ x: Math.max(0, x), y: Math.max(TOP, y) });

/** 옮긴 노드까지 스크롤할 수 있게 한다. */
function fitCanvas() {
  const points = [...positions.values()];
  graphBox.style.width = `${Math.max(graphBox.parentElement!.clientWidth - 2 * PADDING, ...points.map(({ x }) => x + nodeWidth))}px`;
  graphBox.style.height = `${Math.max(0, ...points.map(({ y }) => y + NODE_HEIGHT))}px`;
}

function startDrag(event: PointerEvent, button: HTMLElement, id: string) {
  // 터치는 화면 스크롤에 쓴다.
  if (event.button !== 0 || event.pointerType === 'touch') return;
  const start = positions.get(id)!;
  const origin = graphBox.getBoundingClientRect();
  const grab = { x: event.clientX - origin.left - start.x, y: event.clientY - origin.top - start.y };
  button.setPointerCapture(event.pointerId);
  button.onpointermove = ({ clientX, clientY }) => {
    const { left, top } = graphBox.getBoundingClientRect();
    const point = inside({ x: clientX - left - grab.x, y: clientY - top - grab.y });
    if (!isDragging && Math.hypot(point.x - start.x, point.y - start.y) < DRAG_START) return;
    isDragging = true;
    button.classList.add('dragging');
    positions.set(id, point);
    Object.assign(button.style, { left: `${point.x}px`, top: `${point.y}px` });
    drawEdges();
    fitCanvas();
  };
  button.onlostpointercapture = () => {
    button.onpointermove = button.onlostpointercapture = null;
    if (!isDragging) return;
    const end = positions.get(id)!;
    const before = offsets[id] ?? { x: 0, y: 0 };
    offsets[id] = { x: before.x + end.x - start.x, y: before.y + end.y - start.y };
    localStorage.setItem('offsets', JSON.stringify(offsets));
    // 곧이어 오는 click을 누르기로 처리하지 않도록 그다음에 끝낸다. 끄는 동안 온 변경도 이때 그린다.
    setTimeout(() => {
      isDragging = false;
      render();
    });
  };
}

function renderEdges(lines: SVGSVGElement, badges: HTMLElement) {
  const { edges } = view!.graph;
  const active = selected ?? hovered;
  const isRelated = ({ from, to }: GraphEdge) => from === active || to === active;
  const marks: HTMLElement[] = [];
  // 깨진 선과 고른 앱의 선이 다른 선에 가리지 않게 마지막에 그린다.
  const order = (edge: GraphEdge) => Number(edge.breakages.length > 0) * 2 + Number(isRelated(edge));
  const groups = edges.toSorted((a, b) => order(a) - order(b)).map((edge, index) => {
    const from = positions.get(edge.from)!;
    const to = positions.get(edge.to)!;
    // 서로를 remote로 쓰면 두 선을 위아래로 벌려 숫자까지 겹치지 않게 한다.
    const back = to.x < from.x || (to.x === from.x && edge.to < edge.from);
    const mutual = edges.some((other) => other.from === edge.to && other.to === edge.from);
    const shift = mutual ? (back ? 11 : -11) : 0;
    // 마주 보는 옆면을 잇고, 위아래로 놓여 있으면 아랫면과 윗면을 잇는다.
    const isStacked = Math.abs(to.x - from.x) < nodeWidth;
    const isUp = to.y < from.y;
    const [x1, y1] = isStacked ? [from.x + nodeWidth / 2 + shift, from.y + (isUp ? 0 : NODE_HEIGHT)] : [from.x + (back ? 0 : nodeWidth), from.y + NODE_HEIGHT / 2 + shift];
    const [x2, y2] = isStacked ? [to.x + nodeWidth / 2 + shift, to.y + (isUp ? NODE_HEIGHT : 0)] : [to.x + (back ? nodeWidth : 0), to.y + NODE_HEIGHT / 2 + shift];
    const [middleX, middleY] = [(x1 + x2) / 2, (y1 + y2) / 2];
    const d = `M${x1} ${y1}C${isStacked ? `${x1} ${middleY} ${x2} ${middleY}` : `${middleX} ${y1} ${middleX} ${y2}`} ${x2} ${y2}`;

    const isBroken = edge.breakages.length > 0;
    const related = isRelated(edge);
    const count = isBroken ? edge.breakages.length : edge.usages?.length;
    if (count !== undefined && (related || (!active && isBroken))) {
      const badge = element('span', `badge${isBroken ? ' broken' : ''}`, String(count));
      badge.style.left = `${middleX}px`;
      badge.style.top = `${middleY}px`;
      marks.push(badge);
    }
    // 1곳은 1.5px, 10곳은 3.3px
    const width = Math.min(4.5, 1.5 + 0.6 * Math.sqrt(Math.max(0, (edge.usages?.length ?? 1) - 1)));
    const line = shape('path', { d, 'stroke-width': related ? Math.max(2.5, width) : width, ...(isBroken ? {} : { stroke: `url(#edge-${index})` }) });
    return shape(
      'g', { class: [isBroken && 'broken', edge.usages?.length === 0 && 'unused', related ? 'related' : active && 'faded'].filter(Boolean).join(' ') },
      shape('linearGradient', { id: `edge-${index}`, gradientUnits: 'userSpaceOnUse', x1, y1, x2, y2 }, shape('stop', { class: 'host' }), shape('stop', { class: 'remote', offset: 1 })),
      line,
      ...(related && edge.usages?.length ? [shape('path', { d, class: 'flow' })] : []),
      shape('circle', { class: 'host', cx: x1, cy: y1, r: 4 }),
      shape('circle', { class: 'remote', cx: x2, cy: y2, r: 4 }),
    );
  });
  lines.replaceChildren(...groups);
  badges.replaceChildren(...marks);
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
    // 고른 앱의 파일이면 앱 이름을 되풀이하지 않는다.
    const path = `${app === selected ? '' : nameOf(app)}${location.file.slice(app.length)}`.split(/[\\/]/).filter(Boolean);
    const name = path.pop()!;
    const lines = new Map(group.map((item) => [item.location.line, item.location]));
    return element(
      'div', 'file',
      element('div', 'title', openLink(location, 'place', name), ...(note ? [element('span', 'note', note)] : [])),
      element('div', 'lines', ...[...lines.values()].map((place) => openLink(place, 'line', `${place.line}행`))),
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

/** 접고 편 상태. 저장할 때마다 다시 그려도 그대로 둔다. */
const opened = new Map<string, boolean>();
/** 이름과 개수만 훑어보고, 펼치면 파일이 나오는 줄 */
function fold(id: string, title: (Node | string)[], count: string, isOpen: boolean, ...children: Node[]) {
  const box = element('details', '', element('summary', '', element('span', 'name', ...title), element('span', 'note-text', count)), ...children);
  const key = `${selected}\0${id}`;
  box.open = opened.get(key) ?? isOpen;
  box.ontoggle = () => opened.set(key, box.open);
  return box;
}

/** 누르면 앱을 고르는 줄. share를 주면 그 비율만큼 막대를 그린다. */
function appRow(id: string, note: string, { title = nameOf(id), share, isBroken, isStacked }: { title?: string; share?: number; isBroken?: boolean; isStacked?: boolean } = {}) {
  const row = element('button', `row${isBroken ? ' broken' : ''}${isStacked ? ' stacked' : ''}`, appIcon(nodeOf(id)), element('span', 'name', title), element('span', 'note-text', note));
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
  const check = (title: string, hint: string, rows: Node[]) => (rows.length ? [element('div', 'check', element('h4', '', title), ...(hint ? [element('p', 'dim', hint)] : []), ...rows)] : []);
  const checks = [
    ...check('사용처를 찾지 못한 expose', '', unused.map(({ id, keys }) => appRow(id, keys.map((key) => key || nameOf(id)).join(', '), { isStacked: true }))),
    ...check('설정에만 있는 연결', '코드에서 쓰는 곳을 찾지 못했습니다.', idle.map(({ from, to }) => appRow(from, '', { title: `${nameOf(from)} → ${nameOf(to)}` }))),
    ...check('저장소에 없는 remote', '소스가 없어 깨짐을 검사하지 않습니다.', external.map(({ id }) => appRow(id, ''))),
    ...check('읽지 못한 설정', '연결이 빠졌을 수 있습니다.', unreadable.map(({ id, unreadable: texts }) => appRow(id, `${texts.length}개`))),
  ];
  return [
    element('h2', '', '요약'),
    ...broken.map(([to, edges]) => element('section', 'broken', appRow(to, `${sum(edges, ({ breakages }) => breakages.length)}곳 깨짐`), ...reasons(edges))),
    ...(graph.nodes.some(({ exposes, isExternal }) => exposes.length && !isExternal) ? [section(
      '내가 바꾼 공개 타입', changed.length ? [element('span', 'note changed', `${changed.length}개`)] : [],
      ...(changed.length
        ? changed.map(({ id, key, hosts, usages }) => appRow(id, hosts.length ? `${hosts.map(nameOf).join(', ')}에서 ${usages}곳 사용` : '찾은 사용처 없음', { title: `${nameOf(id)} / ${key || nameOf(id)}`, isStacked: true }))
        : [element('p', 'dim', busy ? '검사하는 중입니다.' : `${view!.base}와 비교해 바뀐 것이 없습니다.`)]),
    )] : []),
    ...(impact.length
      ? [section('고칠 때 영향이 큰 remote', [dim('사용처가 많은 순서')], ...impact.slice(0, 5).map(({ id, hosts, usages }) => appRow(id, `앱 ${hosts}개, ${usages}곳`, { share: usages / most })))]
      : []),
    ...(checks.length ? [section('살펴볼 것', [], ...checks)] : []),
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
    element('h2', '', appIcon(node, 'tile'), node.name),
    element('div', 'tags', ...roles.map((role) => element('span', `note ${role}`, role)), ...node.stack.map((label) => element('span', 'note', icon(label), label))),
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
  // 항목이 많으면 접어서 목록부터 훑어보게 한다.
  const shown = node.exposes.filter(({ key, changed }) => changed || usages.some(({ expose }) => expose === key));
  const isOpen = shown.length + outgoing.length <= 3;
  const exposes = shown.map(({ key, changed }) => {
    const used = usages.filter(({ expose }) => expose === key);
    return fold(key, [key || node.name, ...(changed ? [element('span', 'note changed', '공개 타입이 바뀜')] : [])], used.length ? `${used.length}곳` : '찾은 사용처 없음', isOpen, ...files(used));
  });
  if (exposes.length) nodes.push(section('expose별 사용처', [element('span', 'note', `${exposes.length}개`)], ...exposes));
  const unused = node.exposes.filter((expose) => !shown.includes(expose)).map(({ key }) => key || node.name);
  if (unused.length) nodes.push(section(isKnown ? '사용처를 찾지 못한 expose' : '사용처를 찾는 중', [element('span', 'note', `${unused.length}개`)], element('p', 'names', unused.join(', '))));
  const remotes = outgoing.map(({ from, to, usages: used }) =>
    fold(to, [appIcon(nodeOf(to)), nameOf(to)], !used ? '찾는 중' : used.length ? `${used.length}곳` : '설정만 있음', isOpen, ...files((used ?? []).map((usage) => ({ app: from, location: usage, note: usage.expose })))));
  if (remotes.length) nodes.push(section('사용하는 remote', [element('span', 'note', `${remotes.length}개`)], ...remotes));
  return nodes;
}

function receive(state: ViewState) {
  view = state;
  if (!isDragging) render();
}
const hover = (id: string | undefined) => {
  if (id === hovered || isDragging) return;
  hovered = id;
  if (!selected) drawEdges();
};
graphBox.onpointerover = ({ target }) => hover((target as Element).closest<HTMLElement>('.node')?.dataset.id);
graphBox.onpointerleave = () => hover(undefined);
new ResizeObserver(() => view && !isDragging && renderGraph()).observe(graphBox.parentElement!);
const events = new EventSource('/events');
events.onmessage = ({ data }) => receive(JSON.parse(data) as ViewState);
// 다시 실행하면 자동으로 이어진다.
events.onerror = () => view && receive({ ...view, busy: false, problems: ['연결이 끊겨 화면이 갱신되지 않습니다. 명령을 다시 실행하세요.'] });
