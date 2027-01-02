import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import ts from 'typescript';
import { checkRemote } from '../src/check.ts';
import { findEntries, loadApps, stackOf } from '../src/federation.ts';

const project = join(import.meta.dirname, '..');
type Files = Record<string, string>;

/** A temporary workspace: the shop example without admin, and with files in place of module-federation.config.ts */
function workspace(t: TestContext, files: Files): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-bundler-')));
  t.after(() => rmSync(root, { recursive: true }));
  for (const app of ['cart', 'shell']) {
    cpSync(join(project, 'fixtures/shop', app), join(root, app), { recursive: true });
    rmSync(join(root, app, 'module-federation.config.ts'));
  }
  symlinkSync(join(project, 'node_modules'), join(root, 'node_modules'));
  write(root, files);
  return root;
}
function write(root: string, files: Files) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}
function broken(root: string, edits: Files) {
  const report = checkRemote(root, 'cart', new Map(), new Map(Object.entries(edits).map(([file, text]) => [join(root, file), text])));
  const places = report.hosts.flatMap((host) => host.breakages.map(({ file, line }) => `${relative(root, file)}:${line}`));
  return { places: places.sort(), report };
}

const button = (prop: string) => `export default ({ ${prop} }: { ${prop}: string }) => <button>{${prop}}</button>;`;
const exposes = `{ './Button': './src/Button', './useCart': './src/useCart.ts', './formatPrice': './src/formatPrice.ts' }`;

const configs: Record<string, Files> = {
  'webpack: written directly in the config': {
    'cart/webpack.config.js': `const { container } = require('webpack');
      module.exports = { plugins: [new container.ModuleFederationPlugin({ name: 'cart', exposes: ${exposes} })] };`,
    'shell/webpack.config.js': `const { ModuleFederationPlugin } = require('webpack').container;
      module.exports = (env) => ({ plugins: [new ModuleFederationPlugin({ name: 'shell', remotes: { cart: 'cart@[cartUrl]/remoteEntry.js' } })] });`,
  },
  'webpack: requires another file from a subfolder': {
    'cart/package.json': '{}',
    'cart/config/webpack.prod.js': `const mf = require('./module-federation'); module.exports = { plugins: [mf.client] };`,
    'cart/config/module-federation.js': `module.exports = { client: new ModuleFederationPlugin({ name: 'cart', exposes: ${exposes} }) };`,
    'shell/package.json': '{}',
    'shell/config/webpack.prod.js': `const options = require('../federationOptions'); module.exports = { plugins: [new ModuleFederationPlugin(options)] };`,
    'shell/federationOptions.js': `const remotes = { cart: 'cart@http://x/remoteEntry.js' }; module.exports = { name: 'shell', remotes };`,
  },
  rspack: {
    'cart/rspack.config.mjs': `import { ModuleFederationPlugin } from '@module-federation/enhanced/rspack';
      export default { plugins: [new ModuleFederationPlugin({ name: 'cart', exposes: ${exposes} })] };`,
    'shell/rspack.config.ts': `export default defineConfig({ plugins: [new rspack.container.ModuleFederationPlugin({ name: 'shell', remotes: { cart: 'cart@http://x/mf-manifest.json' } })] });`,
  },
  rsbuild: {
    'cart/rsbuild.config.ts': `export default defineConfig({ plugins: [pluginModuleFederation({ name: 'cart', exposes: ${exposes} })] });`,
    'shell/rsbuild.config.ts': `export default defineConfig({ moduleFederation: { options: { name: 'shell', remotes: { cart: 'cart@http://x/mf-manifest.json' } } } });`,
  },
  'vite: tsconfig with only references, as in the official template': {
    'cart/vite.config.ts': `export default defineConfig(({ mode }) => { return { plugins: [federation({ name: 'cart', exposes: ${exposes} })] }; });`,
    'shell/vite.config.ts': `export default defineConfig({ plugins: [federation({ name: 'shell', remotes: { cart: { type: 'module', name: 'cart', entry: 'http://x/remoteEntry.js' } } })] });`,
  },
  'vite: remote given as a URL without a name': {
    'cart/vite.config.ts': `export default { plugins: [federation({ name: 'cart', exposes: ${exposes} })] };`,
    'shell/vite.config.ts': `export default { plugins: [federation({ name: 'shell', remotes: { cart: 'http://x/assets/remoteEntry.js' } })] };`,
  },
  'modern.js': {
    'cart/modern.config.ts': `export default defineConfig({ plugins: [appTools(), moduleFederationPlugin({ config: { name: 'cart', exposes: ${exposes} } })] });`,
    'shell/modern.config.ts': `export default defineConfig({ plugins: [appTools(), moduleFederationPlugin()] });`,
    'shell/module-federation.config.ts': `export default createModuleFederationConfig({ name: 'shell', remotes: { cart: 'cart@http://x/mf-manifest.json' } });`,
  },
};

