# neuro-node-core

Local, loopback-only services for persistent notes and links, GitHub repository
snapshots, and local Defender/firewall snapshots. Requires Node.js 20 or newer.

## Start

Set `AVA_GITHUB_REPOSITORY` to one public GitHub repository in `owner/repository`
format, then run:

```sh
AVA_GITHUB_REPOSITORY=owner/repository npm run local:start
```

On PowerShell:

```powershell
$env:AVA_GITHUB_REPOSITORY = "owner/repository"
npm run local:start
```

Services bind only to `127.0.0.1`:

| Service | Default port | Endpoints |
| --- | ---: | --- |
| Notes and links | 4174 | `GET /entries`, `POST /notes`, `POST /links`, `GET /events` (SSE) |
| GitHub snapshots | 4175 | `GET /snapshot` |
| Security snapshots | 4176 | `GET /snapshot` |

Each service also has a `GET /health` endpoint. Ports can be changed with
`AVA_NOTES_PORT`, `AVA_GITHUB_PORT`, and `AVA_SECURITY_PORT`. Notes are stored in
`.local-data/notes.json`; set `AVA_DATA_DIR` to choose another local data
directory. GitHub polling makes two unauthenticated GET requests per refresh
(repository metadata and up to ten commits), defaults to once per minute, and
never performs GitHub writes. Set `AVA_GITHUB_POLL_MS` to an interval from
30 seconds to one hour.

Notes and links are persisted as a sequential SHA-256 hash chain. The service
refuses to start if the saved history is malformed or its hashes do not verify.
Security snapshots only inspect local status; they do not modify Defender or
firewall settings.

Run all tests with `npm test`.
