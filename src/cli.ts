import { realpathSync } from 'node:fs';
import { relative } from 'node:path';
import { parseArgs } from 'node:util';
import { checkRemote, type Location } from './check.ts';
import { gitBase } from './git.ts';

const { positionals, values } = parseArgs({ allowPositionals: true, options: { base: { type: 'string', default: 'HEAD' }, alias: { type: 'string' }, condition: { type: 'string', multiple: true } } });
const [dir, remote] = positionals;
if (!dir || !remote) {
  console.error('사용법: npm run check -- <workspace> <remote> [--base <git ref>] [--alias @mf/{name}] [--condition <customCondition>]');
  process.exit(2);
}

const root = realpathSync(dir);
const report = checkRemote(root, remote, gitBase(root, values.base), undefined, { remoteAlias: values.alias, customConditions: values.condition });
const at = ({ file, line, column }: Location) => `${relative(root, file)}:${line}:${column}`;

for (const host of report.hosts) {
  const unchecked = host.usages.filter((usage) => !usage.checked);
  console.log(`${host.name}: ${host.usages.length}곳에서 사용, ${host.breakages.length}곳 깨짐`);
  for (const breakage of host.breakages) console.log(`  ✗ ${at(breakage)}  ${breakage.message.replaceAll('\n', '\n      ')}`);
  for (const usage of unchecked) console.log(`  ? ${at(usage)}  '${usage.expose}' 타입 정보가 없어 검사하지 못함`);
}
for (const warning of report.warnings) console.log(`! ${warning}`);
process.exitCode = report.hosts.some((host) => host.breakages.length) ? 1 : 0;
