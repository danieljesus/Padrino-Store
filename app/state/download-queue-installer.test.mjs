import assert from 'node:assert/strict';
import {register} from 'node:module';
import test from 'node:test';

register(new URL('./download-queue-test-loader.mjs', import.meta.url), import.meta.url);
const {createDownloadQueue} = await import('./download-queue.js');
const {BrowserRequired, needsBrowserAtOnce} = await import('./download-sources.js');

// On the console most sources are a PKG or name no format, so any of them may end in its installer,
// which takes one package at a time. Only that step waits its turn: the downloads run together.
const ROOT = '/data';
const game = {id: 'PPSA28000', title: 'Demo'};
const PS4_HEAD = '\x7FCNT' + '\x00\x01\xff\xfe'.repeat(15) + 'UP0001-CUSA12345_00-DEMOGAME00000000' + '\x00'.repeat(64);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, until = 2000) {
  for (const end = Date.now() + until; Date.now() < end; await sleep(5)) if (predicate()) return true;
  return false;
}

function harness({streamable = false, max = 4} = {}) {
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
    rename: (from, to) => { if (files.has(from)) { files.set(to, files.get(from)); files.delete(from); } },
    readDir: () => [],
    remove: path => { files.delete(path); },
    removeAsync: async path => { files.delete(path); dirs.delete(path); },
  };
  const deferred = (list, extra) => {
    let settle, fail;
    const done = new Promise((yes, no) => { settle = yes; fail = no; });
    done.catch(() => {});
    const item = {...extra, live: true, cancelled: false,
      finish(value) { item.live = false; settle(value); },
      refuse(message) { item.live = false; fail(new Error(message)); }};
    list.push(item);
    return {item, task: {done, snapshot: {state: 'downloading', written: 0}, subscribe: () => () => {},
      cancel() { if (item.live) { item.cancelled = true; item.refuse('cancelled'); } }}};
  };
  const transfers = [], installs = [];
  let maxInstalls = 0;
  const queue = createDownloadQueue({
    fs, dataDir: ROOT, platform: 'ps5', maxParallelDownloads: max, linking: {openURL: () => true},
    downloads: {enqueue: ({url, destination}) => {
      const {item, task} = deferred(transfers, {url});
      const finish = item.finish;
      item.finish = () => { files.set(destination, 'x'.repeat(4096)); finish({written: 4096}); };
      return task;
    }},
    packages: {install: request => {
      const {task} = deferred(installs, request);
      maxInstalls = Math.max(maxInstalls, installs.filter(item => item.live).length);
      return task;
    }},
    browserCapture: {capture: () => ({done: new Promise(() => {}), cancel() {}, subscribe: () => () => {}})},
    http: {request: async () => streamable ?
      {status: 206, ok: true, headers: {'content-range': 'bytes 0-4095/4096'}, text: async () => PS4_HEAD} :
      {status: 404, ok: false, headers: {}, text: async () => ''}},
    formats: {artifact: (release, where) => ({directory: where + '/downloads/files',
      destination: where + '/downloads/files/' + release.filename,
      nextAction: release.format === 'pkg' ? 'installer-required' : 'downloaded'})},
    notifications: {show() {}}, power: new Proxy({}, {get: () => () => {}}),
    sources: {resolve: async release => {
      if (needsBrowserAtOnce(release)) throw new BrowserRequired(release.url);
      return {url: release.url};
    }},
  });
  const live = list => list.filter(item => item.live);
  return {queue, transfers, installs, live, maxInstalls: () => maxInstalls,
    state: id => queue.snapshot().find(job => job.id === id)?.state,
    add: (n, format = 'pkg', host = `host${n}.example`) => queue.enqueue(game, {id: 's' + n, filename: `g${n}.pkg`,
      url: `https://${host}/g${n}.pkg`, format, sizeBytes: 4096, requiresBrowser: host === 'datanodes.to'}, ROOT)};
}

test('on the console packages and files of no known format download together', async () => {
  const h = harness();
  h.add(1, 'pkg'); h.add(2, 'binary'); h.add(3, 'binary'); h.add(4, 'pkg'); h.add(5, 'pkg');
  assert.ok(await waitFor(() => h.live(h.transfers).length === 4), `${h.live(h.transfers).length} at once`);
  await sleep(40);
  assert.equal(h.live(h.transfers).length, 4, 'the cap still holds');
});

