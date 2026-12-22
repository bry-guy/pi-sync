import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import type { MachineProject } from "./protocol.js";

export interface ProjectRef {
  name: string;
  root: string;
  id?: string;
}

export function projectsDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const configured = env.PI_PROJECTS_DIR?.trim();
  if (configured) return resolve(configured.replace(/^~(?=\/|$)/, home));
  return join(home, ".pi", "agent", "pi-projects");
}

function readProjectMeta(dir: string): { id?: string; name?: string } | undefined {
  const metaPath = join(dir, "project.json");
  if (!existsSync(metaPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as { id?: unknown; name?: unknown };
    return {
      id: typeof parsed?.id === "string" ? parsed.id : undefined,
      name: typeof parsed?.name === "string" ? parsed.name : undefined,
    };
  } catch {
    return undefined;
  }
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function projectOfCwd(cwd: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): ProjectRef | undefined {
  if (!cwd) return undefined;
  const base = safeRealpath(projectsDir(env, home));
  const target = safeRealpath(cwd);
  const rel = relative(base, target);
  if (!rel || rel.startsWith("..") || rel.startsWith(sep)) return undefined;
  const seg = rel.split(sep)[0];
  if (!seg || seg === "." || seg === "..") return undefined;
  const root = join(base, seg);
  const meta = readProjectMeta(root);
  if (!meta) return undefined;
  return { name: meta.name || seg, root, id: meta.id };
}

export function projectFromEntries(entries: ReadonlyArray<{ type?: string; customType?: string; data?: Record<string, unknown> }>): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type === "custom" && entry.customType === "pi-project") {
      const name = entry.data?.name;
      if (typeof name === "string" && name.trim()) return name.trim();
    }
  }
  return undefined;
}

export function listProjects(env: NodeJS.ProcessEnv = process.env, home = homedir()): MachineProject[] {
  const base = projectsDir(env, home);
  if (!existsSync(base)) return [];
  const out: MachineProject[] = [];
  try {
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const root = join(base, entry.name);
      const meta = readProjectMeta(root);
      if (!meta) continue;
      out.push({ name: meta.name || entry.name, path: root });
    }
  } catch {
    return [];
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/** Matches pi's encoded session directory name: `--<cwd without leading slash, / and : replaced with ->--`. */
export function encodeSessionDir(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}
