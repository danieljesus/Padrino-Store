import assert from 'node:assert/strict';
import {register} from 'node:module';
import test from 'node:test';

register(new URL('./download-queue-test-loader.mjs', import.meta.url), import.meta.url);
const {createDownloadQueue} = await import('./download-queue.js');
const {BrowserRequired} = await import('./download-sources.js');

// On the console, the browser used to pass a service's human check will not open while a transfer is
// running: the app cancels the capture ("cancelled by the app"). Before downloads ran in parallel this
// never bit, because a verification was only ever reached with the queue otherwise idle. Now a running
// download must step aside for a verification and come back on its own once it closes, so several
// services can each be verified and then left downloading together overnight.
const ROOT = '/data';

function harness({bytes = 4096, settleDelayMs = 0} = {}) {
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
      let settle, fail, over = false;
      const done = new Promise((res, rej) => { settle = res; fail = rej; });
      const entry = {run() { if (over) return; over = true; files.set(destination, 'x'.repeat(bytes)); inFlight--; settle({written: bytes}); }};
      pending.push(entry);
      return {
        done,
        snapshot: {state: 'downloading'},
        subscribe: listener => { listener({state: 'downloading', written: 0, total: bytes}); return () => {}; },
        // Cancelling a transfer (as a pause does) ends its promise, the way the native engine does.
        // settleDelayMs mimics the native lane taking a moment to tear its connections down: the job
        // stays "pausing" until then, so a test can see whether a capture waits for it.
        cancel() {
          if (over) return; over = true;
          const i = pending.indexOf(entry); if (i >= 0) pending.splice(i, 1);
          const stop = () => { inFlight--; fail(new Error('cancelled')); };
          if (settleDelayMs) setTimeout(stop, settleDelayMs); else stop();
        },
      };
    },
  };
  let captureCalls = 0, inFlightAtFirstCapture = null;
  const browserCapture = {
    capture(opts) {
      captureCalls++;
      if (inFlightAtFirstCapture === null) inFlightAtFirstCapture = inFlight;
      let fail;
      const done = new Promise((_res, rej) => { fail = rej; });
      return {
        opts, done,
        // armedCapture resolves as soon as a non-"queued" snapshot arrives.
        subscribe(cb) { cb({state: 'capturing'}); return () => {}; },
        cancel() { fail(new Error('cancelled by the app')); },
      };
    },
  };
  const formats = {artifact: (release, where) => ({
    directory: where + '/downloads/files',
    destination: where + '/downloads/files/' + release.filename,
    nextAction: 'downloaded',
  })};
  const queue = createDownloadQueue({
    fs, downloads, formats, browserCapture, linking: {openURL: () => true},
    dataDir: ROOT, platform: 'desktop',
    notifications: {show() {}}, power: new Proxy({}, {get: () => () => {}}),
    sources: {resolve: async release => {
      if (release.requiresBrowser) throw new BrowserRequired(release.browserUrl || release.url);
      return {url: release.url};
    }},
  });
  return {
    queue, files,
    settleAll: () => { while (pending.length) pending.shift().run(); },
    inFlight: () => inFlight,
    captureCalls: () => captureCalls,
    inFlightAtFirstCapture: () => inFlightAtFirstCapture,
    state: id => queue.snapshot().find(job => job.id === id)?.state,
    job: id => queue.snapshot().find(job => job.id === id),
  };
}

const game = {id: 'PPSA28000', title: 'Demo'};
// A plain direct host (Vikingfile /d/): downloads straight away.
const direct = (n, host) => ({id: 'd' + n, filename: 'g' + n + '.pkg', url: 'https://' + host + '/d/' + n, format: 'pkg', sizeBytes: 4096});
// A host whose link is only reachable after the browser check (Akirabox): lands on awaiting-browser.
const browser = (n, host) => ({id: 'b' + n, filename: 'g' + n + '.pkg', url: 'https://' + host + '/' + n, browserUrl: 'https://' + host + '/' + n, requiresBrowser: true, format: 'pkg', sizeBytes: 4096});

async function waitFor(predicate, until = 2000) {
  for (const end = Date.now() + until; Date.now() < end;) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return false;
}

test('a browser verification pauses the running download and resumes it once the verification closes', async () => {
  const h = harness();
  const a = h.queue.enqueue(game, direct(1, 'vikingfile.com'), ROOT);
  const b = h.queue.enqueue(game, browser(2, 'akirabox.com'), ROOT);
  // A is downloading; B needs the browser check.
  assert.equal(await waitFor(() => h.inFlight() === 1 && h.state(b) === 'awaiting-browser'), true,
    'setup: A should download while B waits for the browser');
  // Open B's verification: A must step aside so the console's browser can open.
  h.queue.openBrowser(b);
  assert.equal(await waitFor(() => h.state(a) === 'paused' && h.job(b).captureState === 'capturing'), true,
    'the running download was not paused for the verification');
  assert.equal(h.inFlight(), 0, 'a transfer was still running while the verification was open');
  // The verification closes (captured, cancelled or failed): A comes back by itself.
  h.queue.cancelBrowserCapture(b);
  assert.equal(await waitFor(() => h.inFlight() === 1 && h.state(a) !== 'paused'), true,
    'the paused download did not resume after the verification closed');
  h.settleAll();
});

test('no queued download starts while a verification is open, and both run once it closes', async () => {
  const h = harness();
  const a = h.queue.enqueue(game, direct(1, 'vikingfile.com'), ROOT);
  const b = h.queue.enqueue(game, browser(2, 'akirabox.com'), ROOT);
  assert.equal(await waitFor(() => h.inFlight() === 1 && h.state(b) === 'awaiting-browser'), true, 'setup');
  h.queue.openBrowser(b);
  assert.equal(await waitFor(() => h.state(a) === 'paused'), true, 'A should pause for the verification');
  // A third download from a different service is queued while the browser check is open.
  const c = h.queue.enqueue(game, direct(3, 'datanodes.to'), ROOT);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(h.inFlight(), 0, 'a queued download started while the verification was open');
  assert.equal(h.state(c), 'queued', 'the new download should wait until the verification closes');
  // Close the verification: A resumes AND C starts, both services at once.
  h.queue.cancelBrowserCapture(b);
  assert.equal(await waitFor(() => h.inFlight() === 2), true,
    'A and C should both download once the verification closed');
  h.settleAll();
});

test('the capture does not arm until the held download has fully stopped transferring', async () => {
  // The native lane takes a moment to tear its 64 connections down; the capture must wait for that.
  const h = harness({settleDelayMs: 150});
  const a = h.queue.enqueue(game, direct(1, 'vikingfile.com'), ROOT);
  const b = h.queue.enqueue(game, browser(2, 'akirabox.com'), ROOT);
  assert.equal(await waitFor(() => h.inFlight() === 1 && h.state(b) === 'awaiting-browser'), true, 'setup');
  h.queue.openBrowser(b);
  // The payload must be armed only once nothing is transferring (the hardware-unusable window is
  // exactly a capture armed while a real download is still being cancelled).
  assert.equal(await waitFor(() => h.captureCalls() >= 1, 3000), true, 'the capture never armed');
  assert.equal(h.inFlightAtFirstCapture(), 0, 'the capture armed while a download was still transferring');
  h.queue.cancelBrowserCapture(b);
  h.settleAll();
});
