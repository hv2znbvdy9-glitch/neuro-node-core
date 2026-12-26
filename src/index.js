'use strict';

const path = require('node:path');
const { NotesStore, createNotesServer } = require('./notes');
const { GitHubPoller, createGitHubServer } = require('./github');
const { createSecurityServer } = require('./security');

function readPort(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${name} must be a port from 1 to 65535`);
  return port;
}

function listen(server, port, name) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      console.log(`${name} listening at http://127.0.0.1:${port}`);
      resolve();
    });
  });
}

async function main() {
  if (!process.env.AVA_GITHUB_REPOSITORY) {
    throw new Error('Set AVA_GITHUB_REPOSITORY=owner/repository before starting local services');
  }
  const dataDirectory = path.resolve(process.env.AVA_DATA_DIR || path.join(process.cwd(), '.local-data'));
  const notesStore = new NotesStore(path.join(dataDirectory, 'notes.json'));
  const poller = new GitHubPoller(process.env.AVA_GITHUB_REPOSITORY);
  await notesStore.ready;

  const servers = [
    { server: createNotesServer(notesStore), port: readPort('AVA_NOTES_PORT', 4174), name: 'Notes' },
    { server: createGitHubServer(poller), port: readPort('AVA_GITHUB_PORT', 4175), name: 'GitHub snapshots' },
    { server: createSecurityServer(), port: readPort('AVA_SECURITY_PORT', 4176), name: 'Security snapshots' },
  ];

  try {
    await Promise.all(servers.map(({ server, port, name }) => listen(server, port, name)));
    poller.start();
  } catch (error) {
    for (const { server } of servers) server.close();
    throw error;
  }

  const shutdown = () => {
    poller.stop();
    for (const { server } of servers) server.close();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
