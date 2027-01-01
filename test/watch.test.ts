import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { watchSources } from '../src/watch.ts';

for (const perDirectory of [false, true]) {
  test(`tells saves apart from added and removed files (${perDirectory ? 'watching each folder' : 'recursive watch'})`, async (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mf-watch-')));
    const path = (file: string) => join(root, file);
    mkdirSync(path('app/src'), { recursive: true });
    mkdirSync(path('node_modules/x'), { recursive: true });
    writeFileSync(path('app/src/a.ts'), '1');
    await sleep(300); // Keep events of the files created during setup out of the results.

    let events: [files: string[], structural: boolean][] = [];
    const stop = watchSources(root, (files, structural) => events.push([files.map((file) => relative(root, file)).sort(), structural]), perDirectory);
    t.after(() => {
      stop();
      rmSync(root, { recursive: true });
    });
    const after = async (change: () => void) => {
      events = [];
      change();
      await sleep(600);
      return { files: [...new Set(events.flatMap(([files]) => files))].sort(), structural: events.some(([, structural]) => structural) };
    };
    await after(() => {});

    const same = { files: ['app/src/a.ts'], structural: false };
    assert.deepEqual(await after(() => writeFileSync(path('app/src/a.ts'), '2')), same);
    // Saving by writing a temporary file and renaming it is a content change too.
    assert.deepEqual(await after(() => {
      writeFileSync(path('app/src/a.ts.tmp'), '3');
      renameSync(path('app/src/a.ts.tmp'), path('app/src/a.ts'));
    }), same);
    assert.deepEqual(await after(() => {
      mkdirSync(path('app/new/deep'), { recursive: true });
      writeFileSync(path('app/new/deep/b.ts'), '1');
    }), { files: ['app/new/deep/b.ts'], structural: true });
    assert.deepEqual(await after(() => writeFileSync(path('app/new/deep/b.ts'), '2')), { files: ['app/new/deep/b.ts'], structural: false });
    assert.deepEqual(await after(() => renameSync(path('app/new'), path('app/moved'))), { files: ['app/moved/deep/b.ts', 'app/new/deep/b.ts'], structural: true });
    assert.deepEqual(await after(() => rmSync(path('app/moved'), { recursive: true })), { files: ['app/moved/deep/b.ts'], structural: true });
    assert.deepEqual(await after(() => {
      writeFileSync(path('node_modules/x/c.ts'), '1');
      writeFileSync(path('app/readme.md'), '1');
    }), { files: [], structural: false });
  });
}
