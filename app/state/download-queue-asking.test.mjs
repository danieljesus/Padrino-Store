import assert from 'node:assert/strict';
import {register} from 'node:module';
import test from 'node:test';

register(new URL('./download-queue-test-loader.mjs', import.meta.url), import.meta.url);
const {createDownloadQueue} = await import('./download-queue.js');
const {BrowserRequired, needsBrowserAtOnce} = await import('./download-sources.js');

// Asking a source what it is (its file's link, or a browser check to pass) takes no download slot:
// a check to pass shows at once instead of waiting hours behind the downloads that are running.
const ROOT = '/data';
const game = {id: 'PPSA28000', title: 'Demo'};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, until = 2000) {
  for (const end = Date.now() + until; Date.now() < end; await sleep(5)) if (predicate()) return true;
  return false;
}

function harness({resolve, platform = 'desktop', max = 1, browserCapture, busyRetryDelays} = {}) {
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
  const transfers = [], asked = [];
  let asking = 0, maxAsking = 0;
  const downloads = {enqueue({url, destination}) {
    let settle, fail;
    const done = new Promise((yes, no) => { settle = yes; fail = no; });
    const transfer = {url, live: true,
      finish() { files.set(destination, 'x'.repeat(4096)); transfer.live = false; settle({written: 4096}); }};
    transfers.push(transfer);
    return {done, snapshot: {state: 'downloading'}, subscribe: () => () => {},
      cancel() { if (transfer.live) { transfer.live = false; fail(new Error('Download cancelled')); } }};
  }};
  const queue = createDownloadQueue({
    fs, downloads, dataDir: ROOT, platform, maxParallelDownloads: max, browserCapture, linking: {openURL: () => true}, busyRetryDelays,
    ...(platform === 'ps5' ? {packages: {}} : {}),
    http: {request: async () => ({status: 404, ok: false, headers: {}, text: async () => ''})},
    formats: {artifact: (release, where) => ({directory: where + '/downloads/files',
      destination: where + '/downloads/files/' + release.filename, nextAction: 'downloaded'})},
    notifications: {show() {}}, power: new Proxy({}, {get: () => () => {}}),
    sources: {resolve: async (release, options) => {
      asked.push(release.url);
      maxAsking = Math.max(maxAsking, ++asking);
      try {
        if (needsBrowserAtOnce(release)) throw new BrowserRequired(release.url);
        return await (resolve ? resolve(release, options) : {url: release.url});
      } finally { asking--; }
    }},
  });
  return {queue, transfers, asked, maxAsking: () => maxAsking,
    live: () => transfers.filter(item => item.live).map(item => item.url),
    state: id => queue.snapshot().find(job => job.id === id)?.state,
    add: release => queue.enqueue(game, release, ROOT)};
}
const file = (id, url, more) => ({id, filename: id + '.exfat', url, format: 'exfat', sizeBytes: 4096, ...more});
const busyHost = file('big', 'https://archive.org/download/a/big.exfat');
const check = async release => { throw new BrowserRequired(release.url); };

test('a source that is a browser check shows it at once with every slot taken', async () => {
  const h = harness();
  h.add(busyHost);
  assert.ok(await waitFor(() => h.live().length === 1));
  const ids = [h.add(file('n1', 'https://datanodes.to/a/1')), h.add(file('n2', 'https://datanodes.to/a/2')),
    h.add(file('ak', 'https://akirabox.com/x/file', {requiresBrowser: true}))];
  assert.ok(await waitFor(() => ids.every(id => h.state(id) === 'awaiting-browser')), ids.map(h.state).join());
  assert.deepEqual(h.live(), [busyHost.url], 'the running download goes on alone');
});

test('a page that has to be asked reaches its check with every slot taken, even on a busy host', async () => {
  const h = harness({resolve: release => release.requiresBrowser ? check(release) : {url: release.url}});
  h.add(file('v0', 'https://vikingfile.com/d/direct'));
  assert.ok(await waitFor(() => h.live().length === 1));
  const id = h.add(file('v1', 'https://vikingfile.com/f/one', {requiresBrowser: true}));
  assert.ok(await waitFor(() => h.state(id) === 'awaiting-browser'), h.state(id));
});

test('on the console a download the installer may take does not hold a check back', async () => {
  const h = harness({platform: 'ps5', max: 4});
  h.add({...busyHost, format: 'binary'});
  assert.ok(await waitFor(() => h.live().length === 1));
  const id = h.add(file('n1', 'https://datanodes.to/a/1', {format: 'binary'}));
  assert.ok(await waitFor(() => h.state(id) === 'awaiting-browser'), h.state(id));
});

