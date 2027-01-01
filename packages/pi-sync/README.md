# @bry-guy/pi-sync

Remote control extension and machine host daemon (`pi-sync-host`) for `pi`.

## How it works

`pi-syncd` is a stateless in-memory relay between your machines and controllers such as `pi-web`:

- **Live sessions** (`extensions/sync.ts`): Every interactive `pi` session connects outbound to `pi-syncd` over `/v1/remote/*` (including inside `pi-projects` folders, reporting `project` metadata) and accepts prompts, stop, model/thinking changes, questionnaire answers, and close commands.
- **Machine host daemon** (`pi-sync-host`): Runs once per machine (always-on on `tau`, opt-in on laptops) to expose inactive `.jsonl` session history, read-only archived transcripts, and allowlisted spawn/resume inside `herdr` tabs.

In pi-web, `/login` from a live session can start ChatGPT Codex device-code login on that session's machine. Only the public verification link, user code, and status are relayed. The Pi SDK stores the OAuth credentials locally, and the device's session refreshes its available models. The login is cancelled when the session ends or the controller stops polling. Antigravity's separate `agy` sign-in is unchanged.

## Configuration

Settings live in `~/.pi/agent/pi-sync.json` and can be overridden with environment variables:

```json
{
  "serverUrl": "https://pi-sync.example.net",
  "deviceLabel": "tau",
  "remoteControl": true,
  "allowSpawn": true
}
```

Environment variables:
- `PI_SYNC_SERVER_URL` / `PI_SYNC_URL`: `pi-syncd` URL
- `PI_SYNC_TOKEN`: bearer token for host connections
- `PI_SYNC_DEVICE_LABEL`: machine name (defaults to persisted hostname)
- `PI_SYNC_REMOTE_CONTROL`: `on` / `off` (defaults to `on` when `serverUrl` is configured)
- `PI_SYNC_ALLOW_SPAWN`: `1` / `0` (defaults to `0`; must be enabled for remote spawn/resume)
- `PI_SYNC_ALLOWED_DIRS`: colon-separated extra allowlisted directories for `pi-sync-host`

## Commands

- `/remote status` — show connection status and device/project name
- `/remote on` — enable remote control for this session
- `/remote off` — disable remote control for this session
- `pi-sync-host [--allow-spawn] [--device <name>]` — run the machine host daemon
