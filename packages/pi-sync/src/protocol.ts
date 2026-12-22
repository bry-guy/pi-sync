export interface MachineCapabilities {
  history: boolean;
  spawn: boolean;
  resume: boolean;
}

export interface MachineProject {
  name: string;
  path?: string;
}

export interface MachineMeta {
  hostId: string;
  device: string;
  capabilities: MachineCapabilities;
  projects?: MachineProject[];
  updatedAt?: string;
}

export interface HistorySessionSummary {
  sessionId: string;
  device: string;
  cwd: string;
  project?: string;
  title?: string;
  model?: string;
  createdAt?: string;
  updatedAt: string;
  messageCount: number;
  preview?: string;
}

export interface MachineHistoryPayload {
  project?: string;
  q?: string;
  limit?: number;
}

export interface MachineTranscriptPayload {
  sessionId: string;
}

export interface MachineSpawnPayload {
  cwd?: string;
  project?: string;
  label?: string;
  jsonl?: string;
}

export interface MachineResumePayload {
  sessionId: string;
}
