// Run with: node --test web/test/   (Node 18+, no dependencies)
// bridge.js (page side) talking to fetcher.html's script (frame side) over a real MessageChannel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { portFetch } from '../bridge.js';
import { getProgram, getEpisodeList } from '../ruvdl.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, '..', 'fetcher.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];

// Runs fetcher.html's script with a fake fetch and returns the page's fetch()
function connect(fakeFetch) {
  const listeners = [];
  const parent = { posted: [], postMessage(msg) { this.posted.push(msg); } };
  new Function('addEventListener', 'parent', 'fetch', script)(
    (type, fn) => listeners.push(fn), parent, fakeFetch);
  assert.deepEqual(parent.posted, ['ruv-dl-fetcher-ready']);
  const { port1, port2 } = new MessageChannel();
  // Messages from anyone but the parent are ignored
  for (const fn of listeners) fn({ source: {}, data: 'ruv-dl-port', ports: [port2] });
  for (const fn of listeners) fn({ source: parent, data: 'ruv-dl-port', ports: [port2] });
  const fetchFn = portFetch(port1);
  fetchFn.close = () => { port1.close(); port2.close(); };
  return fetchFn;
}

// A body that hands out `chunks` one at a time and counts how many it gave
function countingBody(chunks) {
  const source = { given: 0 };
  source.stream = new ReadableStream({
    pull(controller) {
      if (source.given < chunks.length) controller.enqueue(chunks[source.given++]);
      else controller.close();
    },
  }, { highWaterMark: 0 });
  return source;
}

test('fetcher.html: the CSP hash matches its script', () => {
  const hash = crypto.createHash('sha256').update(script).digest('base64');
  assert.ok(html.includes(`'sha256-${hash}'`), `CSP should allow 'sha256-${hash}'`);
  assert.ok(!script.includes('\r'), 'fetcher.html must have LF line endings');
});

test('bridge: status, headers and body come through', async () => {
  const f = connect(async () => new Response('#EXTM3U\n', {
    status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' },
  }));
  try {
    const res = await f('https://ruv-vod.akamaized.net/x.m3u8');
    assert.equal(res.status, 200);
    assert.equal(res.ok, true);
    assert.equal(res.headers.get('content-type'), 'application/vnd.apple.mpegurl');
    assert.equal(await res.text(), '#EXTM3U\n');
  } finally { f.close(); }
});

test('bridge: error statuses pass through, empty statuses have no body', async () => {
  const statuses = { '/a': 403, '/b': 404, '/c': 204 };
  const f = connect(async url => new Response(url.endsWith('/c') ? null : 'nope', { status: statuses[new URL(url).pathname] }));
  try {
    assert.equal((await f('https://x.ruv.is/a')).status, 403);
    assert.equal((await f('https://x.ruv.is/b')).status, 404);
    const empty = await f('https://x.ruv.is/c');
    assert.equal(empty.status, 204);
    assert.equal(empty.body, null);
  } finally { f.close(); }
});

test('bridge: a large body arrives whole, in several chunks', async () => {
  const chunks = Array.from({ length: 20 }, (_, i) => new Uint8Array(1000).fill(i));
  const f = connect(async () => new Response(countingBody(chunks).stream));
  try {
    const bytes = new Uint8Array(await (await f('https://ruv-vod.akamaized.net/seg.ts')).arrayBuffer());
    assert.equal(bytes.length, 20_000);
    assert.equal(bytes[0], 0);
    assert.equal(bytes[19_999], 19);
  } finally { f.close(); }
});

test('bridge: the frame reads only as fast as the page does', async () => {
  const chunks = Array.from({ length: 50 }, () => new Uint8Array(100));
  const source = countingBody(chunks);
  const f = connect(async () => new Response(source.stream));
  try {
    const reader = (await f('https://ruv-vod.akamaized.net/big.mp3')).body.getReader();
    await reader.read();
    await new Promise(r => setTimeout(r, 50));
    assert.ok(source.given <= 3, `read ahead ${source.given} chunks`);
    await reader.cancel();
  } finally { f.close(); }
});

test('bridge: method, headers and body reach the frame', async () => {
  let seen;
  const f = connect(async (url, init) => {
    seen = { url, ...init, headers: new Headers(init.headers) };
    return Response.json({ data: { Program: { episodes: [{ id: 'a', number: 1 }] } } });
  });
  try {
    const episodes = await getEpisodeList(123, { fetchFn: f });
    assert.deepEqual(episodes.map(e => e.id), ['a']);
    assert.equal(seen.method, 'POST');
    assert.equal(seen.headers.get('content-type'), 'application/json');
    assert.equal(JSON.parse(seen.body).variables.id, 123);
    assert.equal(seen.credentials, 'omit');
    assert.equal(seen.referrerPolicy, 'no-referrer');
  } finally { f.close(); }
});

test('bridge: works with getProgram', async () => {
  const f = connect(async () => Response.json({ title: 'Blæja', episodes: [{ id: 'x', file: 'https://ruv-vod.akamaized.net/a.m3u8' }] }));
  try {
    const program = await getProgram(1, 'x', { fetchFn: f });
    assert.equal(program.title, 'Blæja');
  } finally { f.close(); }
});

test('bridge: a failed fetch becomes a TypeError, like fetch()', async () => {
  const f = connect(async () => { throw new TypeError('NetworkError when attempting to fetch resource.'); });
  try {
    await assert.rejects(f('https://ruv-vod.akamaized.net/x.m3u8'), TypeError);
  } finally { f.close(); }
});

test('bridge: only https URLs', async () => {
  let called = false;
  const f = connect(async () => { called = true; return new Response(''); });
  try {
    await assert.rejects(f('http://ruv-vod.akamaized.net/x.m3u8'), TypeError);
    await assert.rejects(f('javascript:alert(1)'), TypeError);
    assert.equal(called, false);
  } finally { f.close(); }
});

test('bridge: non-string bodies are refused', async () => {
  const f = connect(async () => new Response(''));
  try {
    await assert.rejects(f('https://x.ruv.is/', { method: 'POST', body: new Uint8Array(1) }), TypeError);
  } finally { f.close(); }
});

test('bridge: aborting before the answer stops the frame\'s fetch', async () => {
  let frameSignal;
  const f = connect((url, init) => new Promise((_, reject) => {
    frameSignal = init.signal;
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  }));
  try {
    const controller = new AbortController();
    const pending = f('https://ruv-vod.akamaized.net/x.m3u8', { signal: controller.signal });
    await new Promise(r => setTimeout(r, 10));
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(frameSignal.aborted, true);
  } finally { f.close(); }
});

test('bridge: aborting mid-download errors the body and stops the frame', async () => {
  let frameSignal;
  const source = countingBody(Array.from({ length: 50 }, () => new Uint8Array(100)));
  const f = connect(async (url, init) => { frameSignal = init.signal; return new Response(source.stream); });
  try {
    const controller = new AbortController();
    const reader = (await f('https://ruv-vod.akamaized.net/big.mp3', { signal: controller.signal })).body.getReader();
    await reader.read();
    controller.abort();
    await assert.rejects(reader.read(), { name: 'AbortError' });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(frameSignal.aborted, true);
  } finally { f.close(); }
});

test('bridge: an already aborted signal never reaches the frame', async () => {
  let called = false;
  const f = connect(async () => { called = true; return new Response(''); });
  try {
    await assert.rejects(f('https://x.ruv.is/', { signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.equal(called, false);
  } finally { f.close(); }
});