for (const [name, files] of Object.entries(configs)) {
  test(name, (t) => {
    const root = workspace(t, files);
    if (name.includes('references')) {
      for (const app of ['cart', 'shell']) {
        renameSync(join(root, app, 'tsconfig.json'), join(root, app, 'tsconfig.app.json'));
        write(root, { [`${app}/tsconfig.json`]: '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }' });
      }
    }
    assert.deepEqual(broken(root, {}).places, []);
    assert.deepEqual(broken(root, { 'cart/src/Button.tsx': button('text') }).places, ['shell/src/Header.tsx:3']);
  });
}

test('in a JS app without a tsconfig, finds only removed exposes and marks prop changes as unchecked', (t) => {
  const webpack = (options: string) => `module.exports = { plugins: [new ModuleFederationPlugin(${options})] };`;
  const root = workspace(t, {
    'jscart/package.json': '{}',
    'jscart/webpack.config.js': webpack(`{ name: 'jscart', exposes: { './Button': './src/Button' } }`),
    'jscart/src/Button.jsx': 'export default ({ label }) => <b>{label}</b>;',
    'jsshell/package.json': '{}',
    'jsshell/webpack.config.js': webpack(`{ name: 'jsshell', remotes: { jscart: 'jscart@http://x/remoteEntry.js' } }`),
    'jsshell/src/App.jsx': `import Button from 'jscart/Button';\nexport default () => <Button label="a" />;`,
  });
  const check = (file: string, text: string) => checkRemote(root, 'jscart', new Map(), new Map([[join(root, file), text]])).hosts[0]!;

  const renamed = check('jscart/src/Button.jsx', 'export default ({ text }) => <b>{text}</b>;');
  assert.deepEqual([renamed.usages.map((usage) => usage.checked), renamed.breakages], [[false], []]);
  const removed = check('jscart/webpack.config.js', webpack(`{ name: 'jscart', exposes: {} }`));
  assert.deepEqual(removed.breakages.map(({ line }) => line), [1]);
});

test('finds uses in JS files that the tsconfig leaves out', (t) => {
  const webpack = (options: string) => `module.exports = { plugins: [new ModuleFederationPlugin(${options})] };`;
  const host = (name: string) => webpack(`{ name: '${name}', remotes: { jscart: 'jscart@http://x/remoteEntry.js' } }`);
  const app = `import Button from 'jscart/Button';\nexport default () => <Button label="a" />;`;
  const root = workspace(t, {
    'tsconfig.json': '{ "compilerOptions": { "strict": true } }',
    'jscart/package.json': '{}',
    'jscart/webpack.config.js': webpack(`{ name: 'jscart', exposes: { './Button': './src/Button' } }`),
    'jscart/src/Button.jsx': 'export default ({ label }) => <b>{label}</b>;',
    // Falls back to the tsconfig of the root, which only covers the .ts file.
    'inherits/package.json': '{}',
    'inherits/webpack.config.js': host('inherits'),
    'inherits/rsbuild.config.ts': 'export default {};',
    'inherits/src/App.jsx': app,
    'inherits/dist/main.js': app,
    'owns/package.json': '{}',
    'owns/webpack.config.js': host('owns'),
    'owns/tsconfig.json': '{ "compilerOptions": { "jsx": "react-jsx" }, "include": ["src"], "exclude": ["src/old"] }',
    'owns/src/index.ts': 'export {};',
    'owns/src/App.jsx': app,
    'owns/src/old/App.jsx': app,
    'references/package.json': '{}',
    'references/webpack.config.js': host('references'),
    'references/tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.node.json" }, { "path": "./tsconfig.app.json" }] }',
    'references/tsconfig.node.json': '{ "include": ["vite.config.ts"] }',
    'references/tsconfig.app.json': '{ "include": ["src"] }',
    'references/vite.config.ts': 'export default {};',
    'references/src/App.jsx': app,
  });
  const edit = new Map([[join(root, 'jscart/webpack.config.js'), webpack(`{ name: 'jscart', exposes: {} }`)]]);
  const { hosts } = checkRemote(root, 'jscart', new Map(), edit);
  const places = hosts.flatMap(({ breakages }) => breakages.map(({ file, line }) => `${relative(root, file)}:${line}`));
  assert.deepEqual(places.sort(), ['inherits/src/App.jsx:1', 'owns/src/App.jsx:1', 'references/src/App.jsx:1']);
});

