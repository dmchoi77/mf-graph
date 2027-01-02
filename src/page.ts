import type { Location } from './check.ts';
import { indirectHosts, layout, overview, rowsOf, search, verdict, type Graph, type GraphEdge, type GraphNode } from './graph.ts';
import { LANGUAGES, page, pickLanguage, type Language } from './i18n.ts';
import { ICONS } from './icons.ts';
import type { Problem } from './worker.ts';

/** What the local server sends to the page. Paths are actual paths on this computer. */
export interface ViewState {
  graph: Graph;
  base: string;
  busy: boolean;
  problems: Problem[];
  /** URL scheme used to open code */
  editor: string;
}

const TOP = 28;
/** Left and right padding of #scroll */
const PADDING = 24;
const ROW = 70;
const NODE_HEIGHT = 58;
const MIN_GAP = 96;
const MAX_GAP = 320;
/** A press becomes a drag after moving this far. */
const DRAG_START = 4;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2;
/** Below this zoom only names are shown, in a larger size. */
const FAR_ZOOM = 0.6;

const [summary, settings, tools, graphBox, detail] = ['summary', 'settings', 'tools', 'graph', 'detail'].map((id) => document.getElementById(id)!) as [HTMLElement, HTMLElement, HTMLElement, HTMLElement, HTMLElement];
const scrollBox = graphBox.parentElement!;
/** Whether the graph scrolls on its own next to the details. Otherwise the whole page scrolls. */
const isWide = matchMedia('(min-width: 1150px)');
let view: ViewState | undefined;
let isConnected = true;
let language: Language = pickLanguage([localStorage.getItem('language') ?? '', ...navigator.languages]);
let text = page[language];
let selected = sessionStorage.getItem('selected') ?? undefined;
let hovered: string | undefined;
let isDragging = false;
let zoom = Number(sessionStorage.getItem('zoom')) || 1;
/** How far the graph was dragged past what can be scrolled */
let pan = { x: 0, y: 0 };
/** Apps that match the search. undefined if nothing is being searched. */
let found: Set<string> | undefined;

interface Point { x: number; y: number }
/** How far nodes were dragged. Relative to the automatic layout, so it survives changes to the window size or the set of apps. */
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
/** The logo for 'React 19', or initials if there is none. */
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
  // Scroll to an app selected in the overview or the details if it is outside the visible graph. On a narrow screen that would leave the details.
  if (id && isWide.matches) reveal(id);
}
function reveal(id: string) {
  const node = graphBox.querySelector(`.node[data-id="${CSS.escape(id)}"]`)!;
  const [inner, outer] = [node.getBoundingClientRect(), scrollBox.getBoundingClientRect()];
  // Scrolling cannot reach an app that was dragged out at the top or the left.
  if (inner.left < outer.left || inner.top < outer.top) {
    pan = { x: 0, y: 0 };
    fitCanvas();
  }
  node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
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
  found = searchBox.value.trim() ? search(view.graph, searchBox.value) : undefined;
  renderSummary(broken);
  renderGraph();
  renderTools();
  const node = nodes.find(({ id }) => id === selected);
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.diff : undefined;
  detail.replaceChildren(...(node ? renderDetail(node) : nodes.length ? renderOverview() : []));
  for (const code of detail.querySelectorAll<HTMLElement>('.diff')) {
    code.scrollTop = scrolled.get(code.dataset.diff!) ?? 0;
    if (code.dataset.diff === focused) code.focus({ preventScroll: true });
  }
}

