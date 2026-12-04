# `@bry-guy/pi-sync`

Reusable client and Pi package from bry-guy for the `pi-syncd` v1 conversation
synchronization protocol. It wraps and extends Pi from
`@earendil-works/pi-coding-agent`. The package includes the native Pi JSONL adapter,
`/sync` extension, and `synchronized-workspace` skill.

The extension is intended to be installed as a trusted Pi package.

## Install

```sh
pi install npm:@bry-guy/pi-sync
# or from git (builds from the repository root):
pi install git:github.com/bry-guy/pi-sync
```

Then set `serverUrl` (below) to your pi-syncd.

## Settings

Settings live in `~/.pi/agent/pi-sync.json`. When Pi runs with another
`$PI_CODING_AGENT_DIR` (a hosted worker), `$PI_CODING_AGENT_DIR/pi-sync.json`
overrides it key by key, so dotfiles set the defaults everywhere.
Each one can be overridden by an environment variable. Edits take effect after
`/reload` or a restart. Invalid values are ignored with a warning at startup.

```json
{
  "serverUrl": "https://pi-sync.example",
  "deviceLabel": "laptop",
  "code": "ask",
  "allSessions": false
}
```

| Setting | Environment | Values | Default |
|---|---|---|---|
| `serverUrl` | `PI_SYNC_SERVER_URL` (or `PI_SYNC_URL`) | http(s) URL of pi-syncd | none: sync is off |
| `deviceLabel` | `PI_SYNC_DEVICE_LABEL` | name other devices see | host name at first run, then kept in `sync-device.json` |
| `code` | `PI_SYNC_CODE` | `ask` once per repository, `auto` share without asking (announced once per remote; anyone who can read the remote can read the code), `off` never, whatever a repository says | `ask` |
| `allSessions` | `PI_SYNC_ALL_SESSIONS` | `on`: every conversation syncs after its first reply; `projects`: only conversations inside a pi project do; `off`: only `/sync attach` | `off` |

With `ask` or `auto`, a repository's own `/sync code on|off` wins. `/sync detach` keeps a
conversation out of `allSessions`.

## Using it

- `/sync attach` shares the current conversation.
- `/sync` opens a picker of shared conversations. It lists the current
  repository first, then sorts by most recent. Opening a conversation this
  device already has reuses its file.
- Starting pi in a repository warns when a shared conversation for that
  repository, updated in the last day, is ahead of this device, and names the
  other clients it is on. Starting pi inside a pi project (pi-projects) warns
  the same way about that project's conversations, whichever folder of the
  project they ran in, including ones this device does not have yet. Nothing
  opens by itself: use `/sync`, or `/sync open <id>` to open one directly.
- Other extensions in the same pi process can list and open shared
  conversations through `globalThis[Symbol.for("pi-sync.v1")]`: `list()`
  resolves to the server's conversations (`sessionId`, `title`, `project`,
  `updatedAt`, `devices`, and `local` when this device already has a file for
  it) and rejects when no server is configured or it cannot be reached;
  `open(ctx, sessionId, title?)` does what `/sync open <id>` does. pi-projects
  uses it to show a project's conversations from other devices in `/project`.
- `/sync continue` makes this device run the conversation (see below).
- `/sync status`, `/sync refresh`, and `/sync detach` inspect, force-refresh,
  or stop syncing on this device. Detaching leaves the server copy unchanged.
- `/sync attach` on a detached conversation syncs it again. If no other device
  wrote to it meanwhile, the turns made here while detached are uploaded (in
  several requests when large) and the file stays as it is. If the server copy
  moved on too, this device takes the server copy and keeps its own detached
  turns as a separate “(unsynced copy)” conversation in `/resume`.

Once a conversation is shared, synchronization runs in the background:

- Each prompt holds the conversation's lease only for that turn, so a second
  device is told which device is running it. You can ask that device to hand
  the conversation over: it stops after its current step (before its next
  model call), uploads what it did and lets go, then your prompt runs here.
  If it does not answer (asleep, stuck, or in a long step), you can take it
  over instead; whatever that device was still writing is kept there as a
  separate copy. Cancel puts the prompt back in the editor.
- A turn whose device went to sleep, lost its connection or crashed is
  reported as stopped once its lease runs out (about two minutes): other
  devices show “stopped on <device>”, and `/sync continue` picks the turn up
  there. It catches the conversation and its code up, then asks the model to
  continue from where the turn stopped. `/sync continue` on a conversation
  still running elsewhere asks that device to hand it over first; on one
  whose last turn finished it only catches up.
