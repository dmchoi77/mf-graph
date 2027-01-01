import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import type { Breakage, CheckerSettings, Location, Report } from './check.ts';
import { buildGraph, type Graph } from './graph.ts';
import type { ViewMessage, ViewState } from './webview.ts';
import type { AppIndex, Request, Response } from './worker.ts';

const SOURCE = '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,json,vue,svelte,astro,gts,gjs}';
const IGNORED = /\/(node_modules|dist|@mf-types|\.[^/]+)\//;
const LANGUAGES = ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'].map((language) => ({ language, scheme: 'file' }));

let output: vscode.OutputChannel;
let status: vscode.StatusBarItem;
let lensChanged: vscode.EventEmitter<void>;
let panel: vscode.WebviewPanel | undefined;
const sessions = new Map<string, Session>();

export function activate(context: vscode.ExtensionContext) {
  output = vscode.window.createOutputChannel('Module Federation Contract');
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  status.command = 'mfContract.showGraph';
  lensChanged = new vscode.EventEmitter();
  const worker = join(context.extensionPath, 'dist/worker.cjs');
  const restart = () => {
    disposeSessions();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme === 'file') sessions.set(folder.uri.toString(), new Session(folder, worker));
    }
    renderStatus();
  };
  context.subscriptions.push(
    output,
    status,
    lensChanged,
    { dispose: disposeSessions },
    vscode.commands.registerCommand('mfContract.recheck', restart),
    vscode.commands.registerCommand('mfContract.showGraph', () => showGraph(context.extensionUri)),
    { dispose: () => panel?.dispose() },
    vscode.workspace.onDidChangeWorkspaceFolders(restart),
    vscode.workspace.onDidChangeConfiguration((event) => event.affectsConfiguration('mfContract') && restart()),
    vscode.window.onDidChangeActiveTextEditor((editor) => editor && sessionOf(editor.document.uri)?.open(editor.document.uri)),
    vscode.languages.registerCodeLensProvider(LANGUAGES, {
      onDidChangeCodeLenses: lensChanged.event,
      provideCodeLenses: (document) => sessionOf(document.uri)?.lenses(document.uri),
    }),
    vscode.languages.registerDefinitionProvider(LANGUAGES, {
      provideDefinition: (document, position) => sessionOf(document.uri)?.definition(document, position),
    }),
  );
  restart();
}

function disposeSessions() {
  for (const session of sessions.values()) session.dispose();
  sessions.clear();
}

function showGraph(extension: vscode.Uri) {
  if (panel) return panel.reveal();
  const dist = vscode.Uri.joinPath(extension, 'dist');
  panel = vscode.window.createWebviewPanel('mfContract.graph', 'Module Federation', vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [dist] });
  panel.onDidDispose(() => (panel = undefined));
  panel.webview.onDidReceiveMessage((message: ViewMessage) => {
    if (message.type === 'ready') return renderGraph();
    // 그래프를 가리지 않도록 옆에 연다.
    void vscode.window.showTextDocument(vscode.Uri.file(message.place.file), { selection: toRange(message.place), viewColumn: vscode.ViewColumn.Beside });
  });
  const asset = (name: string) => panel!.webview.asWebviewUri(vscode.Uri.joinPath(dist, name));
  const nonce = randomBytes(16).toString('base64');
  panel.webview.html = `<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}'">
  <link rel="stylesheet" href="${asset('webview.css')}">
</head>
<body>
  <div id="summary" role="status"></div>
  <div id="scroll"><div id="graph"></div></div>
  <section id="detail"></section>
  <script nonce="${nonce}" src="${asset('webview.js')}"></script>
</body>
</html>`;
}

function renderGraph() {
  const all = [...sessions.values()];
  const graphs = all.map((session) => session.graph());
  const state: ViewState = {
    graph: { nodes: graphs.flatMap(({ nodes }) => nodes), edges: graphs.flatMap(({ edges }) => edges) },
    base: [...new Set(all.map(({ base }) => base))].join(', '),
    busy: all.some(({ busy }) => busy),
    problems: [...new Set(all.flatMap(({ problems }) => problems))],
  };
  void panel?.webview.postMessage(state);
}

function sessionOf(uri: vscode.Uri): Session | undefined {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  return folder && sessions.get(folder.uri.toString());
}

/** workspace 폴더 하나와 그 폴더를 검사하는 프로세스 */
class Session {
  readonly reports = new Map<string, Report>();
  busy = true;
  problems: string[] = [];
  readonly base: string;
  #folder: string;
  #root: string;
  #apps: AppIndex[] = [];
  #worker: ChildProcess;
  #diagnostics = vscode.languages.createDiagnosticCollection('mf-contract');
  #watchers: vscode.FileSystemWatcher[];
  #changed = new Set<string>();
  #structural = false;
  #timer: NodeJS.Timeout | undefined;

