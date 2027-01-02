# mf-graph

English | [한국어](README.ko.md)

A CLI that shows the Module Federation hosts and remotes in your monorepo as one graph, and finds the compatibility issues your current changes cause before you deploy.

![Renaming a prop of ui's Button causes compatibility issues in cart, search and shell](docs/screenshot.png)

## Features

- **Connections:** which app uses which remote, and where
- **Compatibility issues:** removed properties, missing required properties, removed exposes and exports, renamed or deleted remotes
- **Impact:** the apps affected when you change a remote, including those that reach it through another remote
- **Cleanup:** exposes with no uses found, and connections that exist only in config

It reads your bundler configs without running them. You don't need to change your project's config, build it, or start a dev server.

## Usage

Requires Node.js 20.11 or later. Run it in a monorepo with its packages installed.

```sh
npx mf-graph                               # check your uncommitted changes
npx mf-graph --base origin/main            # check changes since you branched off main
npx mf-graph --check --base origin/main    # for CI: check without the browser
```

Your browser opens, and the page updates whenever you save a file or commit. Red marks compatibility issues, and yellow marks apps whose types changed without causing any. Click an app to see its uses and type changes.

### Install in your project

Install it at the root of your monorepo.

```sh
npm install -D mf-graph
pnpm add -Dw mf-graph
yarn add -D mf-graph     # Yarn 1: yarn add -DW mf-graph
```

Add a script to the root `package.json`, and run it with `npm run graph`, `pnpm graph` or `yarn graph`.

```json
{
  "scripts": {
    "graph": "mf-graph --base origin/main"
  }
}
```

### Options

| Option | Description |
|---|---|
| `[folder]` | Folder to look at. Defaults to the whole current git repository. |
| `--base <ref>` | Git ref to compare with. Defaults to `HEAD`. |
| `--check` | Check once and print the result. Exits with 1 if there are issues or the check could not run. |
| `--editor <name>` | Editor that opens when you click a path. Defaults to `vscode`. |
| `--port <number>` | Defaults to 4400. |
| `--no-open` | Do not open the browser. |
| `--alias <pattern>` | How hosts import remotes, e.g. `'@remote/{name}'` |
| `--condition <name>` | The `exports` condition that points to the source of internal packages |

`--alias` and `--condition` are inferred from your code. Set them only if connections or types are found incorrectly.

In CI, also fetch the history that `--base` needs, e.g. `fetch-depth: 0` in `actions/checkout`.

## What is supported

- **Configs:** Webpack, Rspack, Rsbuild, Vite, Next.js, Nuxt, Modern.js, Astro, `module-federation.config.*`
- **Uses:** TypeScript, JavaScript, `.vue`, `.svelte`, `.astro`, `.gts`, `.gjs`
- **Type comparison:** TypeScript

The following are not checked, so issues may remain even when it reports "No compatibility issues".

- Types of remotes in other git repositories
- Types in JavaScript, values passed in component templates, and types of component files that are exposed directly
- Remotes registered only with `init({ remotes })`
- Remotes loaded with a computed name, e.g. ``loadRemote(`${name}/Button`)``. Where they are loaded is listed.
- `<component :is>` and `#components` imports in Nuxt

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). Icons are from [Simple Icons](https://simpleicons.org) (CC0).