- A device that wakes up mid-turn checks before its next model call. If
  nobody continued the conversation meanwhile, its turn goes on; if someone
  did, its turn stops there and what it did since is kept as a separate
  copy. While the server cannot be reached, the turn goes on and uploads
  later.
- The conversation is uploaded when a turn ends, and while it runs: each
  finished step (a message, a tool call and its result) goes up within about
  15 seconds, under the same lease. A step upload that fails is skipped
  silently; the upload at the end of the turn covers it.
- An idle device follows remote turns automatically, including one that is
  still running: it shows the steps uploaded so far, with “in use on
  <device>” in the status line, and takes prompts again once that turn is
  done. Code arrives after the turn, not during it.
- When the server runs the relay (`PI_SYNC_REMOTE_TOKEN` set on `pi-syncd`),
  the running device also publishes the turn's text as it is written, and a
  watching device shows its last lines and the running tool under “Working
  on <device>…”. The stream is for watching only: nothing is detached and no
  prompt, stop or other command is accepted through it. Text written before
  a device started watching is not replayed; the uploaded steps cover it.
- After a take-over, the steps the other device had already uploaded stay in
  the shared conversation; its copy of the whole turn is kept there
  separately. The shared copy can then stop on a tool call with no result.
  Continuing from there is safe: pi answers such a call with a “No result
  provided” error result when it next talks to the model.
- If you type on a device that is behind, it catches up first and then sends
  your prompt.
- Idle local changes are carried onto the newer copy and uploaded. These
  include model or thinking changes, names, and extension state.
- Turns that were never uploaded are never merged. That happens, for example,
  when the server was unreachable while another device continued. Those turns
  are saved as a separate local session, and the shared copy wins.
- Each device keeps one session file per conversation.

Code follows the conversation too. Each turn records the branch and commit.
The first time a turn ends with uncommitted or unpushed work in a repository,
pi-sync asks whether to share it. If you agree, every turn's working tree
(tracked changes and untracked files, never `.gitignore`d ones) is captured
without touching your index or stash, and pushed to the hidden ref
`refs/pi-sync/<conversation id>` on the repository's remote. Anyone who can
read the remote can read that ref. Snapshots over 20 MB, or with a file over
5 MB, are skipped with a warning. The answer is stored per repository as
`git config pi-sync.shareWorkingTree`; change it with `/sync code on|off`.
If a push fails (offline, remote unreachable), pi-sync says so and retries
after the next turn, and while idle after 1, 2, then 4 minutes; only the newest
snapshot is pushed. When the remote is simply unreachable (offline, or just
woken from sleep), retries continue every minute without limit. After three failed background calls to the remote (push,
fetch, or sweep) the idle poll leaves the remote alone until the next turn, so
a locked SSH agent prompts at most three times.

During a turn, the working tree is pushed after a tool runs, at most every 30
seconds, so work reaches the remote even if the laptop sleeps before the turn
ends.

Between turns, the device that wrote the latest turn keeps sharing: about once
a minute (and when Pi exits) it pushes hand edits made since the last snapshot,
and deletes the snapshot once everything is committed and pushed.

Snapshot refs do not pile up: each conversation has at most one, `/sync detach`
and `/sync code off` delete the current conversation's ref, and once a day a
device that shares code deletes the repository's refs whose conversation the
server no longer has (conversations are deleted after 14 days without activity).

When another device worked on the conversation, pi-sync brings its code here:
on catching up (before a replayed prompt runs), at startup, and while idle once
each time a turn records new code. Hand edits another device shares between
turns arrive with its next turn or `/sync code`. The newest code is the snapshot when there is one, otherwise
the tip of the conversation's branch on the remote.

- **Automatically** when nothing local can be lost and this checkout is on the
  default branch at its remote tip, or on the conversation's branch behind it.
  A working tree that only holds the snapshot this checkout last received
  counts as nothing to lose; it is still stashed on the way, just in case.
- **After asking** otherwise (another branch, or uncommitted work of your own); the idle check only
  says so, while catching up, startup, and `/sync code` ask.
  Your uncommitted work is stashed first (`git stash list`), never discarded.
  Declining is remembered until the code moves again; `/sync code` brings it
  later.
- **Never** over a local branch with commits the conversation's code lacks;
  pi-sync says so instead.

`code: off` turns all of this off. Committing and pushing feature branches
often keeps snapshots small and makes every move a plain fast-forward.

