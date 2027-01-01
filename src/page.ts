import type { Location } from './check.ts';
import { indirectHosts, layout, overview, rowsOf, type Graph, type GraphEdge, type GraphNode } from './graph.ts';
import { LANGUAGES, page, pickLanguage, type Language } from './i18n.ts';
import { ICONS } from './icons.ts';
import type { Problem } from './worker.ts';

/** 로컬 서버가 보내는 화면 내용. 경로는 이 컴퓨터의 실제 경로다. */
export interface ViewState {
  graph: Graph;
  base: string;
  busy: boolean;
  problems: Problem[];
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

const [summary, settings, graphBox, detail] = ['summary', 'settings', 'graph', 'detail'].map((id) => document.getElementById(id)!) as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];
let view: ViewState | undefined;
let isConnected = true;
let language: Language = pickLanguage([localStorage.getItem('language') ?? '', ...navigator.languages]);
let text = page[language];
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
  const remotes = [...new Set(broken.flatMap(({ to }) => nodeOf(to).causedBy ?? [to]))];
  const cause = remotes.length === 1 ? nameOf(remotes[0]!) : text.remotes(remotes.length);
  const apps = new Set(broken.map(({ from }) => from)).size;
  const isChecked = graph.nodes.some(({ exposes, isExternal }) => exposes.length && !isExternal);
  const isIncomplete = graph.nodes.some(({ unreadable }) => unreadable.length);
  const issues = sum(broken, ({ breakages }) => breakages.length);
  const title = broken.length
    ? text.broken(cause, apps, issues)
    : graph.nodes.length ? (busy ? text.checking : isIncomplete ? text.incomplete : isChecked ? text.noBreakage : text.nothingToCheck) : busy ? text.findingConfig : text.noConfig;
  document.title = issues ? `(${issues}) mf-graph` : 'mf-graph';
  const status = element('span', `status ${busy ? 'busy' : broken.length ? 'broken' : isIncomplete ? 'incomplete' : isChecked && isConnected && !problems.length ? 'ok' : ''}`);
  // 검사 중에는 화면을 자주 다시 그리므로 회전이 처음으로 돌아가지 않게 한다.
  status.style.animationDelay = `-${performance.now() % 1000}ms`;
  const reset = element('button', 'reset', text.resetLayout);
  reset.onclick = () => {
    for (const { id } of graph.nodes) delete offsets[id];
    localStorage.setItem('offsets', JSON.stringify(offsets));
    render();
  };
  const legend = (className: string, label: string) => element('span', '', element('i', className), label);
  summary.replaceChildren(
    status,
    element('strong', '', title),
    ...(graph.nodes.length
      ? [
          element('span', 'dim', `${busy ? (broken.length ? text.stillChecking : '') : isIncomplete && !broken.length && graph.edges.length ? text.restIsFine : ''}${text.comparedWith(base)}`),
          ...(graph.nodes.some(({ id }) => offsets[id]) ? [reset] : []),
          element('div', 'legend dim', legend('', text.legendUsed), legend('broken', text.legendBroken)),
        ]
      : []),
    ...[...problems.map(text.problem), ...(isConnected ? [] : [text.disconnected])].map((problem) => element('p', 'problem', problem)),
  );
}

/** 노드에서 가장 눈에 띄어야 할 사실 하나 */
function describe({ id, exposes, isExternal, unreadable }: GraphNode): string {
  const { edges } = view!.graph;
  const incoming = edges.filter(({ to }) => to === id);
  const broken = sum(incoming, ({ breakages }) => breakages.length);
  if (broken) return text.brokenPlaces(broken);
  const changed = exposes.filter((expose) => expose.changed).length;
  if (changed) return text.typesChanged(changed);
  if (!exposes.length && !isExternal) {
    const remotes = edges.filter(({ from }) => from === id).length;
    return !remotes && unreadable.length ? text.unknownRemotes : text.remotes(remotes);
  }
  const used = sum(incoming, ({ usages }) => usages?.length ?? 0);
  return used ? text.usedPlaces(used) : incoming.every(({ usages }) => usages) ? text.noUsage : text.finding;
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
  const hosts = new Set([...edges.map(({ from }) => from), ...nodes.filter(({ exposes, isExternal }) => !exposes.length && !isExternal).map(({ id }) => id)]);
  const headings = columns.map((ids, index) => {
    const x = left + index * (nodeWidth + gap);
    ids.forEach((id) => {
      const offset = offsets[id] ?? { x: 0, y: 0 };
      positions.set(id, inside({ x: x + offset.x, y: TOP + rows.get(id)! * ROW + offset.y }));
    });
    const role = index === 0 && ids.some((id) => hosts.has(id)) ? 'host' : 'remote';
    const heading = element('div', `heading ${role}`, index <= 1 ? role : text.nestedRemote);
    if (index <= 1) heading.append(element('span', '', role === 'host' ? text.hostHint : text.remoteHint));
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
      element('span', 'body', element('span', 'name', name), element('span', 'facts', element('span', 'stack', ...(isExternal ? [text.external] : tools)), element('span', 'meta', describe(node)))),
    );
    const { x, y } = positions.get(id)!;
    Object.assign(button.style, { left: `${x}px`, top: `${y}px`, width: `${nodeWidth}px` });
    button.dataset.id = id;
    button.title = `${name}${count ? `: ${text.brokenPlaces(count)}` : ''}\n${stack.length ? `${stack.join(' · ')}\n` : ''}${isExternal ? text.notInRepo : id}`;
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
      'g', { class: [isBroken && 'broken', related ? 'related' : active && 'faded'].filter(Boolean).join(' ') },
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

function openLink(location: Location, className: string, label: string) {
  const link = element('a', className, label);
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
      element('div', 'lines', ...[...lines.values()].map((place) => openLink(place, 'line', text.line(place.line)))),
      element('div', 'folder dim', ...path.flatMap((part, index) => (index ? ['/', element('wbr'), part] : [part]))),
    );
  });
}