test('does not treat an unreadable expose path as removed, and reads path.resolve', (t) => {
  const config = (target: string) => `module.exports = { plugins: [new ModuleFederationPlugin({ name: 'cart', exposes: { './Button': ${target} } })] };`;
  const root = workspace(t, {
    'cart/webpack.config.js': config(`path.resolve(__dirname, 'src/Button')`),
    'shell/webpack.config.js': `module.exports = { plugins: [new ModuleFederationPlugin({ name: 'shell', remotes: { cart: 'cart@http://x/r.js' } })] };`,
  });
  assert.deepEqual(broken(root, { 'cart/src/Button.tsx': button('text') }).places, ['shell/src/Header.tsx:3']);
  const unreadable = broken(root, { 'cart/webpack.config.js': config('getPath()') });
  assert.deepEqual(unreadable.places, []);
  assert.ok(unreadable.report.warnings.some((warning) => warning.startsWith('cart/Button')));
});

test('does not infer local paths and actual packages that contain a remote name as remotes', (t) => {
  const root = workspace(t, {
    'cart/webpack.config.js': `module.exports = { plugins: [new ModuleFederationPlugin({ name: 'cart', exposes: ${exposes} })] };`,
    'shell/webpack.config.js': `module.exports = { plugins: [new ModuleFederationPlugin({ name: 'shell', remotes: getRemotes() })] };`,
    'shell/tsconfig.json': JSON.stringify({
      compilerOptions: { target: 'es2022', module: 'esnext', moduleResolution: 'bundler', jsx: 'react-jsx', strict: true, paths: { '@/*': ['./src/*'], '@mf/*': ['./@mf-types/*'] } },
      include: ['src'],
    }),
    'shell/src/cart/Button.ts': `export default (props: { label: string }) => null;`,
    'shell/node_modules/@scope/cart/package.json': `{ "name": "@scope/cart" }`,
    'shell/@mf-types/cart/Button.d.ts': `declare const Button: (props: { label: string }) => null; export default Button;`,
    'shell/src/remotes.ts': `import '@/cart/Button'; import '@scope/cart/Button'; export { default as CartButton } from '@mf/cart/Button';`,
  });
  const { places, report } = broken(root, { 'cart/src/Button.tsx': button('text') });
  assert.deepEqual(places, ['shell/src/Header.tsx:3']);
  assert.deepEqual(report.hosts.flatMap(({ usages }) => usages).filter(({ file }) => file.endsWith('remotes.ts')).length, 1);
});

test('infers a remote whose name is also the name of its installed workspace package', (t) => {
  const config = (keys: string) => `module.exports = { plugins: [new ModuleFederationPlugin({ name: 'cart', exposes: ${keys} })] };`;
  const root = workspace(t, {
    'cart/package.json': '{ "name": "cart" }',
    'cart/webpack.config.js': config(exposes),
    'shell/webpack.config.js': `module.exports = { plugins: [new ModuleFederationPlugin({ name: 'shell', remotes: getRemotes() })] };`,
    'shell/node_modules/.package-lock.json': '{}',
  });
  symlinkSync(join(root, 'cart'), join(root, 'shell/node_modules/cart'));
  assert.deepEqual(broken(root, { 'cart/src/Button.tsx': button('text') }).places, ['shell/src/Header.tsx:3']);
  assert.ok(broken(root, { 'cart/webpack.config.js': config('{}') }).places.includes('shell/src/remotes.ts:3'));
});