When the server is unreachable, a prompt asks whether to send anyway; that turn
uploads when the server is back, or is kept as a named "(unsynced copy)"
session (find it with `/resume`) if another device moved on meanwhile.

Catching up replaces the session in place, so Pi fires `session_start` with
reason `resume` and `previousSessionFile` equal to the current file. Extensions
that announce themselves on start can skip that case to stay quiet.

If `sync-bindings.json` loses a conversation (for example, an older pi-sync
process rewrote it), the running session writes it back. A new session
reconnects on its own when the server has a conversation with the same id,
unless it was stopped with `/sync detach`, which records that in the session.
To stop older processes rewriting the file, restart them after updating.

Each turn on a synchronized conversation tells the agent which machine it runs
on (device label, platform, working directory). When the previous turn ran on
another machine, it also warns that files, processes, and uncommitted work from
there may not exist here. A small `pi-sync-device` entry records each move; it
is not sent to the model.

The server deletes conversations nobody has used for 14 days (see the
protocol's Retention section) but keeps their token usage. When a device
reaches a deleted conversation, pi-sync warns that its synchronized history was
deleted; the next message starts a new synchronized chat. The old local copy
stays available through `/resume` and is never uploaded again.

Lease tokens are device-local state; they are never
written to synchronized session entries or Git metadata.

Hosts such as pi-web run the extension in JSON mode, which disables the
background poll. They call `/sync auto-check` (or `/sync reconcile`) instead;
it returns `{ outcome: "unchanged" | "busy" | "conflict" | "refreshed" }`.

### pi projects

A conversation started in a [pi-projects](https://github.com/bry-guy/pi-projects)
project carries a `pi-project` entry naming the project. When it arrives on a
machine that has that project (under `PI_PROJECTS_DIR`), it opens at the
project folder's root (whichever repository it last ran in), and its file goes
in that folder's session list. Opened from inside the project (a repository or
worktree, as pi-web does for repository sessions), it stays where it was opened. The project name is also sent to the server, so
hosts can list a project's conversations. pi-projects keeps `project.json` and
`memory.md` in their own git repo; pi-sync never shares code from that repo.

A project's checkouts sync across machines, not per conversation. Each
checkout (`repos/<repo>` and every worktree under `worktrees/<repo>/`) has a
ref on its repository's remote, `refs/pi-checkouts/<project id>/repo` or
`.../wt/<path>`. The ref holds its branch, commits (pushed or not) and
uncommitted changes as a commit on top of HEAD whose second parent is the
previous state, so it is a history that only moves forward; a removed worktree
is a commit marked `Removed: yes`. Every push is a compare-and-swap against
what this machine last saw.

Per checkout, a machine compares the state it last agreed with, its checkout
now, and the remote's latest (fetched to `refs/pi-checkouts-theirs/...`):

| here | other machines | what happens |
|---|---|---|
| unchanged | unchanged | nothing |
| changed | unchanged | shared |
| unchanged | changed | followed: created, removed, or moved to their branch, commits and changes |
| changed | changed | **desynced**, unless one side is clean and the other contains it (pulled at different times) |

Only the machine that runs into the conflict desyncs, and nothing on disk
changes. It is recomputed on every check, so it clears as soon as either
machine settles it. `/sync code` lists desynced checkouts: take the other
machine's version (your changes go to `git stash`, commits it lacks to a
`<branch>.mine-<time>` branch), keep mine (replaces the version you were shown,
and only that one), or stop syncing that checkout here (`git config
pi-checkouts.<id>/<key>.stopped`). The status line counts desynced checkouts.
Checkouts never change while a turn runs in the project, and a worktree whose
folder is missing is left alone everywhere. Removing a worktree keeps its
branch; deleting a branch does not sync. `/sync code on|off` applies to every
repository in the project. Pushing branches upstream stays yours.

An offline remote ends that check quietly (the footer already says offline)
and the next one retries. Timeouts and other errors retry quietly too, with
one warning if they keep failing until retries back off (a timeout may be an
SSH agent waiting for approval). A remote that refuses your account (no push
access, such as an upstream you cloned) stops syncing that repository's
checkouts on this machine after one notice (`git config pi-sync.remoteDenied`);
`/sync code` lists it, and `/sync code on` tries again.

Background runs from pi-background enroll and hold the lease like turns typed
in the terminal.

## Tests

`npm test` runs the unit tests. `npm run test:e2e` drives two real Pi
processes in RPC mode against a real `pi-syncd` and a fake model. It needs
`pi` and `go` on `PATH`.
