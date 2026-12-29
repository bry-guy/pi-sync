#!/usr/bin/env node
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { configPaths, defaultDeviceLabel, loadConfig } from "../config.js";
import { MachineHostDaemon } from "../remote/host-daemon.js";

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq > 0) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    if (key === "allow-spawn" || key === "no-spawn" || key === "help") {
      out[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`Usage: pi-sync-host [options]

Connects outbound to pi-syncd to expose session history, read-only transcripts,
and (when enabled) allowlisted pi session spawn/resume inside Herdr.

Options:
  --url <url>             pi-syncd base URL (or PI_SYNC_URL / PI_SYNC_SERVER_URL)
  --device <name>         Machine name (or PI_SYNC_DEVICE_LABEL)
  --agent-dir <path>      Pi agent dir (default: ~/.pi/agent)
  --projects-dir <path>   Pi projects dir (default: ~/.pi/agent/pi-projects)
  --allow-spawn           Allow spawning/resuming pi sessions (or PI_SYNC_ALLOW_SPAWN=1)
  --no-spawn              Disable spawning/resuming (history read-only)
  --allowed-dirs <dirs>   Colon-separated extra allowlisted directories
  --pi-bin <path>         Path to pi binary (default: pi)
  --herdr-bin <path>      Path to herdr binary (default: herdr)
`);
  process.exit(0);
}

const home = homedir();
const agentDir = resolve(
  typeof args["agent-dir"] === "string"
    ? args["agent-dir"]
    : process.env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent"),
);
const config = loadConfig(configPaths(agentDir, home), process.env);

const baseUrl = (typeof args.url === "string" ? args.url : config.serverUrl)?.trim();
if (!baseUrl) {
  console.error("pi-sync-host: set --url, PI_SYNC_URL, or serverUrl in pi-sync.json");
  process.exit(1);
}

const device = (typeof args.device === "string" ? args.device : config.deviceLabel) || defaultDeviceLabel(agentDir);
const allowSpawn = args["no-spawn"] ? false : args["allow-spawn"] ? true : config.allowSpawn;
const allowedDirs =
  typeof args["allowed-dirs"] === "string"
    ? args["allowed-dirs"].split(":").map((s) => s.trim()).filter(Boolean)
    : config.allowedDirs;

const log = (msg: string) => console.log(`${new Date().toISOString()} [pi-sync-host] ${msg}`);

const daemon = new MachineHostDaemon({
  baseUrl,
  token: process.env.PI_SYNC_TOKEN?.trim() || undefined,
  device,
  agentDir,
  projectsDir: typeof args["projects-dir"] === "string" ? args["projects-dir"] : process.env.PI_PROJECTS_DIR,
  homeDir: home,
  allowSpawn,
  allowedDirs,
  piBin: typeof args["pi-bin"] === "string" ? args["pi-bin"] : process.env.PI_SYNC_PI_BIN,
  herdrBin: typeof args["herdr-bin"] === "string" ? args["herdr-bin"] : process.env.PI_SYNC_HERDR_BIN,
  onStatus: (status) => {
    log(`device=${device} spawn=${allowSpawn ? "on" : "off"} status=${status}`);
  },
});

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  log("shutting down...");
  void daemon.stop().finally(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGHUP", shutdown);

log(`starting device=${device} url=${baseUrl} spawn=${allowSpawn ? "on" : "off"}`);
daemon.start();
