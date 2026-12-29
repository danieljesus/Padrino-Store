import assert from 'node:assert/strict';
import {register} from 'node:module';
import test from 'node:test';

register(new URL('./download-queue-test-loader.mjs', import.meta.url), import.meta.url);
const {createDownloadQueue} = await import('./download-queue.js');
const {BrowserRequired} = await import('./download-sources.js');

// Changing the source of a download used to just remove the existing job, so a job the player was on
// (awaiting a browser check, paused or failed, with nothing written) either vanished or, once the new
// source was re-added by hand, sat queued. changeSource moves it to the picked host instead: the old
// job goes, a fresh one for the new source is queued and reaches its own browser check if it needs one.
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
  let inFlight = 0;
  const pending = [];
  const downloads = {
    enqueue({destination}) {
      inFlight++;
      let settle;
      const done = new Promise(resolve => { settle = resolve; });
      pending.push(() => { files.set(destination, 'x'.repeat(bytes)); inFlight--; settle({written: bytes}); });
      return {done, snapshot: {state: 'downloading'}, subscribe: () => () => {}, cancel: () => {}};
    },
  };
  const formats = {artifact: (release, where) => ({
    directory: where + '/downloads/files',
    destination: where + '/downloads/files/' + release.filename,
    nextAction: 'downloaded',
  })};
  const queue = createDownloadQueue({
    fs, downloads, formats, dataDir: ROOT, platform: 'desktop',
    notifications: {show() {}}, power: new Proxy({}, {get: () => () => {}}),
    sources: {resolve: async release => {
      if (release.requiresBrowser) throw new BrowserRequired(release.browserUrl || release.url);
      return {url: release.url};
    }},
  });
  return {
    queue,
    settleAll: () => { while (pending.length) pending.shift()(); },
    inFlight: () => inFlight,
    ids: () => queue.snapshot().map(job => job.id),
    job: id => queue.snapshot().find(job => job.id === id),
  };
}

const game = {id: 'PPSA28000', title: 'Demo'};
// Each release keeps its own id (so the job id, game.id/release.id, differs per source), its own host
// and its own file name.
const browser = (idp, host) => ({id: idp, filename: idp + '.pkg', url: 'https://' + host + '/' + idp, browserUrl: 'https://' + host + '/' + idp, requiresBrowser: true, format: 'pkg', sizeBytes: 4096});
const direct = (idp, host) => ({id: idp, filename: idp + '.pkg', url: 'https://' + host + '/d/' + idp, format: 'pkg', sizeBytes: 4096});

async function waitFor(predicate, until = 2000) {
  for (const end = Date.now() + until; Date.now() < end;) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return false;
}

test('changing the source of an awaiting-browser job moves it to the new host instead of dropping it', async () => {
  const h = harness();
  const a = h.queue.enqueue(game, browser('vikA', 'datanodes.to'), ROOT);
  assert.equal(await waitFor(() => h.job(a)?.state === 'awaiting-browser'), true, 'first source should await the browser');
  // Change to a different host for the same game.
  const b = h.queue.changeSource(a, browser('vikB', 'akirabox.com'), game);
  assert.notEqual(b, a, 'the re-sourced job gets a new id');
  assert.equal(h.ids().includes(a), false, 'the old job is gone');
  assert.equal(h.ids().includes(b), true, 'the new job is in the queue (it did not vanish)');
  // The new source runs through to its own browser check.
  assert.equal(await waitFor(() => h.job(b)?.state === 'awaiting-browser'), true, 'the new source should reach its own browser check');
});

test('changing the source to a direct host leaves a job that downloads, not one stuck queued', async () => {
  const h = harness();
  const a = h.queue.enqueue(game, browser('vikA', 'datanodes.to'), ROOT);
  assert.equal(await waitFor(() => h.job(a)?.state === 'awaiting-browser'), true, 'setup');
  const b = h.queue.changeSource(a, direct('dirB', 'vikingfile.com'), game);
  assert.equal(await waitFor(() => h.inFlight() === 1), true, 'the new direct source should start downloading, not sit queued');
  h.settleAll();
});

test('a new source the queue refuses leaves the job on the one it had', async () => {
  const h = harness();
  const a = h.queue.enqueue(game, browser('vikA', 'datanodes.to'), ROOT);
  assert.equal(await waitFor(() => h.job(a)?.state === 'awaiting-browser'), true, 'setup');
  assert.throws(() => h.queue.changeSource(a, {...direct('dirB', 'vikingfile.com'), unavailableReason: 'Gone.'}, game), /Gone/);
  assert.deepEqual(h.ids(), [a], 'the old row must not be lost');
  assert.equal(h.job(a).state, 'awaiting-browser');
});

test('changeSource never throws away a job that has already downloaded bytes or is running', async () => {
  const h = harness();
  const a = h.queue.enqueue(game, direct('dirA', 'vikingfile.com'), ROOT);
  assert.equal(await waitFor(() => h.inFlight() === 1), true, 'the job is downloading');
  // A running download is not re-sourced: the call is a no-op and keeps the job.
  const same = h.queue.changeSource(a, browser('vikB', 'akirabox.com'), game);
  assert.equal(same, a, 'an active download is not re-sourced');
  assert.equal(h.ids().includes(a), true, 'the running job is kept');
  h.settleAll();
});