test('links remotes with computed names to the imports in hosts', (t) => {
  const remote = (name: string) => `const id = process.env.ID; const name = ${name};\nexport default { plugins: [federation({ name, exposes: ${exposes} })] };`;
  const host = (remotes: string) => `export default { plugins: [federation({ name: 'shell', remotes: ${remotes} })] };`;
  const root = workspace(t, {
    'cart/vite.config.ts': remote("id ? `cart${id}` : 'cart'"),
    'shell/vite.config.ts': host('Object.fromEntries(ids.map((id) => [`cart${id}`, url(id)]))'),
    'shell/src/remotes.ts': `export const buttons = [() => import('cart01/Button'),\n() => import('cart02/Button')]; import './cart03/Button'; import 'cartoon-kit';`,
    'shell/src/types.d.ts': `declare module 'cart01/Button' { const Button: any; export default Button; }`,
    'shell/node_modules/cartoon-kit/index.d.ts': 'export {};',
    'shell/node_modules/cartoon-kit/package.json': '{ "name": "cartoon-kit" }',
    'shell/src/use.ts': `import Button from 'cart01/Button'; Button({ label: 'a' });`,
  });
  const edit = { 'cart/src/Button.tsx': button('text') };
  const uses = (report: ReturnType<typeof broken>['report']) => report.hosts.flatMap(({ usages }) => usages).filter(({ file }) => file.endsWith('remotes.ts')).length;
  const inferred = broken(root, edit);
  assert.ok(inferred.places.includes('shell/src/use.ts:1'));
  assert.equal(uses(inferred.report), 2);
  // A host that lists its remotes directly is linked to the same remote.
  const listed = broken(root, { ...edit, 'shell/vite.config.ts': host("{ cart01: { name: 'cart01', entry: 'x' } }") });
  assert.ok(listed.places.includes('shell/src/use.ts:1'));
  assert.equal(uses(listed.report), 1);
  // A name without any fixed characters matches every import, so it is not linked.
  assert.deepEqual(broken(root, { ...edit, 'cart/vite.config.ts': remote('`${id}`') }).places, []);
});

test('checks workspace packages against the types of their source instead of their build output', (t) => {
  const root = workspace(t, {
    'cart/webpack.config.js': `module.exports = { plugins: [new ModuleFederationPlugin({ name: 'cart', exposes: ${exposes} })] };`,
    'shell/webpack.config.js': `module.exports = { plugins: [new ModuleFederationPlugin({ name: 'shell', remotes: { cart: 'cart@http://x/r.js' } })] };`,
    'cart/package.json': `{ "name": "cart", "dependencies": { "@scope/ui": "workspace:*" } }`,
    'cart/src/Button.tsx': `import type { Props } from '@scope/ui';\nexport default (props: Props) => <button>{props.label}</button>;`,
    'packages/ui/package.json': JSON.stringify({ name: '@scope/ui', exports: { '.': { '@scope/source': './src/index.ts', types: './dist/index.d.ts', default: './dist/index.js' } } }),
    'packages/ui/src/index.ts': `export interface Props { label: string }`,
    'packages/ui/dist/index.d.ts': `export interface Props { label: string }`,
  });
  mkdirSync(join(root, 'cart/node_modules/@scope'), { recursive: true });
  symlinkSync(join(root, 'packages/ui'), join(root, 'cart/node_modules/@scope/ui'));
  assert.deepEqual(broken(root, { 'packages/ui/src/index.ts': `export interface Props { text: string }` }).places, ['shell/src/Header.tsx:3']);
});

