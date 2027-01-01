# mf-graph

[English](README.md) | 한국어

**모노레포 안의 Module Federation host와 remote를 그래프 하나로 보여주고,** 지금 변경으로 생긴 호환성 문제를 찾아 주는 CLI.

![ui의 Button 속성을 바꿔 cart, search, shell에 호환성 문제가 생긴 화면](docs/screenshot.ko.png)

remote의 타입을 바꿔도 host의 타입 검사는 통과하고, 문제는 실행 중에 드러나는 경우가 많다. 모노레포에는 양쪽 소스가 모두 있으므로, mf-graph는 둘을 이어서 검사해 배포하기 전에 어느 앱의 몇 번째 줄이 맞지 않는지 알려준다.

- **연결:** 어떤 앱이 어떤 remote를 어디서 쓰는지
- **호환성 문제:** 삭제된 속성, 누락된 필수 속성, 삭제된 expose와 export
- **영향 범위:** remote를 바꾸면 영향받는 앱. 다른 remote를 거치는 앱도 포함한다.
- **정리할 것:** 사용처를 찾지 못한 expose, 설정에만 있는 연결

번들러 설정은 실행하지 않고 읽기만 한다. 대상 프로젝트의 설정을 바꾸거나 빌드, dev server를 켤 필요가 없다.

## 시작하기

Node.js 20.11 이상이 필요하다. 살펴볼 프로젝트에서 실행한다.

```sh
npx mf-graph
```

브라우저가 열리고, 파일을 저장하거나 커밋할 때마다 화면이 갱신된다.

프로젝트에 설치해 두려면 모노레포 루트에서 그 프로젝트가 쓰는 패키지 매니저로 설치한다.

```sh
npm install -D mf-graph
pnpm add -Dw mf-graph
yarn add -D mf-graph     # Yarn 1은 yarn add -DW mf-graph
```

루트 `package.json`에 스크립트를 추가하고 `npm run graph`, `pnpm graph`, `yarn graph` 중 하나로 실행한다.

```json
{
  "scripts": {
    "graph": "mf-graph --base origin/main"
  }
}
```

## 사용법

```sh
npx mf-graph                       # 현재 git 저장소
npx mf-graph --base origin/main    # main과 갈라진 뒤의 변경을 비교
npx mf-graph --check --base origin/main    # CI용: 브라우저 없이 검사하고 문제가 있으면 종료 코드 1
```

| 옵션 | 설명 |
|---|---|
| `[폴더]` | 살펴볼 폴더. 기본값은 현재 git 저장소 전체 |
| `--base <ref>` | 비교 기준 git ref. 기본값은 `HEAD`(커밋하지 않은 변경) |
| `--check` | 브라우저 없이 한 번 검사해 결과를 출력한다. 문제가 있거나 검사하지 못하면 종료 코드 1로 끝난다. |
| `--editor <이름>` | 경로를 눌렀을 때 열 에디터. `vscode`(기본값), `cursor`, `windsurf`, `zed` 등 |
| `--port <번호>` | 기본값은 4400. 이미 쓰고 있으면 다른 포트로 연다. |
| `--no-open` | 브라우저를 열지 않는다. |
| `--alias <형식>` | host가 remote를 import하는 형식. 예: `'@remote/{name}'` |
| `--condition <이름>` | 내부 패키지의 소스를 가리키는 `exports` 조건 |

`--alias`와 `--condition`은 코드에서 추론하므로, 연결이나 타입을 잘못 찾을 때만 지정한다.

CI에서는 패키지를 먼저 설치하고 `--base`에 필요한 커밋 기록을 받아 둔다. 예: `actions/checkout`의 `fetch-depth: 0`

## 화면 읽기

| 표시 | 뜻 |
|---|---|
| 빨간 앱과 선 | 호환성 문제가 있다. 선 위의 숫자는 문제가 있는 곳의 수다. |
| 노란 앱 | expose의 타입이 바뀌었지만 호환성 문제는 없다. |
| 굵은 선 | 사용처가 많다. |
| `외부` | 이 저장소에 소스가 없는 remote |
| `간접` | 다른 앱을 거쳐 영향받을 수 있는 앱 |
| `타입 검사 불가` | 사용처는 찾았지만 타입은 비교하지 못한 곳 |

