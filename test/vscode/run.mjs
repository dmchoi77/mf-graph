import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTests } from '@vscode/test-electron';

const project = join(import.meta.dirname, '../..');
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'mfc-')));
const workspace = join(temp, 'shop');
try {
  cpSync(join(project, 'fixtures/shop'), workspace, { recursive: true });
  symlinkSync(join(project, 'node_modules'), join(workspace, 'node_modules'));
  writeFileSync(join(workspace, '.gitignore'), 'node_modules\n');
  for (const args of [['init'], ['add', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-m', 'base']]) {
    execFileSync('git', args, { cwd: workspace, stdio: 'ignore' });
  }
  await runTests({
    vscodeExecutablePath: process.env.VSCODE_PATH,
    extensionDevelopmentPath: project,
    extensionTestsPath: join(import.meta.dirname, 'suite.cjs'),
    launchArgs: [workspace, '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', `--user-data-dir=${join(temp, 'user')}`],
  });
} finally {
  rmSync(temp, { recursive: true, force: true });
}
