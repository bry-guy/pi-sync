export const DEFAULT_MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_TOOL_RESULT_CHARS = 65_536;

const RENDERED_CUSTOM_TYPES = new Set([
  "pi-web:bang",
  "pi-web:activity",
  "pi-web:subagent",
  "subagents:record",
  "subagent-notification",
  "pi-summarize",
  "agy-native-event",
]);

export interface TrimTranscriptOptions {
  maxBytes?: number;
  maxToolResultChars?: number;
}

export interface TrimmedTranscript {
  entries: unknown[];
  truncated: boolean;
  omittedEntries: number;
  totalEntries: number;
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n…[truncated ${omitted} chars]`;
}

function trimToolContent(content: unknown, maxChars: number): unknown {
  if (typeof content === "string") return clipText(content, maxChars);
  if (!Array.isArray(content)) return content;
  let changed = false;
  const out = content.map((block) => {
    if (!block || typeof block !== "object") return block;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string" && b.text.length > maxChars) {
      changed = true;
      return { ...b, text: clipText(b.text, maxChars) };
    }
    return block;
  });
  return changed ? out : content;
}

function normalizeEntry(entry: unknown, maxToolResultChars: number): unknown | null {
  if (!entry || typeof entry !== "object") return null;
  const obj = entry as Record<string, unknown>;
  const type = obj.type;

  if (type === "compaction") {
    return {
      ...(obj.id !== undefined ? { id: obj.id } : {}),
      ...(obj.parentId !== undefined ? { parentId: obj.parentId } : {}),
      type: "compaction",
      ...(obj.timestamp !== undefined ? { timestamp: obj.timestamp } : {}),
    };
  }

  if (type === "custom") {
    return typeof obj.customType === "string" && RENDERED_CUSTOM_TYPES.has(obj.customType) ? entry : null;
  }

  if (type === "custom_message" || type === "session_info" || type === "branch_summary") {
    return entry;
  }

  if (type !== "message") {
    return null;
  }

  const msg = obj.message;
  if (!msg || typeof msg !== "object") return null;
  const m = msg as Record<string, unknown>;
  const role = m.role;
  if (role === "toolResult" || role === "tool_result" || role === "tool") {
    const trimmedContent = trimToolContent(m.content, maxToolResultChars);
    if (trimmedContent !== m.content) {
      return { ...obj, message: { ...m, content: trimmedContent } };
    }
    return entry;
  }
  if (role === "user" || role === "assistant" || role === "custom") {
    return entry;
  }
  return null;
}

export function trimTranscriptEntries(
  entries: unknown[],
  opts: TrimTranscriptOptions = {},
): TrimmedTranscript {
  const maxBytes = Math.max(1024, opts.maxBytes ?? DEFAULT_MAX_TRANSCRIPT_BYTES);
  const maxToolResultChars = Math.max(256, opts.maxToolResultChars ?? DEFAULT_MAX_TOOL_RESULT_CHARS);
  const normalized: unknown[] = [];

  for (const raw of entries || []) {
    const clean = normalizeEntry(raw, maxToolResultChars);
    if (clean !== null) normalized.push(clean);
  }

  const keptReversed: unknown[] = [];
  let bytes = 2;
  for (let i = normalized.length - 1; i >= 0; i--) {
    const item = normalized[i];
    const size = Buffer.byteLength(JSON.stringify(item), "utf8") + (keptReversed.length > 0 ? 1 : 0);
    if (bytes + size > maxBytes) {
      if (keptReversed.length === 0) {
        keptReversed.push(item);
      }
      break;
    }
    keptReversed.push(item);
    bytes += size;
  }

  keptReversed.reverse();
  const omittedEntries = normalized.length - keptReversed.length;
  return {
    entries: keptReversed,
    truncated: omittedEntries > 0,
    omittedEntries,
    totalEntries: normalized.length,
  };
}
