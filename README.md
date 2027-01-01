# mf-graph

Module Federation의 host와 remote 연결, 그리고 지금 변경으로 생긴 호환성 문제를 브라우저에서 보여준다.

```sh
mf-graph                       # 현재 저장소
mf-graph --base origin/main    # main과 비교
mf-graph --editor cursor       # 경로를 누르면 Cursor에서 열기
```

- 첫 화면의 요약은 호환성 문제, 변경된 expose, 영향 범위가 큰 remote, 확인이 필요한 항목(사용처를 찾지 못한 expose 등) 순서다.
- 노드를 끌어 옮길 수 있고, 옮긴 자리는 같은 포트로 다시 열 때도 남는다.
- 앱마다 UI 라이브러리와 빌드 도구(`React 19 · Vite`)를 표시한다.
- remote가 다시 내보낸 다른 remote의 타입까지 따라가 확인하고, 거쳐서 영향받는 앱은 `간접`으로 표시한다.
- 앱을 누르면 변경 시 영향받는 앱과 expose별 사용처가 나온다.
- 빨간색은 호환성 문제, 노란색은 변경되었지만 호환성 문제가 없는 remote다. 선은 사용처가 많을수록 굵다.
- 켜 둔 동안 파일을 저장하거나 커밋하면 화면이 갱신된다.
- 테마(시스템, 라이트, 다크)와 언어(한국어, English)는 오른쪽 위에서 바꾼다.
- 이 컴퓨터에서만 접속할 수 있다.

Webpack, Rspack, Rsbuild, Vite, Next.js, Nuxt, Modern.js, Astro 설정을 실행하지 않고 읽는다. 대상 앱의 빌드나 dev server는 필요 없다. 모든 옵션은 `mf-graph --help`로 확인한다.

## 조건

- Node.js 20.11 이상. 이 저장소를 개발할 때는 22.18 이상.
- 호환성 문제는 host와 remote가 같은 git 저장소에 있고 패키지가 설치되어 있어야 찾는다. 다른 저장소의 remote는 `외부`로 표시하고 사용처만 보여준다.
- 타입 검사는 TypeScript만 지원한다. JavaScript는 사용처와 expose 삭제만 찾는다.
- `.vue`, `.svelte`, `.astro`, `.gts`는 스크립트 부분만 읽는다. 템플릿에서 넘기는 값과 컴포넌트 파일을 직접 expose한 경우의 타입은 검사하지 않는다.
- Nuxt는 `exposedDir`의 컴포넌트와 템플릿의 `<RemoteXxx>` 태그까지 읽는다. 태그는 사용처와 expose 삭제만 찾는다.
- remote 이름을 `` `cart${id}` ``처럼 코드로 만들면 host의 import와 맞춰 잇는다. 읽지 못한 설정이 남으면 화면 위쪽에 알린다.
- 런타임 `init({ remotes })`로만 등록한 remote는 지원하지 않는다.

## 개발

```sh
pnpm start <폴더>      # 빌드 후 실행
pnpm test             # 엔진, 서버, 파일 감지
pnpm pack             # 배포용 패키지 생성 (먼저 pnpm build)
pnpm check <workspace> <remote> [--base <ref>] [--alias '@remote/{name}'] [--condition <이름>]
```
