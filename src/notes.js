'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const { isPlainObject, readJson, sendJson } = require('./http');

const GENESIS_HASH = '0'.repeat(64);
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const ENTRY_KEYS = ['serial', 'type', 'data', 'previousHash', 'hash'];

function normalizeData(type, data) {
  if (!isPlainObject(data)) throw new Error('Invalid entry data');
  if (type === 'note') {
    if (Object.keys(data).sort().join(',') !== 'createdAt,text') throw new Error('Invalid note data');
    if (typeof data.text !== 'string' || data.text.trim().length === 0 || data.text.length > 10000) {
      throw new Error('Invalid note text');
    }
    if (!Number.isFinite(Date.parse(data.createdAt))) throw new Error('Invalid note timestamp');
    return { text: data.text, createdAt: data.createdAt };
  }
  if (type === 'link') {
    if (Object.keys(data).sort().join(',') !== 'createdAt,title,url') throw new Error('Invalid link data');
    if (typeof data.title !== 'string' || data.title.length > 200) throw new Error('Invalid link title');
    if (typeof data.url !== 'string' || data.url.length > 2048) throw new Error('Invalid link URL');
    let parsed;
    try {
      parsed = new URL(data.url);
    } catch {
      throw new Error('Invalid link URL');
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {
      throw new Error('Link URL must use HTTP(S) and cannot contain credentials');
    }
    if (!Number.isFinite(Date.parse(data.createdAt))) throw new Error('Invalid link timestamp');
    return { url: data.url, title: data.title, createdAt: data.createdAt };
  }
  throw new Error('Invalid entry type');
}

function entryDigest({ serial, type, data, previousHash }) {
  const normalizedData = normalizeData(type, data);
  const canonical = JSON.stringify({ serial, type, data: normalizedData, previousHash });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function validateHistory(document) {
  if (!isPlainObject(document)
      || Object.keys(document).sort().join(',') !== 'entries,version'
      || document.version !== 1
      || !Array.isArray(document.entries)) {
    throw new Error('Invalid notes history format');
  }

  let previousHash = GENESIS_HASH;
  for (let index = 0; index < document.entries.length; index += 1) {
    const entry = document.entries[index];
    if (!isPlainObject(entry)
        || Object.keys(entry).sort().join(',') !== [...ENTRY_KEYS].sort().join(',')
        || entry.serial !== index + 1
        || entry.previousHash !== previousHash
        || !HASH_PATTERN.test(entry.hash)) {
      throw new Error(`Invalid hash-chain history at serial ${index + 1}`);
    }
    let expected;
    try {
      expected = entryDigest(entry);
    } catch {
      throw new Error(`Invalid hash-chain history at serial ${index + 1}`);
    }
    if (entry.hash !== expected) throw new Error(`Invalid hash-chain history at serial ${index + 1}`);
    previousHash = entry.hash;
  }
}

class NotesStore extends EventEmitter {
  constructor(filePath) {
    super();
    this.filePath = filePath;
    this.entries = [];
    this.writeTail = Promise.resolve();
    this.ready = this.load();
  }

  async load() {
    let contents;
    try {
      contents = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }

    let document;
    try {
      document = JSON.parse(contents);
    } catch {
      throw new Error('Notes history is not valid JSON');
    }
    validateHistory(document);
    this.entries = document.entries;
  }

  add(type, input) {
    const pending = this.writeTail.then(() => this.addEntry(type, input));
    this.writeTail = pending.catch(() => {});
    return pending;
  }

  async addEntry(type, input) {
    await this.ready;
    if (!isPlainObject(input)) throw new Error('Request must be a JSON object');
    let data;
    const createdAt = new Date().toISOString();
    if (type === 'note') {
      if (Object.keys(input).sort().join(',') !== 'text') throw new Error('Note requires only a text field');
      data = { text: input.text, createdAt };
    } else if (type === 'link') {
      if (!Object.hasOwn(input, 'url') || Object.keys(input).some((key) => !['url', 'title'].includes(key))) {
        throw new Error('Link requires a URL and optional title');
      }
      data = { url: input.url, title: input.title ?? '', createdAt };
    } else {
      throw new Error('Invalid entry type');
    }

    const serial = this.entries.length + 1;
    const previousHash = this.entries.at(-1)?.hash ?? GENESIS_HASH;
    const entry = { serial, type, data, previousHash, hash: entryDigest({ serial, type, data, previousHash }) };
    const nextEntries = [...this.entries, entry];
    await this.persist(nextEntries);
    this.entries = nextEntries;
    this.emit('entry', entry);
    return entry;
  }

  async persist(entries) {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporaryPath, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      await fs.rename(temporaryPath, this.filePath);
    } finally {
      await fs.rm(temporaryPath, { force: true });
    }
  }
}

function createNotesServer(store) {
  return http.createServer(async (request, response) => {
    try {
      await store.ready;
      const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
      if (request.method === 'GET' && pathname === '/health') {
        return sendJson(response, 200, { status: 'ok' });
      }
      if (request.method === 'GET' && pathname === '/entries') {
        return sendJson(response, 200, { entries: store.entries });
      }
      if (request.method === 'GET' && pathname === '/events') {
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-content-type-options': 'nosniff',
        });
        response.write(': connected\n\n');
        const sendEntry = (entry) => response.write(`event: entry\ndata: ${JSON.stringify(entry)}\n\n`);
        store.on('entry', sendEntry);
        request.on('close', () => store.off('entry', sendEntry));
        return;
      }
      if (request.method === 'POST' && (pathname === '/notes' || pathname === '/links')) {
        const input = await readJson(request);
        const entry = await store.add(pathname === '/notes' ? 'note' : 'link', input);
        return sendJson(response, 201, entry);
      }
      return sendJson(response, 404, { error: 'Not found' });
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
      } else {
        sendJson(response, error.statusCode ?? 400, { error: error.message });
      }
    }
  });
}

module.exports = { GENESIS_HASH, NotesStore, createNotesServer, entryDigest, validateHistory };
