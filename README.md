# mf-graph

Module Federation의 host와 remote 연결, 그리고 지금 변경으로 깨지는 곳을 브라우저에서 보여준다.

```sh
mf-graph                       # 현재 저장소
mf-graph --base origin/main    # main과 비교
mf-graph --editor cursor       # 경로를 누르면 Cursor에서 열기
```

- 선의 숫자는 사용처 수, 빨간색은 깨진 곳 수, 점선은 설정에만 있고 사용처를 찾지 못한 remote다.
- 앱을 누르면 expose별 사용처와 깨진 이유가 나온다.
- 켜 둔 동안 파일을 저장하거나 커밋하면 화면이 갱신된다.
- 이 컴퓨터에서만 접속할 수 있다.

Webpack, Rspack, Rsbuild, Vite, Next.js, Modern.js, Astro 설정을 실행하지 않고 읽는다. 대상 앱의 빌드나 dev server는 필요 없다. 모든 옵션은 `mf-graph --help`로 확인한다.

## 조건

- Node.js 20.11 이상. 이 저장소를 개발할 때는 22.18 이상.
- 깨진 곳은 host와 remote가 같은 git 저장소에 있고 패키지가 설치되어 있어야 찾는다. 다른 저장소의 remote는 `외부`로 표시하고 사용처만 보여준다.
- 타입 검사는 TypeScript만 지원한다. JavaScript는 사용처와 expose 삭제만 찾는다.
- `.vue`, `.svelte`, `.astro`, `.gts`는 스크립트 부분만 읽는다. 템플릿에서 넘기는 값과 컴포넌트 파일을 직접 expose한 경우의 타입은 검사하지 않는다.
- 런타임 `init({ remotes })`로만 등록한 remote와 Nuxt 설정은 지원하지 않는다.

## VS Code 확장

같은 엔진으로 만든 확장. 상태 표시줄의 `MF`로 그래프를 열고, Problems와 CodeLens에도 깨진 곳을 표시한다.

설정 없이 동작한다. `remotes`를 코드로 계산하는 host의 import 형식과, 내부 패키지의 소스를 가리키는 `exports` 조건은 자동으로 찾는다.

| 이름 | 기본값 | 설명 |
|---|---|---|
| `mfContract.base` | `HEAD` | 비교 기준 git ref. 예: `origin/main` |
| `mfContract.remoteAlias` | 자동 | host가 remote를 import하는 형식. 예: `@remote/{name}` |
| `mfContract.customConditions` | 자동 | 내부 패키지를 `dist` 대신 소스로 읽게 하는 `exports` 조건. 예: `["@scope/source"]` |

## 개발

```sh
npm start -- <폴더>   # 빌드 후 실행
npm test              # 엔진, 서버, 파일 감지
npm run test:vscode   # 실제 VS Code에서 확장 검증
npm pack              # 배포용 패키지 생성 (먼저 npm run build)
npm run package       # .vsix 생성
npm run check -- <workspace> <remote> [--base <ref>] [--alias '@remote/{name}'] [--condition <이름>]
```
