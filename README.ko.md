# mf-graph

[English](README.md) | 한국어

모노레포 안의 Module Federation host와 remote를 그래프 하나로 보여주고, 지금 변경으로 생긴 호환성 문제를 배포 전에 찾아 주는 CLI.

![ui의 Button 속성을 바꿔 cart, search, shell에 호환성 문제가 생긴 화면](docs/screenshot.ko.png)

## 주요 기능

- **연결:** 어떤 앱이 어떤 remote를 어디서 쓰는지
- **호환성 문제:** 삭제된 속성, 누락된 필수 속성, 삭제된 expose와 export, 이름이 바뀌거나 삭제된 remote
- **영향 범위:** remote를 바꾸면 영향받는 앱. 다른 remote를 거치는 앱도 포함한다.
- **정리할 것:** 사용처를 찾지 못한 expose, 설정에만 있는 연결

번들러 설정은 실행하지 않고 읽기만 한다. 프로젝트 설정을 바꾸거나 빌드, dev server를 켤 필요가 없다.

## 사용법

Node.js 20.11 이상이 필요하다. 패키지가 설치된 모노레포에서 실행한다.

```sh
npx mf-graph                               # 커밋하지 않은 변경을 검사
npx mf-graph --base origin/main            # main과 갈라진 뒤의 변경을 검사
npx mf-graph --check --base origin/main    # CI용: 브라우저 없이 검사
```

브라우저가 열리고, 파일을 저장하거나 커밋할 때마다 갱신된다. 빨간색은 호환성 문제가 있는 곳, 노란색은 타입이 바뀌었지만 문제는 없는 앱이다. 앱을 누르면 사용처와 타입 변경 내용이 나온다.

### 프로젝트에 설치하기

모노레포 루트에 설치한다.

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

### 옵션

| 옵션 | 설명 |
|---|---|
| `[폴더]` | 살펴볼 폴더. 기본값은 현재 git 저장소 전체 |
| `--base <ref>` | 비교 기준 git ref. 기본값은 `HEAD` |
| `--check` | 한 번 검사해 결과를 출력한다. 문제가 있거나 검사하지 못하면 종료 코드 1 |
| `--editor <이름>` | 경로를 눌렀을 때 열 에디터. 기본값은 `vscode` |
| `--port <번호>` | 기본값은 4400 |
| `--no-open` | 브라우저를 열지 않는다. |
| `--alias <형식>` | host가 remote를 import하는 형식. 예: `'@remote/{name}'` |
| `--condition <이름>` | 내부 패키지의 소스를 가리키는 `exports` 조건 |

`--alias`와 `--condition`은 코드에서 추론하므로, 연결이나 타입을 잘못 찾을 때만 지정한다.

CI에서는 `--base`에 필요한 커밋 기록도 받아야 한다. 예: `actions/checkout`의 `fetch-depth: 0`

## 지원 범위

- **설정:** Webpack, Rspack, Rsbuild, Vite, Next.js, Nuxt, Modern.js, Astro, `module-federation.config.*`
- **사용처:** TypeScript, JavaScript, `.vue`, `.svelte`, `.astro`, `.gts`, `.gjs`
- **타입 비교:** TypeScript

다음은 확인하지 못하므로, "호환성 문제가 없습니다"가 나와도 문제가 있을 수 있다.

- 다른 git 저장소에 있는 remote의 타입
- JavaScript의 타입, 컴포넌트 템플릿에서 넘기는 값, 직접 expose한 컴포넌트 파일의 타입
- `init({ remotes })`로만 등록한 remote
- ``loadRemote(`${name}/Button`)``처럼 이름을 계산해서 불러오는 remote. 불러오는 위치는 알려 준다.
- Nuxt의 `<component :is>`와 `#components` import

## 기여하기

[CONTRIBUTING.md](CONTRIBUTING.md)(영어)를 참고한다. 이슈와 PR은 한국어로 써도 된다.

## 라이선스

[MIT](LICENSE). 아이콘은 [Simple Icons](https://simpleicons.org)(CC0)를 쓴다.