test('packages that finish together are installed one at a time', async () => {
  const h = harness();
  const ids = [h.add(1), h.add(2), h.add(3)];
  assert.ok(await waitFor(() => h.transfers.length === 3));
  h.transfers.forEach(item => item.finish());
  for (let n = 1; n <= 3; n++) {
    assert.ok(await waitFor(() => h.installs.length === n));
    await sleep(30);
    assert.equal(h.installs.length, n);
    if (n === 1) h.installs[0].refuse('refused'); else h.installs[n - 1].finish();
  }
  assert.ok(await waitFor(() => ids.slice(1).every(id => h.state(id) === 'installed')));
  assert.equal(h.state(ids[0]), 'installer-required', 'a refused one lets the next through');
  assert.equal(h.maxInstalls(), 1);
});

test('links handed to the console go one at a time, next to a running install', async () => {
  const h = harness({streamable: true});
  h.add(1); h.add(2);
  assert.ok(await waitFor(() => h.installs.length === 1));
  await sleep(40);
  assert.equal(h.installs.length, 1);
  while (h.live(h.installs).length || h.live(h.transfers).length < 2) {
    h.live(h.installs)[0]?.refuse('refused');
    await sleep(10);
    if (h.installs.length > 20) break;
  }
  assert.equal(h.maxInstalls(), 1);
  assert.equal(h.live(h.transfers).length, 2, 'both refused links download here instead');
});

test('a job cancelled while it waits for the installer leaves the line', async () => {
  const h = harness();
  const ids = [h.add(1), h.add(2), h.add(3)];
  assert.ok(await waitFor(() => h.transfers.length === 3));
  h.transfers.forEach(item => item.finish());
  assert.ok(await waitFor(() => h.installs.length === 1 && ids.every(id => h.state(id) === 'installing')));
  await h.queue.cancel(ids[1]);
  assert.ok(await waitFor(() => h.state(ids[1]) !== 'installing' && h.state(ids[1]) !== 'pausing'));
  h.installs[0].finish();
  assert.ok(await waitFor(() => h.installs.length === 2));
  h.installs[1].finish();
  assert.ok(await waitFor(() => h.state(ids[2]) === 'installed'));
});

test('a file already here installs with every download slot taken', async () => {
  const h = harness({max: 1});
  const id = h.add(1);
  assert.ok(await waitFor(() => h.transfers.length === 1));
  h.transfers[0].finish();
  assert.ok(await waitFor(() => h.installs.length === 1));
  h.installs[0].refuse('refused');
  assert.ok(await waitFor(() => h.state(id) === 'installer-required'));
  h.add(2, 'binary');
  assert.ok(await waitFor(() => h.live(h.transfers).length === 1));
  h.queue.install(id);
  assert.ok(await waitFor(() => h.installs.length === 2));
});

test('opening a verification pauses downloads but not an install', async () => {
  const h = harness();
  const installing = h.add(1), downloading = h.add(2);
  assert.ok(await waitFor(() => h.transfers.length === 2));
  h.transfers[0].finish();
  assert.ok(await waitFor(() => h.installs.length === 1));
  const check = h.add(3, 'pkg', 'datanodes.to');
  assert.ok(await waitFor(() => h.state(check) === 'awaiting-browser'));
  h.queue.openBrowser(check);
  assert.ok(await waitFor(() => h.state(downloading) === 'paused'));
  assert.equal(h.installs[0].cancelled, false);
  assert.equal(h.state(installing), 'installing');
});

test('closing a verification starts what was queued meanwhile', async () => {
  const h = harness();
  const check = h.add(1, 'pkg', 'datanodes.to');
  assert.ok(await waitFor(() => h.state(check) === 'awaiting-browser'));
  h.queue.openBrowser(check);
  const waiting = h.add(2, 'binary');
  await sleep(30);
  assert.equal(h.state(waiting), 'queued');
  h.queue.cancelBrowserCapture(check);
  assert.ok(await waitFor(() => h.live(h.transfers).length === 1), h.state(waiting));
  assert.equal(h.state(check), 'awaiting-browser');
});
