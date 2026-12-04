# Pi synchronization protocol v1

`pi-syncd` is intended to be reachable only through a trusted private network.
When the server sets `PI_SYNC_TOKEN`, every request except `GET /v1/health` must send
`Authorization: Bearer <token>` or gets `401 unauthorized`. Without it there is no authentication, so keep the
server on a private network. Clients read the token from `PI_SYNC_TOKEN`. Over the internet, serve it behind HTTPS.

## Session envelope

The JSON body for enrollment and updates is the versioned envelope in
[`session.json`](session.json). `entries` contains every native Pi entry after
the local session header. Header `cwd` and `parentSession` paths are never
stored in the envelope. Unknown valid entry types are retained as JSON.

`workspace` is omitted when the checkout has no configured upstream. When
present, it contains only the remote URL, upstream branch, and full upstream
commit. Local paths, dirty state, local-only commits, credentials, and stashes
are not synchronized.

`project` (optional) names the pi project the conversation belongs to (a
portable identifier, the pi-projects folder name). Clients take it from the
last `pi-project` custom entry. The server stores it and reports it in
`GET /v1/sessions`; an append without `project` keeps the stored value.

## Endpoints

| Method | Path | Response |
| --- | --- | --- |
| GET | `/v1/health` | status, `buildId` (source commit), protocol and lease timing |
| GET | `/v1/sessions/{id}/wait?etag=E&holder=H` | long-poll, no lease: returns `{etag, leaseHolder, changed}` as soon as the etag or lease holder (empty when none) differs from the query, or with `changed:false` after about 25 s; older servers answer 404 and clients keep plain polling |
| GET | `/v1/usage?from=YYYY-MM-DD&to=YYYY-MM-DD&groupBy=model,device` | token usage rows; `groupBy` (any of date, provider, model, device, repository) sums the other dimensions away; `{date, provider, model, device, repository, input, output, cacheRead, cacheWrite, cost, turns}`, kept forever |
| GET | `/v1/sessions` | metadata, ETags, `updatedAt`, lease display, workspace pointers, `devices` (optionally filtered by `repository` and/or `project`) |
| GET | `/v1/projects` | `{projects: [{name, sessions, lastActive}]}`, one per distinct session `project`, sorted by name |
| POST | `/v1/sessions` | create an enrolled canonical snapshot (`201`) |
| GET | `/v1/sessions/:id` | complete snapshot and ETag without taking a lease (older clients) |
| POST | `/v1/sessions/:id/lease` | acquire lease and return complete snapshot |
| POST | `/v1/sessions/:id/lease/renew` | renew lease |
| PUT | `/v1/sessions/:id` | replace complete snapshot conditionally |
| GET | `/v1/sessions/:id/entries?from=N` | entries from index `N` on, a page at a time, without a lease |
| POST | `/v1/sessions/:id/entries` | append entries conditionally under the lease |
| DELETE | `/v1/sessions/:id/lease` | release lease |
| POST | `/v1/sessions/:id/lease/request` | ask the holder to hand the conversation over (`{holder}`; 202, or 404 when nobody holds it) |

## Appending

Conversations grow without a size limit, so current clients never send or fetch the
whole conversation once it is on both sides:

- **`POST /v1/sessions/:id/entries`** sends `{ "baseCount": N, "entries": [...], "headEntryId": "...", "title": "...", "workspace": {...}, "project": "..." }`
  with the lease and `If-Match`. `baseCount` must equal the server's entry count, so a
  device can only append to the copy it last saw; a mismatch is `412 stale_etag` like a
  stale ETag. An empty `entries` list just moves the head or changes the title.
  New entries must have unique ids, and their parents must already exist or come
  earlier in the batch. The response carries the new `etag` and `count`.
- **`GET /v1/sessions/:id/entries?from=N&prevId=ID`** returns `{ session, etag, count, from, complete, prevId }`,
  where `session.entries` holds entries `N…` up to about 16 MB and `prevId` is the id of entry
  `N-1`. A client that already holds `N` entries sends the id of its entry `N-1`; if it differs,
  the server answers `409 prefix_mismatch` and the client downloads everything, because a
  whole-conversation write can rewrite history without changing the count. Clients repeat with
  `from` advanced until `complete` is true. `from` past the end is `409 range_not_satisfiable`.
- **`POST /v1/sessions/:id/lease?entries=none`** acquires the lease and returns the
  header, `etag` and `count` without entries.
- **Responses** to create and update carry `count` and may omit entries.

Limits apply per request (64 MB body) and per entry (32 MB), never to the conversation.
Clients enroll a conversation larger than one request as a first part followed by appends.

The server stores each conversation as an append-only log, so an append costs the
size of what it adds. A conversation stored by an older server as a single file is
converted on first use. It keeps reporting the older ETag until the next write, so
devices that already hold that ETag stay current through the upgrade.

Clients may send `X-Pi-Sync-Device: <label>` on every request. The server records
which labels created, read, wrote, or leased each conversation and lists them as
`devices: [{ "label", "lastSeen" }]`, most recent first (at most 32, refreshed at
most hourly per label). The list is display-only; it never changes a conversation's
ETag or `updatedAt`.

