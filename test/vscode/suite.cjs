const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const vscode = require('vscode');

const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
const uri = (file) => vscode.Uri.file(join(root, file));

/** 기대한 값이 될 때까지 기다린다. */
async function until(name, read, expected) {
  const started = Date.now();
  let actual;
  while (Date.now() - started < 30_000) {
    actual = await read();
    try {
      assert.deepEqual(actual, expected);
      console.log(`ok - ${name} (${Date.now() - started}ms)`);
      return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(actual, expected, name);
}

const problems = () =>
  vscode.languages
    .getDiagnostics()
    .flatMap(([file, list]) =>
      list.filter((d) => d.source === 'Module Federation').map((d) => `${file.fsPath.slice(root.length + 1)}:${d.range.start.line + 1}`),
    )
    .sort();
const lenses = async (file) =>
  (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', uri(file)))
    .map((lens) => lens.command.title)
    .filter((title) => /사용|깨짐/.test(title));
const definitions = async (file, text) => {
  const document = await vscode.workspace.openTextDocument(uri(file));
  const position = document.positionAt(document.getText().indexOf(text) + 2);
  const found = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', uri(file), position);
  return found.map((d) => (d.targetUri ?? d.uri).fsPath.slice(root.length + 1)).filter((path) => path.startsWith('cart/'));
};
async function edit(file, from, to) {
  const document = await vscode.workspace.openTextDocument(uri(file));
  const change = new vscode.WorkspaceEdit();
  change.replace(uri(file), new vscode.Range(0, 0, document.lineCount, 0), document.getText().replaceAll(from, to));
  await vscode.workspace.applyEdit(change);
  await document.save();
}

exports.run = async () => {
  const button = 'cart/src/Button.tsx';
  await vscode.window.showTextDocument(uri(button));
  await until('사용처 수를 표시한다', () => lenses(button), ['2개 앱, 2곳에서 사용']);
  await until('import에서 remote 원본으로 이동한다', () => definitions('shell/src/remotes.ts', "'cart/Button'"), [button]);
  await until('alias가 다른 loadRemote에서도 이동한다', () => definitions('admin/src/price.ts', "'shop_cart/formatPrice');\n  return"), ['cart/src/formatPrice.ts']);
  assert.deepEqual(problems(), []);

  const internal = 'cart/src/types.ts';
  await edit(internal, 'price', 'amount');
  await until('expose가 아닌 파일을 고쳐도 그 파일에 깨진 곳을 표시한다', () => lenses(internal), ['$(error) cart 변경으로 1개 앱, 1곳 깨짐']);
  await edit(internal, 'amount', 'price');
  await until('되돌리면 표시가 사라진다', () => lenses(internal), []);
  await until('되돌리면 Problems도 비워진다', problems, []);

  await vscode.commands.executeCommand('mfContract.showGraph');
  await vscode.commands.executeCommand('mfContract.showGraph');
  const graphs = () => vscode.window.tabGroups.all.flatMap(({ tabs }) => tabs).filter((tab) => tab.input?.viewType?.endsWith('mfContract.graph')).length;
  await until('그래프는 하나만 연다', graphs, 1);

  await edit(button, 'label', 'text');
  await until('저장하면 깨진 host를 Problems에 표시한다', problems, ['admin/src/Cart.tsx:3', 'shell/src/Header.tsx:3']);
  await until('깨진 곳 수를 표시한다', () => lenses(button), ['2개 앱, 2곳에서 사용', '$(error) cart 변경으로 2개 앱, 2곳 깨짐']);

  await edit('shell/src/Header.tsx', 'label', 'text');
  await until('host를 고치면 그 항목만 사라진다', problems, ['admin/src/Cart.tsx:3']);

  // 에디터 밖에서 파일이 바뀌는 경우
  const config = join(root, 'cart/module-federation.config.ts');
  writeFileSync(config, readFileSync(config, 'utf8').replace("'./useCart'", "'./cart'"));
  await until('expose 삭제를 표시한다', problems, ['admin/src/Cart.tsx:3', 'shell/src/Total.tsx:2']);

  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, stdio: 'ignore' });
  git('commit', '-am', 'change');
  await until('커밋하면 새 기준과 비교한다', problems, []);

  await vscode.workspace.getConfiguration('mfContract').update('base', 'HEAD~1', vscode.ConfigurationTarget.Workspace);
  await until('기준 ref 설정을 따른다', problems, ['admin/src/Cart.tsx:3', 'shell/src/Total.tsx:2']);
};