test('a source answered with no slot free waits once, and asks for a fresh link when it gets one', async () => {
  let n = 0;
  const h = harness({resolve: () => ({url: 'https://cdn.example/' + ++n})});
  h.add(busyHost);
  assert.ok(await waitFor(() => h.live().length === 1));
  const url = 'https://filekeeper.net/abcdefghijkl';
  const id = h.add(file('fk', url));
  assert.ok(await waitFor(() => h.asked.length === 1));
  await sleep(100);
  assert.equal(h.state(id), 'queued');
  assert.equal(h.asked.length, 1, 'it must not ask over and over while it waits');
  h.transfers[0].finish();
  assert.ok(await waitFor(() => h.live().length === 1));
  assert.deepEqual(h.live(), ['https://cdn.example/2'], 'the link of hours ago is not used');
});

test('answers that arrive together never exceed the slots', async () => {
  const h = harness({max: 2, resolve: async release => { await sleep(20); return {url: release.url}; }});
  for (const url of ['https://mediafire.com/file/1', 'https://filekeeper.net/abcdefghijkl', 'https://rootz.so/d/abcd', 'https://vikingfile.com/f/1'])
    h.add(file('s' + h.queue.snapshot().length, url));
  assert.ok(await waitFor(() => h.asked.length >= 4));
  await sleep(100);
  assert.equal(h.live().length, 2);
  while (h.transfers.some(item => item.live)) { h.transfers.find(item => item.live).finish(); await sleep(60); assert.ok(h.live().length <= 2); }
  assert.equal(h.transfers.length, 4, 'all of them download in the end');
});

test('one host is asked one question at a time', async () => {
  const h = harness({resolve: async release => { await sleep(20); return check(release); }});
  const ids = [1, 2, 3].map(n => h.add(file('v' + n, 'https://vikingfile.com/f/' + n, {requiresBrowser: true})));
  assert.ok(await waitFor(() => ids.every(id => h.state(id) === 'awaiting-browser')));
  assert.equal(h.maxAsking(), 1);
});

test('FileKeeper is not asked for a file while it is already sending one', async () => {
  const h = harness({max: 4});
  h.add(file('f1', 'https://filekeeper.net/abcdefghijkl'));
  assert.ok(await waitFor(() => h.live().length === 1));
  h.add(file('f2', 'https://filekeeper.net/abcdefghijkm', {requiresBrowser: true}));
  await sleep(60);
  assert.equal(h.asked.length, 1);
  h.transfers[0].finish();
  assert.ok(await waitFor(() => h.transfers.length === 2));
});

test('while a verification is open pages are not asked, but known checks still show', async () => {
  const h = harness({resolve: check, browserCapture: {capture: () => ({done: new Promise(() => {}), cancel() {}, subscribe: () => () => {}})}});
  const open = h.add(file('ak', 'https://akirabox.com/x/file', {requiresBrowser: true}));
  assert.ok(await waitFor(() => h.state(open) === 'awaiting-browser'));
  h.queue.openBrowser(open);
  const before = h.asked.length;
  const node = h.add(file('n1', 'https://datanodes.to/a/1'));
  const page = h.add(file('m1', 'https://mediafire.com/file/1'));
  assert.ok(await waitFor(() => h.state(node) === 'awaiting-browser'));
  await sleep(50);
  assert.ok(h.queue.snapshot().find(job => job.id === open).captureState, 'the verification is still open');
  assert.equal(h.state(page), 'queued');
  assert.equal(h.asked.slice(before).includes('https://mediafire.com/file/1'), false);
});

test('a busy host answers the question with its wait, and a pause stops the question', async () => {
  let first = true;
  const h = harness({busyRetryDelays: [40], resolve: async (release, {signal}) => {
    if (release.id === 'slow') return new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('Cancelled.'))));
    if (first) { first = false; throw new Error('Provider HTTP 503.'); }
    return check(release);
  }});
  const busy = h.add(file('m1', 'https://mediafire.com/file/1'));
  assert.ok(await waitFor(() => h.state(busy) === 'awaiting-browser'), h.state(busy));
  const slow = h.add(file('slow', 'https://rootz.so/d/abcd'));
  assert.ok(await waitFor(() => h.state(slow) === 'resolving'));
  h.queue.pause(slow);
  assert.ok(await waitFor(() => h.state(slow) === 'paused'));
});

test('a game in volumes shows its check at once and holds one slot for all of its volumes', async () => {
  const set = (id, host) => file(id, undefined, {format: 'rar', parts: [1, 2].map(number => ({number,
    sources: [{url: `https://${host}/${id}${number}`, sizeBytes: 4096}]}))});
  const h = harness();
  const first = h.add(set('fs', 'mediafire.com'));
  assert.ok(await waitFor(() => h.live().length === 1), h.state(first));
  const second = h.add(set('dn', 'datanodes.to'));
  assert.ok(await waitFor(() => h.state(second) === 'awaiting-browser'), h.state(second));
  h.add(busyHost);
  h.transfers[0].finish();
  assert.ok(await waitFor(() => h.transfers.length === 2));
  assert.equal(h.live()[0], 'https://mediafire.com/fs2', 'its next volume comes before another download');
});
