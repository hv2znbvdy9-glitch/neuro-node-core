'use strict';

const http = require('node:http');
const { sendJson } = require('./http');

const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_TIMEOUT_MS = 10000;
const MIN_POLL_MS = 30000;
const MAX_POLL_MS = 3600000;

function validateRepository(repository) {
  if (typeof repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error('AVA_GITHUB_REPOSITORY must be owner/repository');
  }
  const [owner, name] = repository.split('/');
  if (owner === '.' || owner === '..' || name === '.' || name === '..') {
    throw new Error('AVA_GITHUB_REPOSITORY must be owner/repository');
  }
  return { owner, name };
}

function boundedInteger(value, fallback, min, max) {
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max ? number : fallback;
}

async function readLimitedBody(response) {
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    throw new Error('GitHub response exceeded the size limit');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('GitHub response exceeded the size limit');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

class GitHubPoller {
  constructor(repository, options = {}) {
    this.parts = validateRepository(repository);
    this.repository = repository;
    this.fetch = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = boundedInteger(options.timeoutMs ?? process.env.AVA_GITHUB_TIMEOUT_MS, 5000, 100, MAX_TIMEOUT_MS);
    this.pollMs = boundedInteger(options.pollMs ?? process.env.AVA_GITHUB_POLL_MS, 60000, MIN_POLL_MS, MAX_POLL_MS);
    this.snapshot = null;
    this.lastError = null;
    this.inFlight = null;
    this.timer = null;
  }

  async request(url) {
    const response = await this.fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'neuro-node-core-local-snapshot',
      },
    });
    if (!response.ok) throw new Error(`GitHub API returned HTTP ${response.status}`);
    return readLimitedBody(response);
  }

  async refresh() {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        const root = `https://api.github.com/repos/${encodeURIComponent(this.parts.owner)}/${encodeURIComponent(this.parts.name)}`;
        const [repository, commits] = await Promise.all([
          this.request(root),
          this.request(`${root}/commits?per_page=10`),
        ]);
        if (!Array.isArray(commits)) throw new Error('GitHub commits response was invalid');
        this.snapshot = { repository, commits: commits.slice(0, 10), refreshedAt: new Date().toISOString() };
        this.lastError = null;
      } catch (error) {
        this.lastError = error.message;
      } finally {
        this.inFlight = null;
      }
      return this.getSnapshot();
    })();
    return this.inFlight;
  }

  getSnapshot() {
    return { repository: this.repository, snapshot: this.snapshot, lastError: this.lastError };
  }

  start() {
    if (this.timer) return;
    this.refresh();
    this.timer = setInterval(() => this.refresh(), this.pollMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

function createGitHubServer(poller) {
  return http.createServer((request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (request.method === 'GET' && pathname === '/health') {
      return sendJson(response, 200, { status: 'ok', repository: poller.repository });
    }
    if (request.method === 'GET' && pathname === '/snapshot') {
      return sendJson(response, 200, poller.getSnapshot());
    }
    return sendJson(response, 404, { error: 'Not found' });
  });
}

module.exports = { GitHubPoller, createGitHubServer, validateRepository };
