import assert from 'node:assert/strict';
import {register} from 'node:module';
import test from 'node:test';

register(new URL('./download-queue-test-loader.mjs', import.meta.url), import.meta.url);
const {createDownloadQueue} = await import('./download-queue.js');

// Several overnight downloads from DIFFERENT services should run at the same time, sharing the
// engine's connection pool, instead of one strictly after another. Downloads from the SAME host stay
// serial so one host is never asked for two files at once. The engine (native) already runs jobs in
// parallel; these tests pin the queue (JS) behaviour that feeds it more than one job.
const ROOT = '/data';

function harness({bytes = 4096} = {}) {
  const files = new Map();
  const dirs = new Set([ROOT, ROOT + '/downloads', ROOT + '/downloads/files']);
  const fs = {
    exists: path => dirs.has(path) || files.has(path),
    stat: path => dirs.has(path) ? {isDirectory: true, device: 'dev1', inode: 'root', modified: 0} :
      files.has(path) ? {isFile: true, size: String(files.get(path)).length, modified: 0} : null,
    diskUsage: () => ({free: 1024 ** 4}),
    mkdir: path => { dirs.add(path); },
    writeFile: (path, data) => { files.set(path, data); },
    readFile: path => files.get(path) ?? '',
    rename: (source, target) => { if (files.has(source)) { files.set(target, files.get(source)); files.delete(source); } },
    readDir: () => [],
    remove: path => { files.delete(path); },
    removeAsync: async path => { files.delete(path); dirs.delete(path); },
  };
  let inFlight = 0, maxInFlight = 0;
  const pending = [];
  const downloads = {
    enqueue({destination}) {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      let settle;
      const done = new Promise(resolve => { settle = resolve; });
      pending.push(() => { files.set(destination, 'x'.repeat(bytes)); inFlight--; settle({written: bytes}); });
      return {done, snapshot: {state: 'downloading'}, subscribe: () => () => {}, cancel: () => {}};
    },
  };
  // Each release keeps its own host so the queue can tell services apart.
  const formats = {artifact: (release, where) => ({
    directory: where + '/downloads/files',
    destination: where + '/downloads/files/' + release.filename,
    nextAction: 'downloaded',
  })};
  const queue = createDownloadQueue({
    fs, downloads, formats, dataDir: ROOT, platform: 'desktop',
    notifications: {show() {}}, power: {keepAwake() {}},
    sources: {resolve: async release => ({url: release.url})},
  });
  return {queue, files, settleAll: () => { while (pending.length) pending.shift()(); }, inFlight: () => inFlight, maxInFlight: () => maxInFlight};
}

const game = {id: 'PPSA28000', title: 'Demo'};
function release(n, host) {
  return {id: 'source-' + n, filename: 'game' + n + '.pkg', url: 'https://' + host + '/file/' + n, format: 'pkg', sizeBytes: 4096};
}

async function waitFor(predicate, until = 2000) {
  for (const end = Date.now() + until; Date.now() < end;) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return false;
}

test('two downloads from different services run at the same time', async () => {
  const h = harness();
  h.queue.enqueue(game, release(1, 'vikingfile.com'), ROOT);
  h.queue.enqueue(game, release(2, 'datanodes.to'), ROOT);
  // Both should be handed to the engine before either one finishes.
  const both = await waitFor(() => h.maxInFlight() >= 2, 2000);
  h.settleAll();
  assert.equal(both, true, 'the second service waited for the first instead of running alongside it');
  assert.equal(h.maxInFlight(), 2, 'both services downloaded at once');
});

test('two downloads from the SAME service stay one at a time', async () => {
  const h = harness();
  h.queue.enqueue(game, release(1, 'vikingfile.com'), ROOT);
  h.queue.enqueue(game, release(2, 'vikingfile.com'), ROOT);
  // Give the queue a moment; it must not run two transfers against one host.
  await waitFor(() => h.inFlight() >= 1, 2000);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(h.maxInFlight(), 1, 'one host was asked for two files at once');
  h.settleAll();
});