Lease tokens are returned only by acquisition and are sent in
`X-Pi-Sync-Lease`. `X-Lease-Token` is accepted as a compatibility alias
(`Authorization` carries the sync token). Updates must also send `If-Match` with the exact ETag
returned by acquisition or the previous update.

A workspace pointer may carry `"wip": { "commit": "<hex>", "branch": "<local branch>" }`:
a working-tree snapshot whose parent is the device's local HEAD, pushed by the
client to `refs/pi-sync/<sessionId>` on the repository's remote. The server
only stores and validates the pointer; it never touches Git.

Acquisition accepts `{ "holder": "display-only device label", "repository": "normalized repository identity", "takeOver": false }`.
With `"takeOver": true` acquisition replaces an active lease instead of
returning `423 active_lease`; the previous holder's token stops working, so its
renewals and uploads fail with `423 lease_invalid`. Clients offer this only
after the user confirms, for a device that is asleep or stuck mid-turn.
The repository value is advisory and only validated for format: a
conversation's upstream can appear, change, or disappear as the user pushes
and switches branches, so acquisition and updates never reject a scope
change. `GET /v1/sessions?repository=<value>` filters the list by the
normalized remote of each conversation's last workspace pointer (`none`
selects unscoped conversations). The default
lease heartbeat is 20 seconds and expiry is 120 seconds. A restart clears all
leases.

A client running a turn acquires with `"turn": true`. When such a lease expires
instead of being released, the device running the turn went to sleep, lost its
connection or crashed, and the list reports the conversation with
`"interrupted": {"device", "at", "startedAt"}` until any device acquires it again
(or for 7 days). Another device can then continue the turn. Like leases,
interruptions live in memory and a restart forgets them.

`POST /v1/sessions/:id/lease/request` with `{"holder": "<device>"}` marks the
current lease as requested. The holder sees `requestedBy` in its next renewal
and is expected to stop at its next step and release; the list shows
`leaseRequestedBy` meanwhile. The requester then acquires as usual (or takes
over if the holder never answers).

## Errors

Errors are JSON objects with a stable machine code:

```json
{
  "error": {
    "code": "stale_etag",
    "message": "canonical session changed"
  }
}
```

Important statuses are:

- `404 session_not_found`: a previously bound session no longer exists on the server; the client preserves its local copy and requires explicit re-enrollment.
- `409 duplicate_enrollment`: the session ID already exists. Repair clients never overwrite the existing copy.
- `412 stale_etag`: the submitted base is no longer canonical.
- `423 active_lease` / `lease_invalid`: another client owns the lease or the
  token is no longer valid.
- `413 request_too_large`: request limits were exceeded.

The server never merges conversation entries and never overwrites a stale
base. When a client finds a newer canonical copy, it replaces its local file.
It first saves any conversation entries the canonical copy lacks as a separate,
unsynchronized session. A missing server record is not recreated automatically
in the background. The Pi extension marks the local binding as requiring setup,
and `/sync attach` re-enrolls the local session.

## Retention

pi-syncd deletes a conversation's entries once nobody has written, read, or leased it for
`PI_SYNC_RETENTION_DAYS` days (default 14; `0` keeps everything). Leased conversations are
never deleted. Before deleting, the conversation's token usage is added to the usage ledger,
which is never deleted (`usage/YYYY-MM.json` in the data directory, one file per month). Usage is attributed to the `X-Pi-Sync-Device` of the writer
(`unknown` for conversations stored before the ledger existed) and the normalized
repository of the workspace pointer.

The id stays reserved: every route for it, including enrollment (`POST /v1/sessions`),
answers `410 session_deleted` with `details.deletedAt`, so an old local copy cannot upload
the deleted history again. Deleted conversations are not listed.

## Remote relay: event numbers

The relay (`/v1/remote/*`, on when `PI_SYNC_REMOTE_TOKEN` is set) passes a host's live events to
readers. Numbers keep a reader from missing an event or applying one twice.

- A host numbers its events. `POST /v1/remote/host/events` carries `epoch` (a random id per host
  instance) and each event carries `seq` (1, 2, 3, … within that epoch).
- Each `session_event` the relay sends has `epoch` and `seq` beside `event`. Events without a
  number still pass through, without one.
- A `transcript` reply has `epoch` and `seq`: the last event already in it. A reader drops
  events of that epoch with `seq` at or below it. The host sends those events to the relay
  before the reply. `streamingMessage` holds the text so far of an assistant message the
  session has not saved yet (`parentId` is the entry it follows).
- The session list gives each session's last relayed `epoch` and `seq`.
- A missing number, or a new epoch, means events were lost: reload the transcript.
- Every `session_event` has an SSE `id` (a position in the relay's stream). To resume, a
  reader reconnects to `/v1/remote/events` or `/v1/remote/watch/<id>` with `Last-Event-ID`
  (or `?after=<id>`). The relay first replays what it still holds after that position. It
  keeps the latest 4096 events, up to 4 MB, in memory only.
- When the relay cannot replay every missed event, it sends `event: resync` first (also when
  a reader falls too far behind). The reader reloads its transcripts.
