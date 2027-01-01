# Contributing

Bug reports and pull requests are welcome, in English or Korean. For a new feature or a larger change, please open an issue first.

## Setup

Requires Node.js 22.18 or later and pnpm.

```sh
pnpm install
pnpm start fixtures/shop    # build and run on the example, or pass any folder
```

`pnpm start` takes the same options as `mf-graph`.

```sh
pnpm test         # build and run all tests
pnpm lint
pnpm typecheck
pnpm check <folder> <remote> [--base <ref>]    # check one remote without the browser
```

## Code

| File | Role |
|---|---|
| `src/federation.ts` | Analyzes bundler configs |
| `src/contract.ts` | Generates the public types of exposes |
| `src/check.ts` | Finds uses and checks compatibility |
| `src/serve.ts`, `src/worker.ts` | CLI server and checker process |
| `src/graph.ts`, `src/page.ts` | Graph layout and page |
| `src/i18n.ts` | English and Korean text |

## Pull requests

- Add a test when you change behavior. Bundler configs are covered in `test/bundlers.test.ts`.
- Text shown on the page or in the help goes in `src/i18n.ts`, in both languages. If you can't write one of them, say so in the pull request.
- Use [Conventional Commits](https://www.conventionalcommits.org), e.g. `fix: read remotes from a spread config`.