test('reads spread exposes and remotes, and reports only the parts it could not read', (t) => {
  const root = workspace(t, {
    'cart/webpack.config.js': `const shared = ${exposes};\nmodule.exports = { plugins: [new ModuleFederationPlugin({ name: 'cart', exposes: { ...shared } })] };`,
    'shell/webpack.config.js': `const remotes = { cart: 'cart@http://x/r.js' };\nmodule.exports = { plugins: [new ModuleFederationPlugin({ name: 'shell', remotes: { ...remotes, ...getRemotes() } })] };`,
  });
  const { places, report } = broken(root, { 'cart/src/Button.tsx': button('text') });
  assert.deepEqual(places, ['shell/src/Header.tsx:3']);
  assert.deepEqual(report.warnings.filter((warning) => warning.includes('statically')), ['shell: could not read the config statically: getRemotes()']);
});

test('finds uses and breakages in the scripts of component files', (t) => {
  const root = workspace(t, {
    'cart/vite.config.ts': `export default { plugins: [federation({ name: 'cart', exposes: ${exposes} })] };`,
    'shell/astro.config.mjs': `export default { integrations: [moduleFederation({ name: 'shell', remotes: { cart: 'cart@http://x/r.js' } })] };`,
    'shell/src/App.vue': `<template>\n  <p>{{ text }}</p>\n</template>\n\n<script setup lang="ts">\nimport { formatPrice } from 'cart/formatPrice';\nconst text = formatPrice(1);\n</script>\n`,
    'shell/src/App.svelte': `<script lang="ts">\n  const load = async () => (await import('cart/formatPrice?inline')).formatPrice(1);\n</script>\n\n{#await load() then text}{text}{/await}\n`,
    'shell/src/page.astro': `---\nimport { formatPrice } from 'cart/formatPrice';\n---\n<p>{formatPrice(1)}</p>\n`,
    'shell/src/app.gts': `import { formatPrice } from 'cart/formatPrice';\nconst text = formatPrice(1);\n<template>\n  <p>{{text}} import('cart/Button')</p>\n</template>\n`,
  });
  const { places, report } = broken(root, { 'cart/src/formatPrice.ts': 'export const formatPrice = (value: string) => value;' });
  const inComponents = (files: { file: string; line: number }[]) => files.map(({ file, line }) => `${relative(root, file)}:${line}`).filter((place) => /\.(vue|svelte|astro|gts):/.test(place)).sort();
  assert.deepEqual(inComponents(report.hosts[0]!.usages), ['shell/src/App.svelte:2', 'shell/src/App.vue:6', 'shell/src/app.gts:1', 'shell/src/page.astro:2']);
  // Calls in .astro are in the template, so they are not checked.
  assert.deepEqual(places.filter((place) => !/\.tsx?:/.test(place)), ['shell/src/App.svelte:2', 'shell/src/App.vue:7', 'shell/src/app.gts:2']);
});

