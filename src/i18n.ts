import type { Cause } from './check.ts';
import type { Problem } from './worker.ts';

/** 언어를 추가하려면 여기에 이름을 적고 page와 cli에 문구를 채운다. */
export const LANGUAGES = { ko: '한국어', en: 'English' };
export type Language = keyof typeof LANGUAGES;

/** 선호하는 순서로 적힌 locale에서 지원하는 첫 언어 */
export function pickLanguage(locales: readonly string[]): Language {
  return (locales.map((locale) => locale.split(/[-_]/)[0]!).find((code) => Object.hasOwn(LANGUAGES, code)) as Language | undefined) ?? 'en';
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

const ko = {
  broken: (remote: string, apps: number, places: number) => `${remote} 변경으로 ${apps}개 앱, ${places}곳이 깨집니다`,
  remotes: (count: number) => `remote ${count}개`,
  checking: '검사하는 중입니다',
  noBreakage: '깨진 곳이 없습니다',
  incomplete: '일부 연결을 확인하지 못했습니다',
  restIsFine: '나머지는 깨진 곳 없음, ',
  nothingToCheck: '이 저장소에는 검사할 remote가 없습니다',
  findingConfig: 'Module Federation 설정을 찾는 중입니다',
  noConfig: 'Module Federation 설정을 찾지 못했습니다',
  comparedWith: (base: string) => `비교 기준 ${base}`,
  stillChecking: '검사하는 중, ',
  disconnected: '연결이 끊겨 화면이 갱신되지 않습니다. 명령을 다시 실행하세요.',
  problem: ({ kind, detail }: Problem) => (kind === 'git' ? `비교 기준을 읽지 못해 변경을 비교할 수 없음: ${detail}` : `검사하지 못함: ${detail}`),
  cause: ({ kind, name }: Cause) =>
    ({ property: `없어진 속성: ${name}`, required: `빠진 필수 속성: ${name}`, export: `없어진 export: ${name}`, expose: `없어진 expose: ${name}`, other: name })[kind],

  theme: '테마',
  themes: { system: '시스템 설정', light: '라이트', dark: '다크' },
  language: '언어',
  resetLayout: '배치 초기화',
  legendUsed: '사용 (굵을수록 많음)',
  configOnly: '설정만 있음',
  legendBroken: '깨짐',
  hostHint: '가져다 쓰는 앱',
  remoteHint: '내보내는 앱',
  nestedRemote: 'remote가 쓰는 remote',

  brokenPlaces: (count: number) => `${count}곳 깨짐`,
  typesChanged: (count: number) => `타입 ${count}개 바뀜`,
  usedPlaces: (count: number) => `${count}곳 사용`,
  usedAndBroken: (used: number, broken: number) => `${used}곳 사용, ${broken}곳 깨짐`,
  places: (count: number) => `${count}곳`,
  items: (count: number) => `${count}개`,
  noUsage: '찾은 사용처 없음',
  finding: '찾는 중',
  unknownRemotes: '연결 미확인',
  external: '외부',
  notInRepo: '이 저장소에서 찾지 못한 remote',
  line: (line: number) => `${line}행`,

  overview: '요약',
  changedTypes: '내가 바꾼 공개 타입',
  usedIn: (apps: string, count: number) => `${apps}에서 ${count}곳 사용`,
  nothingChanged: (base: string) => `${base}와 비교해 바뀐 것이 없습니다.`,
  impact: '고칠 때 영향이 큰 remote',
  impactOrder: '사용처가 많은 순서',
  appsAndPlaces: (apps: number, places: number) => `앱 ${apps}개, ${places}곳`,
  checks: '살펴볼 것',
  unusedExposes: '사용처를 찾지 못한 expose',
  idleRemotes: '설정에만 있는 연결',
  idleRemotesHint: '코드에서 쓰는 곳을 찾지 못했습니다.',
  externalRemotes: '저장소에 없는 remote',
  externalRemotesHint: '소스가 없어 깨짐을 검사하지 않습니다.',
  unreadable: '읽지 못한 설정',
  unreadableHint: '연결이 빠졌을 수 있습니다.',

  back: '← 요약',
  externalDetail: '이 저장소에서 찾지 못한 remote입니다. 사용처만 보여주고 깨짐은 검사하지 않습니다.',
  unreadableDetail: '코드로 계산해 그래프에서 빠졌을 수 있음',
  affectedApps: '고치면 영향받는 앱',
  notTyped: '타입 검사 불가',
  typeChanged: '공개 타입이 바뀜',
  usageByExpose: 'expose별 사용처',
  findingUsages: '사용처를 찾는 중',
  usedRemotes: '사용하는 remote',
};

const en: typeof ko = {
  broken: (remote, apps, places) => `Changes in ${remote} break ${plural(places, 'place')} in ${plural(apps, 'app')}`,
  remotes: (count) => plural(count, 'remote'),
  checking: 'Checking…',
  noBreakage: 'Nothing is broken',
  incomplete: 'Some connections could not be checked',
  restIsFine: 'nothing else is broken, ',
  nothingToCheck: 'This repository has no remotes to check',
  findingConfig: 'Looking for Module Federation configs…',
  noConfig: 'No Module Federation config found',
  comparedWith: (base) => `compared with ${base}`,
  stillChecking: 'still checking, ',
  disconnected: 'Disconnected, so this page no longer updates. Run the command again.',
  problem: ({ kind, detail }) => (kind === 'git' ? `Cannot compare changes because the base could not be read: ${detail}` : `Could not check: ${detail}`),
  cause: ({ kind, name }) =>
    ({ property: `Removed property: ${name}`, required: `Missing required property: ${name}`, export: `Removed export: ${name}`, expose: `Removed expose: ${name}`, other: name })[kind],

  theme: 'Theme',
  themes: { system: 'System', light: 'Light', dark: 'Dark' },
  language: 'Language',
  resetLayout: 'Reset layout',
  legendUsed: 'Used (thicker = more)',
  configOnly: 'Config only',
  legendBroken: 'Broken',
  hostHint: 'apps that consume',
  remoteHint: 'apps that expose',
  nestedRemote: 'used by remotes',

  brokenPlaces: (count) => `${count} broken`,
  typesChanged: (count) => `${plural(count, 'type')} changed`,
  usedPlaces: (count) => plural(count, 'use'),
  usedAndBroken: (used, broken) => `${plural(used, 'use')}, ${broken} broken`,
  places: (count) => plural(count, 'use'),
  items: String,
  noUsage: 'No uses found',
  finding: 'Searching…',
  unknownRemotes: 'Unknown remotes',
  external: 'External',
  notInRepo: 'Remote not found in this repository',
  line: (line) => `L${line}`,

  overview: 'Overview',
  changedTypes: 'Public types you changed',
  usedIn: (apps, count) => `${plural(count, 'use')} in ${apps}`,
  nothingChanged: (base) => `Nothing changed compared with ${base}.`,
  impact: 'Remotes with the widest impact',
  impactOrder: 'by number of uses',
  appsAndPlaces: (apps, places) => `${plural(apps, 'app')}, ${plural(places, 'use')}`,
  checks: 'Worth a look',
  unusedExposes: 'Exposes with no uses found',
  idleRemotes: 'Connections only in config',
  idleRemotesHint: 'No code was found that uses them.',
  externalRemotes: 'Remotes outside this repository',
  externalRemotesHint: 'Not checked for breakage because the source is not here.',
  unreadable: 'Unreadable config',
  unreadableHint: 'Some connections may be missing.',

  back: '← Overview',
  externalDetail: 'This remote was not found in this repository. Its uses are listed, but breakage is not checked.',
  unreadableDetail: 'computed in code, so the graph may be missing it',
  affectedApps: 'Apps affected by changes here',
  notTyped: 'not type-checked',
  typeChanged: 'public type changed',
  usageByExpose: 'Uses by expose',
  findingUsages: 'Searching for uses',
  usedRemotes: 'Remotes it uses',
};
export const page: Record<Language, typeof ko> = { ko, en };

const koCli = {
  help: `사용법: mf-graph [폴더] [옵션]

Module Federation의 host와 remote 연결, 지금 변경으로 깨지는 곳을 브라우저에 보여준다.
폴더를 생략하면 현재 git 저장소 전체를 본다.

  --base <ref>         비교 기준 git ref (기본값 HEAD)
  --editor <이름>      경로를 눌렀을 때 열 에디터: vscode, cursor, windsurf, zed 등
  --port <번호>        포트 (기본값 4400, 쓰고 있으면 다른 포트)
  --no-open            브라우저를 열지 않음
  --alias <형식>       host가 remote를 import하는 형식을 직접 지정. 예: '@remote/{name}'
  --condition <이름>   내부 패키지의 소스를 가리키는 exports 조건을 직접 지정`,
  noFolder: (folder: string) => `폴더를 찾지 못했습니다: ${folder}`,
  badEditor: (editor: string) => `에디터 이름이 올바르지 않습니다: ${editor}`,
  workerExited: (code: number | null) => `검사 프로세스가 종료되었습니다(${code}).`,
  started: (url: string, root: string, base: string) => `${url}\n${root} (비교 기준 ${base})\n끝내려면 Ctrl+C`,
};
const enCli: typeof koCli = {
  help: `Usage: mf-graph [folder] [options]

Shows how Module Federation hosts and remotes connect, and what your current changes break, in the browser.
Without a folder, it covers the whole current git repository.

  --base <ref>         git ref to compare with (default HEAD)
  --editor <name>      editor that opens when you click a path: vscode, cursor, windsurf, zed, ...
  --port <number>      port (default 4400, or another one if it is taken)
  --no-open            do not open the browser
  --alias <pattern>    how hosts import remotes, e.g. '@remote/{name}'
  --condition <name>   exports condition that points to the source of internal packages`,
  noFolder: (folder) => `Folder not found: ${folder}`,
  badEditor: (editor) => `Invalid editor name: ${editor}`,
  workerExited: (code) => `The checker process exited (${code}).`,
  started: (url, root, base) => `${url}\n${root} (compared with ${base})\nPress Ctrl+C to stop`,
};
export const cli: Record<Language, typeof koCli> = { ko: koCli, en: enCli };
