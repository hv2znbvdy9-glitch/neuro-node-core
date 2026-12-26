'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { GitHubPoller, createGitHubServer } = require('../src/github');
const { NotesStore, createNotesServer, validateHistory } = require('../src/notes');
const { createSecurityServer } = require('../src/security');

async function withServer(server, callback) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try {
    await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test('notes and links receive serials, chained hashes, and persist', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'neuro-notes-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'notes.json');
  const store = new NotesStore(filePath);
  await store.ready;

  await withServer(createNotesServer(store), async (baseUrl) => {
    const [noteResponse, linkResponse] = await Promise.all([
      fetch(`${baseUrl}/notes`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'A durable note' }),
      }),
      fetch(`${baseUrl}/links`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com/page', title: 'Example' }),
      }),
    ]);
    const noteEntry = await noteResponse.json();
    const linkEntry = await linkResponse.json();
    assert.equal(noteResponse.status, 201);
    assert.equal(linkResponse.status, 201);

    const entries = await fetch(`${baseUrl}/entries`).then((response) => response.json());
    validateHistory({ version: 1, entries: entries.entries });
    assert.equal(entries.entries.length, 2);
    assert.deepEqual(entries.entries.map((entry) => entry.serial), [1, 2]);
    assert.equal(entries.entries[1].previousHash, entries.entries[0].hash);
    assert.deepEqual([noteEntry.serial, linkEntry.serial].sort(), [1, 2]);
  });

  const reloadedStore = new NotesStore(filePath);
  await reloadedStore.ready;
  assert.equal(reloadedStore.entries.length, 2);
  validateHistory({ version: 1, entries: reloadedStore.entries });
});

test('invalid notes and non-HTTP links are rejected', async () => {
  const store = new NotesStore(path.join(os.tmpdir(), `neuro-invalid-${process.pid}-${Date.now()}.json`));
  await store.ready;
  await withServer(createNotesServer(store), async (baseUrl) => {
    const emptyNote = await fetch(`${baseUrl}/notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '  ' }),
    });
    assert.equal(emptyNote.status, 400);

    const unsafeLink = await fetch(`${baseUrl}/links`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'javascript:alert(1)' }),
    });
    assert.equal(unsafeLink.status, 400);
    assert.equal(store.entries.length, 0);
  });
});

test('altered persisted hash-chain history is rejected', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'neuro-corrupt-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'notes.json');
  const original = new NotesStore(filePath);
  await original.ready;
  await original.add('note', { text: 'Original' });
  const document = JSON.parse(await fs.readFile(filePath, 'utf8'));
  document.entries[0].data.text = 'Tampered';
  await fs.writeFile(filePath, JSON.stringify(document));

  const altered = new NotesStore(filePath);
  await assert.rejects(altered.ready, /Invalid hash-chain history/);
});

test('notes are broadcast to connected SSE clients', async () => {
  const store = new NotesStore(path.join(os.tmpdir(), `neuro-sse-${process.pid}-${Date.now()}.json`));
  await store.ready;
  await withServer(createNotesServer(store), async (baseUrl) => {
    const abortController = new AbortController();
    const response = await fetch(`${baseUrl}/events`, { signal: abortController.signal });
    assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    await reader.read();

    await fetch(`${baseUrl}/notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Streamed note' }),
    });
    const update = await reader.read();
    assert.match(decoder.decode(update.value), /event: entry/);
    assert.match(decoder.decode(update.value), /"text":"Streamed note"/);
    abortController.abort();
  });
});

test('GitHub snapshots use bounded GETs and security snapshots are read-only', async () => {
  const calls = [];
  const poller = new GitHubPoller('octocat/Hello-World', {
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      const body = String(url).endsWith('/commits?per_page=10')
        ? [{ sha: 'abc123' }]
        : { full_name: 'octocat/Hello-World', private: false };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  await poller.refresh();
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ options }) => options.method === 'GET'));
  assert.ok(calls.every(({ url }) => url.startsWith('https://api.github.com/repos/octocat/Hello-World')));
  assert.equal(poller.getSnapshot().snapshot.commits.length, 1);

  let collectorCalls = 0;
  const securityServer = createSecurityServer(async () => {
    collectorCalls += 1;
    return { platform: 'test', defender: { available: false }, firewall: { available: true } };
  });
  await withServer(securityServer, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/snapshot`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).firewall.available, true);
    assert.equal(collectorCalls, 1);
  });
});
