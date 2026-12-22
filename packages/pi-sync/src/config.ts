import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";

/**
 * Client settings: `~/.pi/agent/pi-sync.json` (dotfiles), then `<agent dir>/pi-sync.json` when Pi uses another
 * agent dir, then PI_SYNC_* environment variables; later sources win per key.
 */
export interface SyncConfig {
  serverUrl?: string;
  deviceLabel?: string;
  /** Expose interactive sessions on this machine for remote control via pi-syncd (default true when serverUrl is set). */
  remoteControl: boolean;
  /** Allow pi-sync-host to spawn or resume pi sessions on this machine (default false). */
  allowSpawn: boolean;
  /** Extra directories allowed for pi-sync-host spawn/resume (colon-separated in PI_SYNC_ALLOWED_DIRS). */
  allowedDirs: string[];
  /** Settings that were ignored, for one warning at startup. */
  problems: string[];
}

export function configPath(agentDir: string): string {
  return join(agentDir, "pi-sync.json");
}

/** Settings files in increasing precedence: the home one from dotfiles, then the agent dir's own. */
export function configPaths(agentDir: string, home = homedir()): string[] {
  const own = resolve(configPath(agentDir));
  const dotfiles = resolve(configPath(join(home, ".pi", "agent")));
  return own === dotfiles ? [own] : [dotfiles, own];
}

export function loadConfig(paths: string | string[], env: NodeJS.ProcessEnv = process.env): SyncConfig {
  const problems: string[] = [];
  let file: Record<string, unknown> = {};
  for (const path of typeof paths === "string" ? [paths] : paths) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) file = { ...file, ...(parsed as Record<string, unknown>) };
      else problems.push(`${path} must hold a JSON object`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") problems.push(`${path} could not be read: ${(error as Error).message}`);
    }
  }
  const pick = (key: string, envName: string): unknown => {
    const fromEnv = env[envName]?.trim();
    return fromEnv ? fromEnv : file[key];
  };
  const text = (key: string, envName: string): string | undefined => {
    const value = pick(key, envName);
    if (value === undefined || value === "") return undefined;
    if (typeof value === "string") return value.trim();
    problems.push(`${key} must be a string`);
    return undefined;
  };
  const onOff = (key: string, envName: string, fallback: boolean): boolean => {
    const value = pick(key, envName);
    if (value === undefined) return fallback;
    if (value === true || value === "on" || value === "true" || value === "1") return true;
    if (value === false || value === "off" || value === "false" || value === "0") return false;
    problems.push(`${key} must be on or off`);
    return fallback;
  };
  const dirList = (): string[] => {
    const fromEnv = env.PI_SYNC_ALLOWED_DIRS?.trim();
    if (fromEnv) return fromEnv.split(":").map((s) => s.trim()).filter(Boolean);
    if (Array.isArray(file.allowedDirs)) {
      return file.allowedDirs.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((s) => s.trim());
    }
    return [];
  };

  const serverUrl = env.PI_SYNC_SERVER_URL?.trim() || env.PI_SYNC_URL?.trim() || text("serverUrl", "PI_SYNC_SERVER_URL");
  if (serverUrl && !/^https?:\/\//i.test(serverUrl)) problems.push("serverUrl must start with http:// or https://");
  const validUrl = serverUrl && /^https?:\/\//i.test(serverUrl) ? serverUrl : undefined;
  return {
    serverUrl: validUrl,
    deviceLabel: text("deviceLabel", "PI_SYNC_DEVICE_LABEL")?.slice(0, 64),
    remoteControl: onOff("remoteControl", "PI_SYNC_REMOTE_CONTROL", Boolean(validUrl)),
    allowSpawn: onOff("allowSpawn", "PI_SYNC_ALLOW_SPAWN", false),
    allowedDirs: dirList(),
    problems,
  };
}

/**
 * The name other devices see when none is configured: the host name, chosen once and kept in
 * `<agent dir>/sync-device.json`. A Mac's host name changes with the network ("MacBookPro.home.arpa" at home,
 * "name.local" elsewhere), and a device that renames itself looks like two devices to everything that compares names.
 */
export function defaultDeviceLabel(agentDir: string, host = hostname()): string {
  const path = join(agentDir, "sync-device.json");
  let file: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) file = parsed;
  } catch {}
  if (typeof file.name === "string" && file.name) return file.name;
  const name = host.split(".")[0]?.toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 64) || "pi";
  try {
    writeFileSync(`${path}.${process.pid}`, JSON.stringify({ ...file, name }) + "\n");
    renameSync(`${path}.${process.pid}`, path);
  } catch {}
  return name;
}
