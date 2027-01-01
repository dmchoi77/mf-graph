# mf-graph

English | [한국어](README.ko.md)

**See the Module Federation hosts and remotes in your monorepo as one graph,** and find the compatibility issues your current changes cause.

![Renaming a prop of ui's Button causes compatibility issues in cart, search and shell](docs/screenshot.png)

When you change a type in a remote, the hosts often still pass their type checks and the problem only shows up at runtime. In a monorepo, the source of both sides is right there, so mf-graph checks them together and tells you which app and which line no longer match, before you deploy.

- **Connections:** which app uses which remote, and where
- **Compatibility issues:** removed properties, missing required properties, removed exposes and exports, renamed or deleted remotes
- **Impact:** the apps affected when you change a remote, including those that reach it through another remote
- **Cleanup:** exposes with no uses found, and connections that exist only in config

It reads your bundler configs without running them. You don't need to change your project's config, build it, or start a dev server.

## Getting started

Requires Node.js 20.11 or later. Run it in the project you want to look at.

```sh
npx mf-graph
```

Your browser opens, and the page updates whenever you save a file or commit.

To keep it in your project, install it at the root of your monorepo with the package manager the project uses.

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

## Usage

```sh
npx mf-graph                       # the current git repository
npx mf-graph --base origin/main    # compare with where you branched off main
npx mf-graph --check --base origin/main    # for CI: no browser, exits with 1 if there are issues
```

| Option | Description |
|---|---|
| `[folder]` | Folder to look at. Defaults to the whole current git repository. |
| `--base <ref>` | Git ref to compare with. Defaults to `HEAD`, which means your uncommitted changes. |
| `--check` | Check once without the browser and print the result. Exits with 1 if there are issues or the check could not run. |
| `--editor <name>` | Editor that opens when you click a path: `vscode` (default), `cursor`, `windsurf`, `zed` and others. |
| `--port <number>` | Defaults to 4400, or another port if that one is taken. |
| `--no-open` | Do not open the browser. |
| `--alias <pattern>` | How hosts import remotes, e.g. `'@remote/{name}'` |
| `--condition <name>` | The `exports` condition that points to the source of internal packages |

`--alias` and `--condition` are inferred from your code. Set them only if connections or types are found incorrectly.

In CI, install packages first and fetch the history that `--base` needs, e.g. `fetch-depth: 0` in `actions/checkout`.

## Reading the graph

| Mark | Meaning |
|---|---|
| Red app or line | Has compatibility issues. The number on a line is how many places are affected. |
| Yellow app | The type of an expose changed, but it causes no compatibility issues. |
| Thicker line | More uses |
| `External` | A remote whose source is not in this repository |
| `indirect` | An app that may be affected through another app |
| `not type-checked` | A use was found, but its types could not be compared. |

- Click an app to see the apps it affects, the uses of each expose, and how the types of changed exposes differ from the base. Click a file name or line number to open it in your editor.
- Search for an app or an expose with `/`, and press Enter to go through the results.
- Zoom with the buttons, a pinch on the trackpad, or the mouse wheel while holding ⌘ or Ctrl. The last button shows every app at once.
- Drag the background to move around, and drag apps to rearrange them. They stay where you put them when you reopen the page on the same port.
- Switch the theme and language (English, 한국어) at the top right.

## What is supported

| | |
|---|---|
| Config files | Webpack, Rspack, Rsbuild, Vite, Next.js, Nuxt, Modern.js, Astro, `module-federation.config.*` |
| Uses | `import`, `import()`, `require`, `loadRemote()`, and `<RemoteXxx>` in Nuxt templates |
| Files searched for uses | TypeScript, JavaScript, `.vue`, `.svelte`, `.astro`, `.gts`, `.gjs` |
| Type comparison | TypeScript |

### Requirements for compatibility checks

- The host and the remote must be in the same git repository. No particular monorepo tool is needed. Remotes in other repositories are shown as `External`, with only their uses.
- Your project's packages must be installed. Without them, issues can be missed.

### Known limitations

"No compatibility issues" means that none were found outside the cases below.

- **Windows:** not tested yet. Issues may be missed.
- **JavaScript:** only uses and removed exposes are found.
- **Component files:** only the scripts of `.vue`, `.svelte`, `.astro` and `.gts` files are read. Values passed in templates, and the types of component files that are exposed directly, are not compared.
- **Nuxt:** for `<RemoteXxx>` tags, only uses and removed exposes are found. `<component :is>` and `#components` imports are not found.
- **Nested remotes:** if the remote in the middle is in another repository, or is JavaScript or `.vue`, nothing beyond it is checked.
- **Renamed or deleted remotes:** these are found only if the host config names the remote. If the config file of the remote is still there but has no options that can be read, no issue is reported. A remote given as a URL without a name is matched by its alias, so renaming it is reported even if the URL still works.
- **Runtime registration:** remotes registered only with `init({ remotes })` are not found.
- **Computed config:** a name such as `` `cart${id}` `` is matched against the imports in your hosts. If some config still cannot be read, the top of the page says so.

## How it works

1. It analyzes your bundler configs to find the apps with their `exposes` and `remotes`, and collects the uses from your source.
2. It generates the public types of each expose, both at the base and now.
3. It type-checks the host files that use a changed expose against both versions and reports only the new errors. Type errors you already had are not shown.

Everything runs on your computer, and the page can only be opened from it.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)

The package includes TypeScript (Apache-2.0). Icons are from [Simple Icons](https://simpleicons.org) (CC0).