  constructor(folder: vscode.WorkspaceFolder, workerPath: string) {
    this.#folder = folder.uri.fsPath;
    this.#root = realpathSync(this.#folder);
    const config = vscode.workspace.getConfiguration('mfContract', folder.uri);
    const settings: CheckerSettings = {
      remoteAlias: config.get<string>('remoteAlias') || undefined,
      customConditions: config.get<string[]>('customConditions'),
    };
    this.base = config.get('base', 'HEAD');
    this.#worker = fork(workerPath, [this.#root, this.base, JSON.stringify(settings)], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      execArgv: ['--max-old-space-size=4096'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    this.#worker.stderr!.on('data', (data) => output.append(String(data)));
    this.#worker.on('message', (message) => this.#receive(message as Response));
    this.#worker.on('exit', (code) => this.#stopped(`검사 프로세스가 종료됨(${code}). '다시 검사' 명령으로 재시작하세요.`));
    this.#worker.on('error', (error) => this.#stopped(error.message));

    const source = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, SOURCE));
    const head = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '.git/logs/HEAD'));
    for (const event of ['onDidChange', 'onDidCreate', 'onDidDelete'] as const) {
      source[event]((uri) => this.#fileChanged(uri, event !== 'onDidChange'));
      head[event](() => this.#send({ type: 'change' })); // 커밋·브랜치 전환
    }
    this.#watchers = [source, head];

    this.#send({ type: 'change' });
    const active = vscode.window.activeTextEditor?.document.uri;
    if (active && vscode.workspace.getWorkspaceFolder(active) === folder) this.open(active);
  }

  dispose() {
    clearTimeout(this.#timer);
    this.#worker.removeAllListeners('exit').kill();
    this.#diagnostics.dispose();
    for (const watcher of this.#watchers) watcher.dispose();
  }

  open(uri: vscode.Uri) {
    this.#send({ type: 'open', file: this.#toFile(uri) });
  }

  /** 경로를 실제로 열 수 있는 것으로 바꾼 그래프 */
  graph(): Graph {
    const { nodes, edges } = buildGraph(this.#apps, this.reports);
    const path = (file: string) => this.#toUri(file).fsPath;
    const local = <T extends Location>(places: T[]) => places.map((place) => ({ ...place, file: path(place.file) }));
    return {
      nodes: nodes.map((node) => ({ ...node, id: path(node.id) })),
      edges: edges.map((edge) => ({ from: path(edge.from), to: path(edge.to), usages: edge.usages && local(edge.usages), breakages: local(edge.breakages) })),
    };
  }

  lenses(uri: vscode.Uri): vscode.CodeLens[] {
    const file = this.#toFile(uri);
    const top = new vscode.Range(0, 0, 0, 0);
    return [...this.reports.values()].flatMap((report) => {
      const exposes = report.exposes.filter((expose) => expose.source === file);
      const edit = report.edits.find((candidate) => candidate.file === file);
      const lenses: vscode.CodeLens[] = [];
      const show = (title: string, places: Location[], range = top) =>
        lenses.push(new vscode.CodeLens(range, {
          title,
          command: places.length ? 'editor.action.showReferences' : '',
          arguments: [uri, range.start, places.map((place) => new vscode.Location(this.#toUri(place.file), toRange(place)))],
        }));
      const keys = new Set(exposes.map(({ key }) => key));
      const used = report.hosts
        .map((host) => host.usages.filter(({ expose }) => keys.has(expose)))
        .filter((usages) => usages.length);
      const usages = used.flat();
      const unchecked = usages.filter(({ checked }) => checked === false).length;
      if (exposes.length) {
        show(
          usages.length
            ? `${used.length}개 앱, ${usages.length}곳에서 사용${unchecked ? ` (${unchecked}곳은 타입 검사 불가)` : ''}`
            : '다른 앱에서 사용하지 않음',
          usages,
        );
      }
      const broken = report.hosts.filter(({ breakages }) => breakages.length);
      const places = broken.flatMap(({ breakages }) => breakages);
      if (places.length && (edit || exposes.some(({ changed }) => changed))) {
        const range = edit && new vscode.Range(edit.line - 1, 0, edit.line - 1, 0);
        show(`$(error) ${report.remote} 변경으로 ${broken.length}개 앱, ${places.length}곳 깨짐`, places, range);
      }
      return lenses;
    });
  }

  definition(document: vscode.TextDocument, position: vscode.Position): vscode.LocationLink[] | undefined {
    const file = this.#toFile(document.uri);
    const app = this.#apps.filter(({ dir }) => file.startsWith(`${dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0];
    const range = document.getWordRangeAtPosition(position, /(['"`])[^'"`\s]+\1/);
    if (!app || !range) return undefined;
    const specifier = document.getText(range).slice(1, -1);
    for (const { alias, dir } of app.remotes) {
      if (specifier !== alias && !specifier.startsWith(`${alias}/`)) continue;
      const expose = this.reports.get(dir)?.exposes.find(({ key }) => key === specifier.slice(alias.length + 1));
      if (!expose) continue;
      const targetUri = this.#toUri(expose.source);
      return [{ originSelectionRange: range, targetUri, targetRange: new vscode.Range(0, 0, 0, 0) }];
    }
    return undefined;
  }

  #fileChanged(uri: vscode.Uri, structural: boolean) {
    const file = this.#toFile(uri);
    if (IGNORED.test(file.slice(this.#root.length))) return;
    this.#changed.add(file);
    this.#structural ||= structural;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#send({ type: 'change', files: [...this.#changed], structural: this.#structural });
      this.#changed.clear();
      this.#structural = false;
    }, 150);
  }

  #receive(message: Response) {
    if (message.type === 'apps') {
      this.#apps = message.apps;
      for (const dir of this.reports.keys()) if (!message.remotes.includes(dir)) this.reports.delete(dir);
    } else if (message.type === 'report') {
      this.reports.set(message.report.dir, message.report);
    } else {
      this.busy = message.busy;
      this.problems = message.problems;
      for (const problem of message.problems) output.appendLine(problem);
    }
    this.#renderDiagnostics();
    lensChanged.fire();
    renderStatus();
  }

  #renderDiagnostics() {
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const report of this.reports.values()) {
      const related = report.exposes
        .filter(({ changed }) => changed)
        .map(({ key, source }) => new vscode.DiagnosticRelatedInformation(
          new vscode.Location(this.#toUri(source), new vscode.Position(0, 0)), `공개 타입이 바뀐 ${report.remote}/${key}`,
        ));
      for (const breakage of report.hosts.flatMap((host) => host.breakages)) {
        const diagnostic = toDiagnostic(breakage);
        diagnostic.relatedInformation = related;
        byFile.set(breakage.file, [...(byFile.get(breakage.file) ?? []), diagnostic]);
      }
    }
    this.#diagnostics.clear();
    for (const [file, diagnostics] of byFile) this.#diagnostics.set(this.#toUri(file), diagnostics);
  }

  #stopped(reason: string) {
    this.busy = false;
    this.problems = [reason];
    output.appendLine(reason);
    renderStatus();
  }

  #send(request: Request) {
    if (this.#worker.connected) this.#worker.send(request);
  }

  // 검사기는 심볼릭 링크를 푼 경로를 쓴다.
  #toFile = (uri: vscode.Uri) => (uri.fsPath.startsWith(this.#folder) ? this.#root + uri.fsPath.slice(this.#folder.length) : uri.fsPath);
  #toUri = (file: string) => vscode.Uri.file(file.startsWith(`${this.#root}/`) ? this.#folder + file.slice(this.#root.length) : file);
}

const toRange = (place: Location) => new vscode.Range(place.line - 1, place.column - 1, place.endLine - 1, place.endColumn - 1);

function toDiagnostic(breakage: Breakage): vscode.Diagnostic {
  const diagnostic = new vscode.Diagnostic(toRange(breakage), breakage.message, vscode.DiagnosticSeverity.Error);
  diagnostic.source = 'Module Federation';
  return diagnostic;
}

function renderStatus() {
  renderGraph();
  const all = [...sessions.values()];
  const reports = all.flatMap((session) => [...session.reports.values()]);
  const broken = reports.flatMap((report) => report.hosts).reduce((sum, host) => sum + host.breakages.length, 0);
  const notes = [...new Set([...all.flatMap((session) => session.problems), ...reports.flatMap((report) => report.warnings)])];
  const icon = all.some((session) => session.busy) ? '$(sync~spin)' : broken ? '$(error)' : all.some((session) => session.problems.length) ? '$(warning)' : '$(check)';
  status.text = `${icon} MF ${broken ? `${broken}곳 깨짐` : ''}`.trimEnd();
  status.tooltip = ['Module Federation 계약 검사', ...notes].join('\n');
  if (reports.length || all.some((session) => session.problems.length)) status.show();
  else status.hide();
}