test('reads exposedDir and template tags in Nuxt, and finds uses of a deleted component', (t) => {
  const nuxt = (options: string) => `export default defineNuxtConfig({ pwa: { srcDir: 'sw' }, modules: ['@module-federation/nuxt'], moduleFederation: ${options} });`;
  const component = '<template><b /></template>';
  const root = workspace(t, {
    'cart/nuxt.config.ts': nuxt("{ config: { name: 'cart', exposes: { './formatPrice': '~/formatPrice' } } }"),
    'cart/app/formatPrice.ts': 'export const formatPrice = (value: number) => String(value);',
    'cart/app/components/exposed/product-card.vue': component,
    'cart/app/components/exposed/nested/Total.client.vue': component,
    'cart/app/components/Private.vue': component,
    // Uses the Nuxt 3 structure and has no name, so it gets the default, remote.
    'legacy/package.json': '{}',
    'legacy/nuxt.config.ts': nuxt("{ exposedDir: '@/components/shared', config: {} }"),
    'legacy/app/router.options.ts': 'export default {};',
    'legacy/components/shared/Badge.vue': component,
    // .nuxt has not been generated
    'shell/tsconfig.json': '{ "files": [], "references": [{ "path": "./.nuxt/tsconfig.app.json" }] }',
    'shell/nuxt.config.ts': nuxt("{ config: { name: 'shell', remotes: { cart: { name: 'cart', entry: 'x' } } } }"),
    'shell/app/app.vue': `<script setup lang="ts">
import { formatPrice } from 'cart/formatPrice';
const text = formatPrice(1) + '<RemoteTotal />';
</script>
<template>
  <!-- <RemoteTotal /> -->
  <RemoteProductCard :text="text" />
  <p><remote-product-card /><LazyRemoteTotal /></p>
  <RemotePrivate />
</template>
`,
  });
  const apps = loadApps(root, findEntries(root, ts.sys), ts.sys);
  assert.deepEqual(
    Object.fromEntries(apps.map((app) => [relative(root, app.dir), [app.name, [...app.exposes.keys()].sort()]])),
    { cart: ['cart', ['ProductCard', 'Total', 'formatPrice']], legacy: ['remote', ['Badge']], shell: ['shell', []] },
  );
  const inVue = (report: ReturnType<typeof broken>['report']) =>
    report.hosts.flatMap(({ usages }) => usages).filter(({ file }) => file.endsWith('app.vue')).map(({ line, column, expose, checked }) => [line, column, expose, checked]).sort();
  const { places, report } = broken(root, { 'cart/app/formatPrice.ts': 'export const formatPrice = (value: string) => value;' });
  assert.ok(places.includes('shell/app/app.vue:3'));
  assert.deepEqual(inVue(report), [[2, 29, 'formatPrice', true], [7, 3, 'ProductCard', false], [8, 29, 'Total', false], [8, 6, 'ProductCard', false]]);

  // The deleted file is only in the base.
  rmSync(join(root, 'cart/app/components/exposed/product-card.vue'));
  const base = new Map([[join(root, 'cart/app/components/exposed/product-card.vue'), component]]);
  const removed = checkRemote(root, 'cart', base).hosts.flatMap(({ breakages }) => breakages).filter(({ cause }) => cause.name === 'ProductCard');
  assert.deepEqual(removed.map(({ line, cause }) => [line, cause.kind]), [[7, 'expose'], [8, 'expose']]);

  // With two remotes, tags include the remote name. A remote outside this repository is known from remoteComponents.
  write(root, {
    'shell/nuxt.config.ts': nuxt("{ remoteComponents: { 'pay-ment': ['Form'] }, config: { name: 'shell', remotes: { cart: 'cart@http://x/r.js', 'pay-ment': 'pay@http://x/r.js' } } }"),
    'shell/app/app.vue': '<template><RemoteTotal /><RemoteCartTotal /><RemotePayMentForm /></template>',
  });
  assert.deepEqual(inVue(checkRemote(root, 'cart', new Map())), [[1, 26, 'Total', false]]);
  assert.deepEqual(inVue(checkRemote(root, 'pay', new Map())), [[1, 45, 'Form', false]]);
});