function reasons(edges: readonly GraphEdge[]) {
  const breakages = edges.flatMap((edge) => edge.breakages.map((breakage) => ({ app: edge.from, location: breakage, reason: text.cause(breakage.cause) })));
  return [...groupBy(breakages, ({ reason }) => reason)].map(([reason, places]) => element('div', 'reason', element('h4', '', reason), ...files(places)));
}

/** 이 앱이 아니라 여기서 쓰는 remote가 바뀐 경우 */
const origin = ({ causedBy }: GraphNode) => (causedBy ? [element('p', 'dim', text.causedBy(causedBy.map(nameOf).join(', ')))] : []);

const dim = (label: string) => element('span', 'dim', label);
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
    ...check(text.unreadable, text.unreadableHint, unreadable.map(({ id, unreadable: texts }) => appRow(id, text.items(texts.length)))),
    ...check(text.unusedExposes, '', unused.map(({ id, keys }) => appRow(id, keys.map((key) => key || nameOf(id)).join(', '), { isStacked: true }))),
    ...check(text.idleRemotes, text.idleRemotesHint, idle.map(({ from, to }) => appRow(from, '', { title: `${nameOf(from)} → ${nameOf(to)}` }))),
    ...check(text.externalRemotes, text.externalRemotesHint, external.map(({ id }) => appRow(id, ''))),
  ];
  return [
    element('h2', '', text.overview),
    ...broken.map(([to, edges]) => element('section', 'broken', appRow(to, text.brokenPlaces(sum(edges, ({ breakages }) => breakages.length))), ...origin(nodeOf(to)), ...reasons(edges))),
    ...(graph.nodes.some(({ exposes, isExternal }) => exposes.length && !isExternal) ? [section(
      text.changedTypes, changed.length ? [element('span', 'note changed', text.items(changed.length))] : [],
      ...(changed.length
        ? changed.map(({ id, key, hosts, usages }) => appRow(id, hosts.length ? text.usedIn(hosts.map(nameOf).join(', '), usages) : text.noUsage, { title: `${nameOf(id)} / ${key || nameOf(id)}`, isStacked: true }))
        : [element('p', 'dim', busy ? text.checking : text.nothingChanged(view!.base))]),
    )] : []),
    ...(impact.length
      ? [section(text.impact, [dim(text.impactOrder)], ...impact.slice(0, 5).map(({ id, hosts, usages }) => appRow(id, text.appsAndPlaces(hosts, usages), { share: usages / most })))]
      : []),
    ...(checks.length ? [section(text.checks, [], ...checks)] : []),
  ];
}

