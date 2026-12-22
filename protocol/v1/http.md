# pi-syncd HTTP Protocol (v1)

`pi-syncd` is a stateless in-memory remote-control relay between live `pi` sessions, `pi-sync-host` machine daemons, and controllers such as `pi-web`.

## Authentication

- `GET /v1/health`: unauthenticated, returns `{"status":"ok","buildId":"..."}`.
- `/v1/remote/*`: disabled (`404`) unless `PI_SYNC_REMOTE_TOKEN` is set.
- Host routes (`/v1/remote/host/*`): require `Authorization: Bearer $PI_SYNC_TOKEN` (when `PI_SYNC_TOKEN` is set).
- Controller routes (`/v1/remote/sessions*`, `/v1/remote/machines*`, `/v1/remote/events`): require `Authorization: Bearer $PI_SYNC_REMOTE_TOKEN`.

## Host Routes

- `POST /v1/remote/host/register` — register/update a live session (`sessionId`, `hostId`, `device`, `cwd`, optional `project`, `title`, `model`, `thinkingLevel`, `thinkingLevels`, `context`, `streaming`, `waitingDialog`, `pendingQuestion`).
- `DELETE /v1/remote/host/sessions/:id?hostId=...` — unregister a live session.
- `POST /v1/remote/host/machine` — register/update a machine daemon (`hostId`, `device`, `capabilities: {history, spawn, resume}`, `projects: [{name, path}]`).
- `DELETE /v1/remote/host/machine?hostId=...` — unregister a machine daemon.
- `GET /v1/remote/host/poll?hostId=...&wait=20` — long-poll for controller RPC commands (`{"commands":[...]}`).
- `POST /v1/remote/host/events` — push batched live session events (`hostId`, `sessionId`, `epoch`, `events`).
- `POST /v1/remote/host/reply` — reply to a dispatched RPC (`hostId`, `reqId`, `status`, `body`).

## Controller Routes

- `GET /v1/remote/sessions` — list live sessions (`{"sessions":[...]}`).
- `GET /v1/remote/machines` — list connected machine daemons (`{"machines":[...]}`).
- `GET /v1/remote/events` — SSE stream (`machines`, `sessions`, `session_event`, `resync`); supports `Last-Event-ID` / `?after=` replay.
- `GET /v1/remote/sessions/:id/transcript` — fetch live session transcript.
- `POST /v1/remote/sessions/:id/{message,stop,close,thinking,model,extension-ui/:reqId}` — control live session.
- `GET /v1/remote/machines/:device/history[?project=...&q=...&limit=...]` — list inactive `.jsonl` sessions on disk.
- `GET /v1/remote/machines/:device/history/:sessionId/transcript` — fetch read-only archived transcript.
- `POST /v1/remote/machines/:device/spawn` — spawn a new `pi` session in `herdr` (or graduate a JSONL chat transcript).
- `POST /v1/remote/machines/:device/resume` — resume an archived session in `herdr`.
