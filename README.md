# pi-sync

`pi-sync` is a bry-guy-owned self-hosted, single-user remote-control relay and Pi package for connecting live `pi` CLI sessions and machine daemons (`pi-sync-host`) to controllers such as `pi-web`. It wraps and extends Pi from `@earendil-works/pi-coding-agent`.

The repository contains the Go relay daemon (`pi-syncd`), the Pi extension (`extensions/sync.ts`) and machine host daemon (`pi-sync-host`), and generic container/Kubernetes release artifacts.

## Run pi-syncd

`pi-syncd` is a stateless in-memory remote-control relay. It tracks connected live sessions and machine daemons in memory, streams live events over SSE, and relays remote-control commands and read-only archived transcript lookups from controllers such as `pi-web`. The HTTP API is in [`protocol/v1/http.md`](protocol/v1/http.md).

From a checkout, it listens on `127.0.0.1:8080` by default:

```sh
mise run test
go run ./cmd/pi-syncd
```

Or run the image, `ghcr.io/bry-guy/pi-syncd`:

```sh
docker run --rm -p 127.0.0.1:8080:8080 ghcr.io/bry-guy/pi-syncd:<tag>
```

Image tags: `sha-<12-char commit>` for `main`, `branch-<name>-<12-char commit>` for `feature/*` branches, and the version for `v*.*.*` tags.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PI_SYNC_LISTEN` | `127.0.0.1:8080` (image: `0.0.0.0:8080`) | Address to listen on |
| `PI_SYNC_TOKEN` | unset | When set, host routes (`/v1/remote/host/*`) require `Authorization: Bearer <token>`. `/v1/health` stays open |
| `PI_SYNC_REMOTE_TOKEN` | unset | When set, enables the relay (`/v1/remote/*`) and authenticates controller routes (`/v1/remote/sessions*`, `/v1/remote/machines*`, `/v1/remote/events`) with `Authorization: Bearer <token>`. When unset, `/v1/remote/*` returns `404` |

`GET /v1/health` returns `buildId`, the commit the image was built from (`unknown` for a plain `go run`).

## Install the Pi package

The Pi package is published as `@bry-guy/pi-sync` (the unscoped `pi-sync` on npm is someone else's):

```sh
pi install npm:@bry-guy/pi-sync
# or from git:
pi install git:github.com/bry-guy/pi-sync
```

For a local checkout, run `pi install .` from the repository root instead.

Set `PI_SYNC_SERVER_URL` to your `pi-syncd` server, and `PI_SYNC_TOKEN` when the server requires one. Settings, `/remote` commands, and `pi-sync-host` configuration are in [`packages/pi-sync/README.md`](packages/pi-sync/README.md).

## Deployment

Every push to `main` runs `.github/workflows/publish-image.yml`, unless it only changes `deploy/k8s/`. The job builds and pushes `ghcr.io/bry-guy/pi-syncd`. Then `scripts/deploy.sh production` pins the new digest in `deploy/k8s/deployment.yaml` with a `deploy(production): <sha7>` commit. It waits until `https://pi-sync.bry-guy.net/v1/health` reports the new source commit as `buildId`. Argo CD syncs the pin from `main`. The Argo CD Application, namespace, route, and image pull Secret live in the `infra` repository (see [`deploy/k8s/README.md`](deploy/k8s/README.md)).

Feature branches and `v*.*.*` tags only publish images; they do not deploy. A `pi-sync-v*` tag publishes the Pi package to npm (`.github/workflows/release.yml`).

Roll back by reverting the `deploy(production)` commit on `main`.

## License

MIT