function renderDetail(node: GraphNode): Node[] {
  const { edges } = view!.graph;
  const incoming = edges.filter(({ to }) => to === node.id);
  const outgoing = edges.filter(({ from }) => from === node.id);
  const back = element('button', 'back', text.back);
  back.onclick = () => select(undefined);
  const roles = [...(node.exposes.length || node.isExternal ? ['remote'] : []), ...(outgoing.length ? ['host'] : [])];
  const broken = reasons([...incoming, ...outgoing]);
  const nodes: Node[] = [
    back,
    element('h2', '', appIcon(node, 'tile'), node.name),
    element('div', 'tags', ...roles.map((role) => element('span', `note ${role}`, role)), ...node.stack.map((label) => element('span', 'note', icon(label), label))),
    ...(node.isExternal ? [element('p', 'dim', text.externalDetail)] : []),
    ...(broken.length ? [element('section', 'broken', ...origin(node), ...broken)] : node.causedBy ? origin(node) : []),
  ];
  if (node.unreadable.length) {
    nodes.push(section(text.unreadable, [dim(text.unreadableDetail)], ...node.unreadable.map((code) => element('pre', '', code))));
  }

  if (incoming.length) {
    const most = Math.max(1, ...incoming.map(({ usages }) => usages?.length ?? 0));
    const rows = incoming
      .toSorted((a, b) => (b.usages?.length ?? 0) - (a.usages?.length ?? 0))
      .map(({ from, usages, breakages }) =>
        appRow(from, breakages.length ? text.usedAndBroken(usages?.length ?? 0, breakages.length) : !usages ? text.finding : usages.length ? text.places(usages.length) : text.configOnly, { share: (usages?.length ?? 0) / most, isBroken: breakages.length > 0 }));
    const indirect = indirectHosts(view!.graph, node.id);
    rows.push(...indirect.map(({ id, via }) => {
      const broken = nodeOf(via).causedBy?.includes(node.id) ? edges.find(({ from, to }) => from === id && to === via)!.breakages.length : 0;
      return appRow(id, `${text.indirect(nameOf(via))}${broken ? `, ${text.brokenPlaces(broken)}` : ''}`, { isBroken: broken > 0 });
    }));
    nodes.push(section(text.affectedApps, [element('span', 'note', text.items(incoming.filter(({ usages }) => usages?.length).length + indirect.length))], ...rows));
  }
  const isKnown = incoming.every((edge) => edge.usages);
  const usages = incoming.flatMap((edge) => (edge.usages ?? []).map((usage) => ({ app: edge.from, location: usage, expose: usage.expose, note: usage.checked === false ? text.notTyped : '' })));
  // 항목이 많으면 접어서 목록부터 훑어보게 한다.
  const shown = node.exposes.filter(({ key, changed }) => changed || usages.some(({ expose }) => expose === key));
  const isOpen = shown.length + outgoing.length <= 3;
  const exposes = shown.map(({ key, changed }) => {
    const used = usages.filter(({ expose }) => expose === key);
    return fold(key, [key || node.name, ...(changed ? [element('span', 'note changed', text.typeChanged)] : [])], used.length ? text.places(used.length) : text.noUsage, isOpen, ...files(used));
  });
  if (exposes.length) nodes.push(section(text.usageByExpose, [element('span', 'note', text.items(exposes.length))], ...exposes));
  const unused = node.exposes.filter((expose) => !shown.includes(expose)).map(({ key }) => key || node.name);
  if (unused.length) nodes.push(section(isKnown ? text.unusedExposes : text.findingUsages, [element('span', 'note', text.items(unused.length))], element('p', 'names', unused.join(', '))));
  const remotes = outgoing.map(({ from, to, usages: used }) =>
    fold(to, [appIcon(nodeOf(to)), nameOf(to)], !used ? text.finding : used.length ? text.places(used.length) : text.configOnly, isOpen, ...files((used ?? []).map((usage) => ({ app: from, location: usage, note: usage.expose })))));
  if (remotes.length) nodes.push(section(text.usedRemotes, [element('span', 'note', text.items(remotes.length))], ...remotes));
  return nodes;
}

const THEMES = {
  system: 'M3 5h18v11H3zM9 20h6M12 16v4',
  light: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  dark: 'M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z',
};
type Theme = keyof typeof THEMES;

function renderSettings() {
  const theme = (localStorage.getItem('theme') ?? 'system') as Theme;
  // 모든 색을 light-dark()로 정해 두어 이것만 바꾸면 된다. 비우면 시스템 설정을 따른다.
  document.documentElement.style.colorScheme = theme === 'system' ? '' : theme;
  document.documentElement.lang = language;
  const focused = document.activeElement?.id;
  const buttons = (Object.keys(THEMES) as Theme[]).map((name) => {
    const button = element('button', '');
    button.append(shape('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, shape('path', { d: THEMES[name] })));
    button.id = `theme-${name}`;
    button.title = text.themes[name];
    button.setAttribute('aria-label', text.themes[name]);
    button.setAttribute('aria-pressed', String(name === theme));
    button.onclick = () => {
      localStorage.setItem('theme', name);
      renderSettings();
    };
    return button;
  });
  const themes = element('div', 'themes', ...buttons);
  themes.role = 'group';
  themes.ariaLabel = text.theme;
  const languages = element('select', '', ...Object.entries(LANGUAGES).map(([code, name]) => new Option(name, code, false, code === language)));
  languages.id = 'language';
  languages.ariaLabel = text.language;
  languages.onchange = () => {
    language = languages.value as Language;
    text = page[language];
    localStorage.setItem('language', language);
    renderSettings();
    render();
  };
  settings.replaceChildren(themes, languages);
  if (focused) document.getElementById(focused)?.focus();
}
renderSettings();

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
events.onmessage = ({ data }) => {
  isConnected = true;
  receive(JSON.parse(data) as ViewState);
};
// 다시 실행하면 자동으로 이어진다.
events.onerror = () => {
  isConnected = false;
  if (view) receive({ ...view, busy: false, problems: [] });
};