- 앱을 누르면 영향받는 앱과 expose별 사용처, 바뀐 expose의 타입 변경 전후가 나온다. 파일 이름이나 행 번호를 누르면 에디터에서 열린다.
- `/`를 눌러 앱이나 expose를 검색하고, Enter로 결과를 차례로 본다.
- 버튼, 트랙패드 핀치, ⌘ 또는 Ctrl을 누른 채 마우스 휠로 확대·축소한다. 마지막 버튼은 모든 앱을 한 화면에 보여준다.
- 빈 곳을 끌면 화면이 움직이고, 앱을 끌면 그 앱만 옮겨진다. 옮긴 자리는 같은 포트로 다시 열어도 남는다.
- 테마와 언어(한국어, English)는 오른쪽 위에서 바꾼다.

## 지원 범위

| | |
|---|---|
| 설정 파일 | Webpack, Rspack, Rsbuild, Vite, Next.js, Nuxt, Modern.js, Astro, `module-federation.config.*` |
| 사용처 | `import`, `import()`, `require`, `loadRemote()`, Nuxt 템플릿의 `<RemoteXxx>` |
| 사용처를 읽는 파일 | TypeScript, JavaScript, `.vue`, `.svelte`, `.astro`, `.gts`, `.gjs` |
| 타입 비교 | TypeScript |

### 호환성을 확인하기 위한 조건

- host와 remote가 같은 git 저장소에 있어야 한다. 모노레포 도구는 무엇을 쓰든 상관없다. 다른 저장소의 remote는 `외부`로 표시하고 사용처만 보여준다.
- 대상 프로젝트의 패키지가 설치되어 있어야 한다. 설치하지 않으면 문제를 놓칠 수 있다.

### 알려진 한계

"호환성 문제가 없습니다"는 아래를 뺀 범위에서 찾지 못했다는 뜻이다.

- **Windows:** 아직 테스트하지 않았다. 문제를 놓칠 수 있다.
- **JavaScript:** 사용처와 expose 삭제만 찾는다.
- **컴포넌트 파일:** `.vue`, `.svelte`, `.astro`, `.gts`는 스크립트만 읽는다. 템플릿에서 넘기는 값과 컴포넌트 파일을 직접 expose한 타입은 비교하지 않는다.
- **Nuxt:** `<RemoteXxx>` 태그는 사용처와 expose 삭제만 찾는다. `<component :is>`와 `#components` import는 찾지 못한다.
- **중첩 remote:** 중간 remote가 다른 저장소에 있거나 JavaScript, `.vue`이면 그 너머는 확인하지 못한다.
- **remote 이름 변경과 삭제:** host 설정에 remote 이름이 적혀 있을 때만 찾는다. remote의 설정 파일은 남아 있는데 옵션을 읽지 못하면 문제로 표시하지 않는다. 이름 없이 URL만 적은 remote는 별칭으로 맞추므로, URL이 그대로 동작해도 이름을 바꾸면 문제로 표시한다.
- **런타임 등록:** `init({ remotes })`로만 등록한 remote는 찾지 못한다.
- **코드로 만든 설정:** `` `cart${id}` `` 같은 이름은 host의 import와 맞춰 잇는다. 읽지 못한 설정이 남으면 화면 위쪽에 알린다.

## 동작 방식

1. 번들러 설정을 분석해 앱과 `exposes`, `remotes`를 찾고, 소스에서 사용처를 모은다.
2. 비교 기준과 현재 시점에서 각각 expose의 공개 타입을 만든다.
3. 타입이 달라진 expose를 쓰는 host 파일을 두 타입으로 각각 검사해, 새로 생긴 오류만 보여준다. 원래 있던 타입 오류는 나오지 않는다.

모든 처리는 이 컴퓨터에서 이루어지고, 화면도 이 컴퓨터에서만 접속할 수 있다.

## 기여하기

[CONTRIBUTING.md](CONTRIBUTING.md)(영어)를 참고한다. 이슈와 PR은 한국어로 써도 된다.

## 라이선스

[MIT](LICENSE)

패키지에 TypeScript(Apache-2.0)가 포함되어 있다. 아이콘은 [Simple Icons](https://simpleicons.org)(CC0)를 쓴다.
