# mf-graph

Module Federation의 host와 remote 연결을 그래프로 보여주고, 지금 변경으로 생긴 호환성 문제를 찾아 주는 CLI.

![ui의 Button 속성을 바꿔 cart, search, shell에 호환성 문제가 생긴 화면](docs/screenshot.png)

remote의 타입을 바꿔도 host의 타입 검사는 통과하고, 문제는 실행 중에 드러나는 경우가 많다. mf-graph는 저장소 안의 host와 remote를 이어서 검사해, 배포하기 전에 어느 앱의 몇 번째 줄이 맞지 않는지 알려준다.

- **연결:** 어떤 앱이 어떤 remote를 어디서 쓰는지
- **호환성 문제:** 삭제된 속성, 누락된 필수 속성, 삭제된 expose와 export
- **영향 범위:** remote를 바꾸면 영향받는 앱. 다른 remote를 거치는 앱도 포함한다.
- **정리할 것:** 사용처를 찾지 못한 expose, 설정에만 있는 연결

번들러 설정은 실행하지 않고 읽기만 한다. 대상 프로젝트의 설정을 바꾸거나 빌드, dev server를 켤 필요가 없다.

## 시작하기

Node.js 22.18 이상과 pnpm이 필요하다. 아직 npm에 배포하지 않아 이 저장소에서 실행한다.

```sh
pnpm install
pnpm start /path/to/project
```

브라우저가 열리고, 파일을 저장하거나 커밋할 때마다 화면이 갱신된다.

<details>
<summary>프로젝트에 설치해서 쓰기</summary>

이 저장소에서 패키지를 만든다. `pnpm pack`은 빌드하지 않으므로 `pnpm build`를 먼저 실행한다.

```sh
pnpm build && pnpm pack
```

대상 프로젝트의 `package.json`에 추가하고 설치한다. 설치한 뒤에는 Node.js 20.11 이상이면 된다.

```json
{
  "devDependencies": {
    "mf-graph": "file:/path/to/mf-graph-0.1.0.tgz"
  }
}
```

```sh
pnpm install
pnpm mf-graph
```

</details>

## 사용법

```sh
mf-graph                       # 현재 git 저장소
mf-graph --base origin/main    # main과 갈라진 뒤의 변경을 비교
mf-graph --editor cursor       # 경로를 누르면 Cursor에서 열기
```

`pnpm start` 뒤에도 같은 옵션을 쓸 수 있다.

| 옵션 | 설명 |
|---|---|
| `[폴더]` | 살펴볼 폴더. 기본값은 현재 git 저장소 전체 |
| `--base <ref>` | 비교 기준 git ref. 기본값은 `HEAD`(커밋하지 않은 변경) |
| `--editor <이름>` | 경로를 눌렀을 때 열 에디터. `vscode`(기본값), `cursor`, `windsurf`, `zed` 등 |
| `--port <번호>` | 기본값은 4400. 이미 쓰고 있으면 다른 포트로 연다. |
| `--no-open` | 브라우저를 열지 않는다. |
| `--alias <형식>` | host가 remote를 import하는 형식. 예: `'@remote/{name}'` |
| `--condition <이름>` | 내부 패키지의 소스를 가리키는 `exports` 조건 |

`--alias`와 `--condition`은 코드에서 추론하므로, 연결이나 타입을 잘못 찾을 때만 지정한다.

## 화면 읽기

| 표시 | 뜻 |
|---|---|
| 빨간 앱과 선 | 호환성 문제가 있다. 선 위의 숫자는 문제가 있는 곳의 수다. |
| 노란 앱 | expose의 타입이 바뀌었지만 호환성 문제는 없다. |
| 굵은 선 | 사용처가 많다. |
| `외부` | 이 저장소에 소스가 없는 remote |
| `간접` | 다른 앱을 거쳐 영향받을 수 있는 앱 |
| `타입 검사 불가` | 사용처는 찾았지만 타입은 비교하지 못한 곳 |

- 앱을 누르면 영향받는 앱과 expose별 사용처가 나온다. 파일 이름이나 행 번호를 누르면 에디터에서 열린다.
- 앱을 끌어 옮길 수 있다. 옮긴 자리는 같은 포트로 다시 열어도 남는다.
- 테마와 언어(한국어, English)는 오른쪽 위에서 바꾼다.

## 지원 범위

| | |
|---|---|
| 설정 파일 | Webpack, Rspack, Rsbuild, Vite, Next.js, Nuxt, Modern.js, Astro, `module-federation.config.*` |
| 사용처 | `import`, `import()`, `require`, `loadRemote()`, Nuxt 템플릿의 `<RemoteXxx>` |
| 사용처를 읽는 파일 | TypeScript, JavaScript, `.vue`, `.svelte`, `.astro`, `.gts`, `.gjs` |
| 타입 비교 | TypeScript |

### 호환성을 확인하기 위한 조건

- host와 remote가 같은 git 저장소에 있어야 한다.
- 대상 프로젝트의 패키지가 설치되어 있어야 한다. 설치하지 않으면 문제를 놓칠 수 있다.

### 알려진 한계

"호환성 문제가 없습니다"는 아래를 뺀 범위에서 찾지 못했다는 뜻이다.

- **JavaScript:** 사용처와 expose 삭제만 찾는다.
- **컴포넌트 파일:** `.vue`, `.svelte`, `.astro`, `.gts`는 스크립트만 읽는다. 템플릿에서 넘기는 값과 컴포넌트 파일을 직접 expose한 타입은 비교하지 않는다.
- **Nuxt:** `<RemoteXxx>` 태그는 사용처와 expose 삭제만 찾는다. `<component :is>`와 `#components` import는 찾지 못한다.
- **중첩 remote:** 중간 remote가 다른 저장소에 있거나 JavaScript, `.vue`이면 그 너머는 확인하지 못한다.
- **마지막 expose 삭제:** remote의 expose를 모두 지우면 `외부`로 바뀌고 문제로 표시되지 않는다.
- **런타임 등록:** `init({ remotes })`로만 등록한 remote는 찾지 못한다.
- **코드로 만든 설정:** `` `cart${id}` `` 같은 이름은 host의 import와 맞춰 잇는다. 읽지 못한 설정이 남으면 화면 위쪽에 알린다.

## 동작 방식

1. 번들러 설정을 분석해 앱과 `exposes`, `remotes`를 찾고, 소스에서 사용처를 모은다.
2. 비교 기준과 현재 시점에서 각각 expose의 공개 타입을 만든다.
3. 타입이 달라진 expose를 쓰는 host 파일을 두 타입으로 각각 검사해, 새로 생긴 오류만 보여준다. 원래 있던 타입 오류는 나오지 않는다.

모든 처리는 이 컴퓨터에서 이루어지고, 화면도 이 컴퓨터에서만 접속할 수 있다.

## 개발

```sh
pnpm test         # 빌드 후 전체 테스트
pnpm typecheck
pnpm check <폴더> <remote> [--base <ref>]    # 브라우저 없이 remote 하나를 검사
```

| 파일 | 역할 |
|---|---|
| `src/federation.ts` | 번들러 설정 분석 |
| `src/contract.ts` | expose의 공개 타입 생성 |
| `src/check.ts` | 사용처 탐색과 호환성 검사 |
| `src/serve.ts`, `src/worker.ts` | CLI 서버와 검사 프로세스 |
| `src/graph.ts`, `src/page.ts` | 그래프 배치와 화면 |
| `src/i18n.ts` | 한국어, 영어 문구 |
