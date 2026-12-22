import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configPath, configPaths, defaultDeviceLabel, loadConfig } from "../dist/src/index.js";

const dir = () => mkdtempSync(join(tmpdir(), "pi-sync-config-"));

test("defaults without a file or environment", () => {
  const config = loadConfig(configPath(dir()), {});
  assert.deepEqual(config, {
    serverUrl: undefined,
    deviceLabel: undefined,
    remoteControl: false,
    allowSpawn: false,
    allowedDirs: [],
    problems: [],
  });
});

test("remoteControl defaults to true when serverUrl is configured, and env overrides file", () => {
  const d = dir();
  writeFileSync(configPath(d), JSON.stringify({ serverUrl: "https://file", deviceLabel: "laptop", code: "auto", allSessions: "projects" }));
  const fromFile = loadConfig(configPath(d), {});
  assert.deepEqual(fromFile, {
    serverUrl: "https://file",
    deviceLabel: "laptop",
    remoteControl: true,
    allowSpawn: false,
    allowedDirs: [],
    problems: [],
  });
  const env = loadConfig(configPath(d), {
    PI_SYNC_SERVER_URL: "https://env",
    PI_SYNC_REMOTE_CONTROL: "off",
    PI_SYNC_ALLOW_SPAWN: "1",
    PI_SYNC_ALLOWED_DIRS: "/a:/b",
  });
  assert.equal(env.serverUrl, "https://env");
  assert.equal(env.remoteControl, false);
  assert.equal(env.allowSpawn, true);
  assert.deepEqual(env.allowedDirs, ["/a", "/b"]);
});

test("bad values fall back to defaults and are reported", () => {
  const d = dir();
  writeFileSync(configPath(d), JSON.stringify({ serverUrl: "pi-sync.local", remoteControl: "maybe" }));
  const config = loadConfig(configPath(d), {});
  assert.equal(config.serverUrl, undefined);
  assert.equal(config.remoteControl, false);
  assert.equal(config.problems.length, 2);
  writeFileSync(configPath(d), "{not json");
  assert.match(loadConfig(configPath(d), {}).problems[0], /could not be read/);
});

test("the agent dir's file overrides the dotfiles one per key, and env overrides both", () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "pi-sync.json"), JSON.stringify({ serverUrl: "https://file", remoteControl: true }));
  const agent = mkdtempSync(join(tmpdir(), "agent-"));
  writeFileSync(join(agent, "pi-sync.json"), JSON.stringify({ remoteControl: false }));
  const paths = configPaths(agent, home);
  const merged = loadConfig(paths, {});
  assert.equal(merged.serverUrl, "https://file");
  assert.equal(merged.remoteControl, false);
  assert.equal(loadConfig(paths, { PI_SYNC_REMOTE_CONTROL: "on" }).remoteControl, true);
  assert.equal(configPaths(join(home, ".pi", "agent"), home).length, 1);
});

test("the default device label is the host name at first run and does not follow it afterwards", () => {
  const d = dir();
  writeFileSync(join(d, "sync-device.json"), JSON.stringify({ version: 1, label: "pi-0123456789abcdef" }));
  assert.equal(defaultDeviceLabel(d, "MacBookPro.home.arpa"), "macbookpro");
  assert.equal(defaultDeviceLabel(d, "brainbook-m1.local"), "macbookpro");
  assert.deepEqual(JSON.parse(readFileSync(join(d, "sync-device.json"), "utf8")), { version: 1, label: "pi-0123456789abcdef", name: "macbookpro" });
  assert.equal(defaultDeviceLabel(join(d, "missing"), "Other.local"), "other", "an unwritable folder still gets a name");
});
