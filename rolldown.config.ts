import { defineConfig } from 'rolldown';

export default defineConfig([
  { input: 'src/serve.ts', platform: 'node', transform: { target: 'node20.11' }, output: { file: 'dist/serve.js', format: 'esm' } },
  // TypeScript를 함께 묶으므로 CommonJS로 만든다.
  { input: 'src/worker.ts', platform: 'node', transform: { target: 'node20' }, output: { file: 'dist/worker.cjs', format: 'cjs' } },
  { input: 'src/page.ts', platform: 'browser', transform: { target: ['chrome123', 'safari17.5', 'firefox120'] }, output: { file: 'dist/page.js', format: 'iife' } },
]);