function renderSummary(broken: GraphEdge[]) {
  const { graph, base, busy, problems } = view!;
  const remotes = [...new Set(broken.flatMap(({ to }) => nodeOf(to).causedBy ?? [to]))];
  const cause = remotes.length === 1 ? nameOf(remotes[0]!) : text.remotes(remotes.length);
  const apps = new Set(broken.map(({ from }) => from)).size;
  const result = verdict(graph);
  const issues = sum(broken, ({ breakages }) => breakages.length);
  const title = broken.length
    ? text.broken(cause, apps, issues)
    : graph.nodes.length ? (busy ? text.checking : text[result]) : busy ? text.findingConfig : text.noConfig;
  document.title = issues ? `(${issues}) mf-graph` : 'mf-graph';
  const status = element('span', `status ${busy ? 'busy' : broken.length ? 'broken' : result === 'incomplete' || result === 'noUses' ? 'incomplete' : result === 'noBreakage' && isConnected && !problems.length ? 'ok' : ''}`);
  // The page is redrawn often during a check, so keep the spinner from starting over.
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
          element('span', 'dim', `${busy ? (broken.length ? text.stillChecking : '') : result === 'incomplete' && !broken.length && graph.edges.length ? text.restIsFine : ''}${text.comparedWith(base)}`),
          ...(graph.nodes.some(({ id }) => offsets[id]) ? [reset] : []),
          element('div', 'legend dim', legend('', text.legendUsed), legend('broken', text.legendBroken)),
        ]
      : []),
    ...[...problems.map(text.problem), ...(isConnected ? [] : [text.disconnected])].map((problem) => element('p', 'problem', problem)),
  );
}

/** The one fact that should stand out most on a node */
function describe({ id, exposes, isExternal, unreadable, computedLoads }: GraphNode): string {
  const { edges } = view!.graph;
  const incoming = edges.filter(({ to }) => to === id);
  const broken = sum(incoming, ({ breakages }) => breakages.length);
  if (broken) return text.brokenPlaces(broken);
  const changed = exposes.filter((expose) => expose.changed).length;
  if (changed) return text.typesChanged(changed);
  if (!exposes.length && !isExternal && !incoming.length) {
    const remotes = edges.filter(({ from }) => from === id).length;
    return !remotes && (unreadable.length || computedLoads.length) ? text.unknownRemotes : text.remotes(remotes);
  }
  const used = sum(incoming, ({ usages }) => usages?.length ?? 0);
  return used ? text.usedPlaces(used) : incoming.every(({ usages }) => usages) ? text.noUsage : text.finding;
}

