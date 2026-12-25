import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RemoteReply } from "./host.js";

/** Stay comfortably below pi-syncd's 16 MiB maxReplyBytes after base64 (~4/3) + JSON overhead. */
export const DEFAULT_MAX_REMOTE_FILE_BYTES = 10 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".toml": "text/plain; charset=utf-8",
  ".zip": "application/zip",
};

const BLOCKED_SEGMENTS = new Set([".ssh", ".aws", ".gnupg", ".kube"]);
const BLOCKED_BASENAMES = new Set([
  ".env",
  "auth.json",
  "antigravity-accounts.json",
  "pi-grants.json",
  "sync-bindings.json",
  "fnox.toml",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "credentials",
]);

function isSensitivePath(resolvedPath: string): boolean {
  const parts = resolvedPath.split(sep).filter(Boolean);
  for (const part of parts) {
    if (BLOCKED_SEGMENTS.has(part)) return true;
  }
  const base = basename(resolvedPath).toLowerCase();
  if (BLOCKED_BASENAMES.has(base)) return true;
  if (base.startsWith(".env.")) return true;
  if (base.endsWith(".pem") || base.endsWith(".key") || base.endsWith(".p12") || base.endsWith(".pfx")) return true;
  return false;
}

function safeRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function isWithinRoot(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function mimeTypeForPath(filePath: string): string {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] || "application/octet-stream";
}

export interface ReadRemoteFileOptions {
  maxBytes?: number;
  allowedRoots?: string[];
  symlinkRoots?: string[];
  homeDir?: string;
}

export function readRemoteFile(
  cwd: string,
  rawPath: unknown,
  options: ReadRemoteFileOptions = {},
): RemoteReply {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    return { status: 400, body: { error: "invalid_file_path", message: "A valid file path is required." } };
  }
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_REMOTE_FILE_BYTES;
  const home = options.homeDir ?? homedir();
  const candidate = isAbsolute(rawPath.trim()) ? resolve(rawPath.trim()) : resolve(cwd || ".", rawPath.trim());

  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: 404, body: { error: "file_not_found", message: "File not found on remote host." } };
    }
    return { status: 403, body: { error: "file_forbidden", message: "File cannot be accessed on remote host." } };
  }

  const rawRoots = options.allowedRoots ?? [
    cwd,
    tmpdir(),
    "/tmp",
    join(home, ".agents"),
    join(home, ".pi", "agent", "pi-projects"),
  ];
  const lexicalRoots = rawRoots
    .filter((root): root is string => typeof root === "string" && root.trim().length > 0)
    .map((root) => resolve(root));
  const realRoots = lexicalRoots
    .map((root) => safeRealpath(root))
    .filter((root): root is string => Boolean(root));

  // Allow intentional in-workspace symlinks (e.g. repo/facts -> ~/.local/share/...) whose target
  // stays inside safe user/temp roots, while still blocking escapes to system dirs or credentials.
  const rawSymlinkRoots = options.symlinkRoots ?? (options.allowedRoots ? options.allowedRoots : [home, tmpdir(), "/tmp", ...rawRoots]);
  const realSymlinkRoots = rawSymlinkRoots
    .filter((root): root is string => typeof root === "string" && root.trim().length > 0)
    .map((root) => safeRealpath(root))
    .filter((root): root is string => Boolean(root));

  const inAllowedReal = realRoots.some((root) => isWithinRoot(realTarget, root));
  const inAllowedSymlink =
    lexicalRoots.some((root) => isWithinRoot(candidate, root))
    && realSymlinkRoots.some((root) => isWithinRoot(realTarget, root));

  if ((!inAllowedReal && !inAllowedSymlink) || isSensitivePath(candidate) || isSensitivePath(realTarget)) {
    return { status: 403, body: { error: "file_forbidden", message: "Access to this path is not allowed." } };
  }

  let stat;
  try {
    stat = lstatSync(realTarget);
  } catch {
    return { status: 404, body: { error: "file_not_found", message: "File not found on remote host." } };
  }
  if (stat.isDirectory()) {
    return { status: 400, body: { error: "file_is_directory", message: "Path is a directory." } };
  }
  if (!stat.isFile()) {
    return { status: 400, body: { error: "file_unsupported", message: "Only regular files can be downloaded." } };
  }
  if (stat.size > maxBytes) {
    return {
      status: 413,
      body: {
        error: "file_too_large",
        message: `File exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB remote transfer limit.`,
        size: stat.size,
        maxBytes,
      },
    };
  }

  const data = readFileSync(realTarget);
  return {
    status: 200,
    body: {
      name: basename(realTarget),
      mimeType: mimeTypeForPath(realTarget),
      size: data.byteLength,
      encoding: "base64",
      data: data.toString("base64"),
    },
  };
}