test('follows a changed type to the host when a remote re-exports it from another remote', (t) => {
  const config = (name: string, exposes: string, remotes: string) => `export default { plugins: [federation({ name: '${name}', exposes: ${exposes}, remotes: ${remotes} })] };`;
  const tsconfig = (paths = {}) => JSON.stringify({ compilerOptions: { target: 'es2022', module: 'esnext', moduleResolution: 'bundler', jsx: 'react-jsx', strict: true, paths }, include: ['src'] });
  const theme = (field: string) => `export interface Theme { ${field}: string }`;
  const root = workspace(t, {
    // shell → cart → ui → theme, and ui uses cart again.
    'theme/package.json': '{}',
    'theme/tsconfig.json': tsconfig(),
    'theme/vite.config.ts': config('theme', "{ './types': './src/types.ts' }", '{}'),
    'theme/src/types.ts': theme('color'),
    'ui/package.json': '{}',
    'ui/tsconfig.json': tsconfig({ '@/*': ['./src/*'] }),
    'ui/vite.config.ts': config('ui', "{ './Button': './src/Button' }", "{ theme: 'theme@x', cart: 'cart@x' }"),
    'ui/src/props.ts': `import type { Theme } from 'theme/types';\nexport interface Props { label: string; theme: Theme }`,
    'ui/src/Button.tsx': `import type { Props } from '@/props';\nimport { formatPrice } from 'cart/formatPrice';\nexport default (props: Props) => <b>{formatPrice(1)}{props.label}</b>;`,
    'cart/vite.config.ts': config('cart', "{ './Wrapped': './src/Wrapped', './Again': './src/Again', './formatPrice': './src/formatPrice.ts' }", "{ ui: 'ui@x' }"),
    'cart/src/Wrapped.tsx': `import Button from 'ui/Button';\nexport default (props: { title: string }) => <Button label={props.title} theme={{ color: '' }} />;`,
    'cart/src/Again.ts': `export { default } from 'ui/Button';`,
    // Declarations that stand in for downloaded types must not hide the actual types.
    'cart/src/remotes.d.ts': `declare module 'ui/Button' { const Button: any; export default Button; }`,
    'shell/vite.config.ts': config('shell', '{}', "{ cart: 'cart@x', ui: 'ui@x' }"),
    'shell/src/ui.d.ts': `declare module 'ui/Button' { const Button: any; export default Button; }`,
    'shell/src/Nested.tsx': `import Wrapped from 'cart/Wrapped';\nimport Again from 'cart/Again';\nexport default () => <><Wrapped title="a" />\n  <Again label="a" theme={{ color: '' }} /></>;`,
  });
  const places = (edits: Files) => broken(root, edits).places.filter((place) => place.includes('Nested'));
  assert.deepEqual(places({}), []);
  const ui = broken(root, { 'ui/src/props.ts': `import type { Theme } from 'theme/types';\nexport interface Props { text: string; theme: Theme }` });
  assert.deepEqual(ui.places, ['shell/src/Nested.tsx:4']);
  assert.deepEqual(ui.report.causedBy, [join(root, 'ui')]);
  assert.deepEqual(ui.report.exposes.filter(({ changed }) => changed).map(({ key }) => key), ['Again']);
  // Even if the inside of cart is edited to follow ui, the cause is ui.
  const followed = broken(root, {
    'ui/src/props.ts': `import type { Theme } from 'theme/types';\nexport interface Props { text: string; theme: Theme }`,
    'cart/src/Wrapped.tsx': `import Button from 'ui/Button';\nexport default (props: { title: string }) => <Button text={props.title} theme={{ color: '' }} />;`,
  });
  assert.deepEqual([followed.places, followed.report.causedBy], [['shell/src/Nested.tsx:4'], [join(root, 'ui')]]);
  const nested = broken(root, { 'theme/src/types.ts': theme('tone') });
  assert.deepEqual([nested.places, nested.report.causedBy], [['shell/src/Nested.tsx:4'], [join(root, 'theme')]]);
  // A change that does not show in the public types, and a change in cart itself
  assert.deepEqual(places({ 'ui/src/Button.tsx': `import type { Props } from '@/props';\nexport default (props: Props) => <i>{props.label}</i>;` }), []);
  const own = broken(root, { 'cart/src/Wrapped.tsx': `export default (props: { name: string }) => <b>{props.name}</b>;` });
  assert.deepEqual([own.places, own.report.causedBy], [['shell/src/Nested.tsx:3'], undefined]);
});

test('reads the UI library and build tool of an app', (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-stack-')));
  t.after(() => rmSync(root, { recursive: true }));
  const config = `export default { plugins: [federation({ name: 'app', remotes: {} })] };`;
  write(root, {
    'package.json': '{ "devDependencies": { "svelte": "^5.0.0" } }',
    // If no version is written, as with catalog, the installed version is read.
    'installed/package.json': '{ "dependencies": { "react": "catalog:", "next": "15.0.0" }, "devDependencies": { "vue": "3.0.0" } }',
    'installed/node_modules/react/package.json': '{ "version": "19.2.4" }',
    'installed/next.config.mjs': config,
    'declared/package.json': '{ "devDependencies": { "vue": "^3.2.45", "@rsbuild/core": "1.0.0", "@rspack/core": "1.0.0" } }',
    'declared/module-federation.config.ts': config,
    'hoisted/package.json': '{}',
    'hoisted/vite.config.ts': config,
  });
  const apps = loadApps(root, findEntries(root, ts.sys), ts.sys);
  assert.deepEqual(
    Object.fromEntries(apps.map((app) => [relative(root, app.dir), stackOf(app, ts.sys)])),
    { installed: ['React 19', 'Next.js'], declared: ['Vue 3', 'Rsbuild'], hoisted: ['Svelte 5', 'Vite'] },
  );
});