function renderGraph() {
  const { nodes, edges } = view!.graph;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.id : undefined;
  const columns = layout(view!.graph);
  const gaps = Math.max(columns.length - 1, 1);
  // Zooming out makes room for wider apps. Zooming in keeps the layout and scrolls.
  const available = (scrollBox.clientWidth - 2 * PADDING) / Math.min(zoom, 1);
  nodeWidth = Math.max(110, Math.min(330, Math.floor((available - gaps * MIN_GAP) / Math.max(columns.length, 1))));
  const gap = Math.max(MIN_GAP, Math.min(MAX_GAP, (available - columns.length * nodeWidth) / gaps));
  const left = Math.max(0, (available - columns.length * nodeWidth - (columns.length - 1) * gap) / 2);
  const rows = rowsOf(columns, view!.graph);
  graphBox.classList.toggle('compact', nodeWidth < 190);
  graphBox.classList.toggle('far', zoom < FAR_ZOOM);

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
      'button', ['node', isExternal && 'external', count ? 'broken' : exposes.some(({ changed }) => changed) && 'changed', id === selected ? 'selected' : (selected ? !near.has(id) : found && !found.has(id)) && 'faded'].filter(Boolean).join(' '),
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

/** It is not possible to scroll past the left and top edges, so keep nodes inside them. */
const inside = ({ x, y }: Point): Point => ({ x: Math.max(0, x), y: Math.max(TOP, y) });

/** Makes it possible to scroll to nodes that were moved. */
function fitCanvas() {
  const points = [...positions.values()];
  const width = Math.max((scrollBox.clientWidth - 2 * PADDING) / Math.max(zoom, 1), ...points.map(({ x }) => x + nodeWidth));
  const height = Math.max(0, ...points.map(({ y }) => y + NODE_HEIGHT));
  // A transform does not change the space the graph takes up, so the margins do.
  Object.assign(graphBox.style, {
    width: `${width}px`, height: `${height}px`, transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`, marginRight: `${width * (zoom - 1)}px`, marginBottom: `${height * (zoom - 1)}px`,
  });
  scrollBox.style.backgroundPosition = `${pan.x}px ${pan.y}px`;
}

/** Zooms while keeping the point at x and y of the window in place, or the middle of the visible graph if omitted. */
function setZoom(next: number, x?: number, y?: number) {
  if (!view || isDragging) return;
  const box = scrollBox.getBoundingClientRect();
  const [anchorX, anchorY] = [x ?? box.left + box.width / 2, y ?? box.top + box.height / 2];
  const before = graphBox.getBoundingClientRect();
  const point = { x: (anchorX - before.left) / zoom, y: (anchorY - before.top) / zoom };
  zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
  sessionStorage.setItem('zoom', String(zoom));
  renderGraph();
  renderTools();
  const after = graphBox.getBoundingClientRect();
  scrollBox.scrollLeft += after.left + point.x * zoom - anchorX;
  scrollBox.scrollTop += after.top + point.y * zoom - anchorY;
  // On a narrow screen the page scrolls instead of the graph.
  if (!isWide.matches) window.scrollBy(0, after.top + point.y * zoom - anchorY);
}

/** Moves the view by dragging the background. What cannot be scrolled moves the graph itself, so this also works when everything fits. */
function startPan(event: PointerEvent) {
  const box = scrollBox.getBoundingClientRect();
  const isScrollbar = event.clientX >= box.left + scrollBox.clientWidth || event.clientY >= box.top + scrollBox.clientHeight;
  if (event.button !== 0 || event.pointerType === 'touch' || isScrollbar || (event.target as Element).closest('.node')) return;
  let [x, y] = [event.clientX, event.clientY];
  scrollBox.setPointerCapture(event.pointerId);
  scrollBox.classList.add('panning');
  scrollBox.onpointermove = ({ clientX, clientY }) => {
    // First undo an earlier move of the graph, then scroll, and move the graph by what is left.
    const move = (by: number, moved: number, limit: number, scroll: (by: number) => number) => {
      const undone = moved * by < 0 ? Math.sign(by) * Math.min(Math.abs(by), Math.abs(moved)) : 0;
      const rest = by - undone - scroll(by - undone);
      return Math.max(-limit, Math.min(limit, moved + undone + rest));
    };
    const next = {
      x: move(clientX - x, pan.x, box.width / 2, (by) => {
        const before = scrollBox.scrollLeft;
        scrollBox.scrollLeft -= by;
        return before - scrollBox.scrollLeft;
      }),
      y: move(clientY - y, pan.y, isWide.matches ? box.height / 2 : 0, (by) => {
        const before = scrollBox.scrollTop + window.scrollY;
        scrollBox.scrollTop -= by;
        if (!isWide.matches) window.scrollBy(0, -by);
        return before - scrollBox.scrollTop - window.scrollY;
      }),
    };
    [x, y] = [clientX, clientY];
    if (next.x === pan.x && next.y === pan.y) return;
    pan = next;
    fitCanvas();
  };
  scrollBox.onlostpointercapture = () => {
    scrollBox.onpointermove = scrollBox.onlostpointercapture = null;
    scrollBox.classList.remove('panning');
  };
}

/** Zooms out until every app is visible. Never zooms in past 100%. */
function fitAll() {
  pan = { x: 0, y: 0 };
  const columns = layout(view!.graph).length;
  const style = getComputedStyle(scrollBox);
  const height = Math.min(scrollBox.clientHeight, innerHeight) - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  const needed = Math.max(...[...positions.values()].map(({ y }) => y + NODE_HEIGHT));
  setZoom(Math.min(1, height / needed, (scrollBox.clientWidth - 2 * PADDING) / (columns * 190 + (columns - 1) * MIN_GAP)));
  scrollBox.scrollTo(0, 0);
}

function startDrag(event: PointerEvent, button: HTMLElement, id: string) {
  // Touch is for scrolling the page.
  if (event.button !== 0 || event.pointerType === 'touch') return;
  const start = positions.get(id)!;
  const origin = graphBox.getBoundingClientRect();
  const grab = { x: (event.clientX - origin.left) / zoom - start.x, y: (event.clientY - origin.top) / zoom - start.y };
  button.setPointerCapture(event.pointerId);
  button.onpointermove = ({ clientX, clientY }) => {
    const { left, top } = graphBox.getBoundingClientRect();
    const point = inside({ x: (clientX - left) / zoom - grab.x, y: (clientY - top) / zoom - grab.y });
    if (!isDragging && Math.hypot(point.x - start.x, point.y - start.y) * zoom < DRAG_START) return;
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
    // Finish after the click that follows, so that it is not handled as a press. Changes that arrived during the drag are drawn then too.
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
  const isFaded = (edge: GraphEdge) => (active ? !isRelated(edge) : found && !found.has(edge.from) && !found.has(edge.to));
  const marks: HTMLElement[] = [];
  // Draw broken lines and the lines of the selected app last so that other lines do not cover them.
  const order = (edge: GraphEdge) => Number(edge.breakages.length > 0) * 2 + Number(isRelated(edge));
  const groups = edges.toSorted((a, b) => order(a) - order(b)).map((edge, index) => {
    const from = positions.get(edge.from)!;
    const to = positions.get(edge.to)!;
    // If two apps use each other as remotes, move the lines apart vertically so that the numbers do not overlap either.
    const back = to.x < from.x || (to.x === from.x && edge.to < edge.from);
    const mutual = edges.some((other) => other.from === edge.to && other.to === edge.from);
    const shift = mutual ? (back ? 11 : -11) : 0;
    // Connect the facing sides, or the bottom and the top if one is above the other.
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
    // 1.5px for 1 use, 3.3px for 10
    const width = Math.min(4.5, 1.5 + 0.6 * Math.sqrt(Math.max(0, (edge.usages?.length ?? 1) - 1)));
    const line = shape('path', { d, 'stroke-width': related ? Math.max(2.5, width) : width, ...(isBroken ? {} : { stroke: `url(#edge-${index})` }) });
    return shape(
      'g', { class: [isBroken && 'broken', related ? 'related' : isFaded(edge) && 'faded'].filter(Boolean).join(' ') },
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

/** Groups locations in the same file. */
function files(places: { app: string; location: Location; note?: string }[]) {
  return [...groupBy(places, ({ location, note }) => `${location.file}\0${note ?? ''}`).values()].map((group) => {
    const { app, location, note } = group[0]!;
    // Do not repeat the app name for files of the selected app.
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

/** How far each diff was scrolled. Kept across the redraws on every save, like what is expanded. */
const scrolled = new Map<string, number>();

/** What changed in the public types of an expose, one block per file */
function diffs({ id, changes = [] }: GraphNode, key: string) {
  // Files outside the app are shown from the folder they share with it.
  const shorten = (file: string) => {
    const [app, path] = [id.split('/'), file.split('/')];
    return path.slice(path.findIndex((part, index) => part !== app[index])).join('/');
  };
  return changes.filter(({ exposes }) => exposes.includes(key)).map(({ file, movedFrom, isDeleted, lines }) => {
    const code = element('pre', 'diff', ...lines.map((line) => element('span', { '+': 'added', '-': 'removed', ' ': '' }[line[0] ?? ''] ?? 'gap', line || '⋯')));
    code.tabIndex = 0;
    code.ariaLabel = text.typeChanged;
    const place = (code.dataset.diff = [id, key, file].join('\0'));
    code.onscroll = () => scrolled.set(place, code.scrollTop);
    const note = isDeleted ? text.deleted : movedFrom && text.movedFrom(shorten(movedFrom));
    return element(
      'div', 'change',
      isDeleted ? element('span', 'place', shorten(file)) : openLink({ file, line: 1, column: 1 }, 'place', shorten(file)),
      ...(note ? [element('span', 'note', note)] : []),
      ...(lines.length ? [code] : []),
    );
  });
}

function reasons(edges: readonly GraphEdge[]) {
  const breakages = edges.flatMap((edge) => edge.breakages.map((breakage) => ({ app: edge.from, location: breakage, reason: text.cause(breakage.cause) })));
  return [...groupBy(breakages, ({ reason }) => reason)].map(([reason, places]) => element('div', 'reason', element('h4', '', reason), ...files(places)));
}

/** When not this app but a remote it uses has changed */
const origin = ({ causedBy }: GraphNode) => (causedBy ? [element('p', 'dim', text.causedBy(causedBy.map(nameOf).join(', ')))] : []);

const dim = (label: string) => element('span', 'dim', label);
const section = (title: string, tags: Node[], ...children: Node[]) => element('section', '', element('h3', '', title, ...tags), ...children);

/** What is expanded and collapsed. Kept across the redraws on every save. */
const opened = new Map<string, boolean>();
/** A row that shows a name and a count, and expands to show the files */
function fold(id: string, title: (Node | string)[], count: string, isOpen: boolean, ...children: Node[]) {
  const box = element('details', '', element('summary', '', element('span', 'name', ...title), element('span', 'note-text', count)), ...children);
  const key = `${selected}\0${id}`;
  box.open = opened.get(key) ?? isOpen;
  box.ontoggle = () => opened.set(key, box.open);
  return box;
}

/** A row that selects an app when clicked. With share, it draws a bar of that proportion. */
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

/** When no app is selected: what needs attention, most important first */
function renderOverview(): Node[] {
  const { graph, busy } = view!;
  const { changed, impact, unused } = overview(graph);
  const broken = [...groupBy(graph.edges.filter(({ breakages }) => breakages.length), ({ to }) => to)];
  const idle = graph.edges.filter(({ usages }) => usages && !usages.length);
  const external = graph.nodes.filter(({ isExternal }) => isExternal);
  const unreadable = graph.nodes.filter((node) => node.unreadable.length);
  const computed = graph.nodes.filter((node) => node.computedLoads.length);
  const unchecked = [...new Set(graph.nodes.flatMap((node) => node.unchecked ?? []))];
  const most = impact[0]?.usages ?? 1;
  const check = (title: string, hint: string, rows: Node[]) => (rows.length ? [element('div', 'check', element('h4', '', title), ...(hint ? [element('p', 'dim', hint)] : []), ...rows)] : []);
  const checks = [
    ...check(text.unchecked, '', unchecked.map((reason) => element('p', '', reason))),
    ...check(text.unreadable, text.unreadableHint, unreadable.map(({ id, unreadable: texts }) => appRow(id, text.items(texts.length)))),
    ...check(text.computedLoads, text.unreadableHint, computed.map(({ id, computedLoads }) => appRow(id, text.places(computedLoads.length)))),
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
  const roles = [...(node.exposes.length || node.isExternal || incoming.length ? ['remote'] : []), ...(outgoing.length ? ['host'] : [])];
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
  if (node.computedLoads.length) {
    nodes.push(section(text.computedLoads, [dim(text.computedLoad)], ...files(node.computedLoads.map((location) => ({ app: node.id, location })))));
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
  // If there are many items, collapse them so that the list can be scanned first.
  const shown = node.exposes.filter(({ key, changed }) => changed || usages.some(({ expose }) => expose === key));
  const isOpen = shown.length + outgoing.length <= 3;
  const exposes = shown.map(({ key, changed }) => {
    const used = usages.filter(({ expose }) => expose === key);
    return fold(key, [key || node.name, ...(changed ? [element('span', 'note changed', text.typeChanged)] : [])], used.length ? text.places(used.length) : text.noUsage, isOpen, ...diffs(node, key), ...files(used));
  });
  if (exposes.length) nodes.push(section(text.usageByExpose, [element('span', 'note', text.items(exposes.length))], ...exposes));
  const unused = node.exposes.filter((expose) => !shown.includes(expose)).map(({ key }) => key || node.name);
  if (unused.length) nodes.push(section(isKnown ? text.unusedExposes : text.findingUsages, [element('span', 'note', text.items(unused.length))], element('p', 'names', unused.join(', '))));
  const remotes = outgoing.map(({ from, to, usages: used }) =>
    fold(to, [appIcon(nodeOf(to)), nameOf(to)], !used ? text.finding : used.length ? text.places(used.length) : text.configOnly, isOpen, ...files((used ?? []).map((usage) => ({ app: from, location: usage, note: usage.expose })))));
  if (remotes.length) nodes.push(section(text.usedRemotes, [element('span', 'note', text.items(remotes.length))], ...remotes));
  return nodes;
}

const searchBox = element('input');
searchBox.type = 'search';
searchBox.spellcheck = false;
searchBox.oninput = () => {
  if (selected) select(undefined);
  else render();
  const [first] = matches();
  if (first) reveal(first);
};
searchBox.onkeydown = (event) => {
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    searchBox.value = '';
    searchBox.blur();
    render();
  } else if (event.key === 'Enter') {
    const ids = matches();
    if (!ids.length) return;
    const id = ids.at((ids.indexOf(selected ?? '') + (event.shiftKey ? -1 : 1)) % ids.length)!;
    select(id);
    reveal(id);
  }
};
/** Apps that match the search, from the top of the left column */
const matches = () => [...(found ?? [])].sort((a, b) => positions.get(a)!.x - positions.get(b)!.x || positions.get(a)!.y - positions.get(b)!.y);

const count = element('span', 'dim');
count.role = 'status';
const tool = (path: string, onclick: () => void) => {
  const button = element('button');
  button.append(shape('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, shape('path', { d: path })));
  button.onclick = onclick;
  return button;
};
const zoomOut = tool('M5 12h14', () => setZoom(zoom / 1.25));
const zoomIn = tool('M5 12h14M12 5v14', () => setZoom(zoom * 1.25));
const zoomFit = tool('M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5', fitAll);
const zoomReset = element('button', 'percent');
zoomReset.onclick = () => setZoom(1);
tools.append(searchBox, count, element('span', 'zoom', zoomOut, zoomReset, zoomIn, zoomFit));

function renderTools() {
  tools.hidden = !view?.graph.nodes.length;
  searchBox.placeholder = searchBox.ariaLabel = text.search;
  searchBox.title = `${text.search} (/)`;
  const index = matches().indexOf(selected ?? '');
  count.textContent = found ? (index < 0 ? text.items(found.size) : `${index + 1}/${found.size}`) : '';
  zoomReset.textContent = `${Math.round(zoom * 100)}%`;
  for (const [button, label] of [[zoomOut, text.zoomOut], [zoomReset, text.zoomReset], [zoomIn, text.zoomIn], [zoomFit, text.zoomFit]] as const) button.title = button.ariaLabel = label;
  zoomOut.disabled = zoom <= MIN_ZOOM;
  zoomIn.disabled = zoom >= MAX_ZOOM;
}

const THEMES = {
  system: 'M3 5h18v11H3zM9 20h6M12 16v4',
  light: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  dark: 'M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z',
};
type Theme = keyof typeof THEMES;

function renderSettings() {
  const theme = (localStorage.getItem('theme') ?? 'system') as Theme;
  // Every color is defined with light-dark(), so this is all that has to change. Empty follows the system setting.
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
scrollBox.onpointerdown = startPan;
// A pinch on a trackpad arrives as a wheel event with ctrlKey.
scrollBox.addEventListener('wheel', (event) => {
  if (!event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  // Scrolling moves much further than a pinch. One notch of a wheel zooms by about 20%.
  const step = event.deltaY / (event.ctrlKey ? 100 : 300);
  setZoom(zoom * Math.exp(-Math.max(-0.2, Math.min(0.2, step))), event.clientX, event.clientY);
}, { passive: false });
document.addEventListener('keydown', (event) => {
  if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || event.target === searchBox || tools.hidden) return;
  event.preventDefault();
  searchBox.select();
});
new ResizeObserver(() => view && !isDragging && renderGraph()).observe(scrollBox);
const events = new EventSource('/events');
events.onmessage = ({ data }) => {
  isConnected = true;
  receive(JSON.parse(data) as ViewState);
};
// Reconnects by itself when the command is run again.
events.onerror = () => {
  isConnected = false;
  if (view) receive({ ...view, busy: false, problems: [] });
};
