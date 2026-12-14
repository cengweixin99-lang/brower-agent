import type { Entity } from "./index.ts";

export interface SourceInfo {
  id: string;
  url: string;
  title: string;
  hash: string;
  covered: number;
  total: number;
}
export interface ContextSummary {
  version: number;
  through: number;
  prefixHash: string;
  modelCallId: string;
  findings: { text: string; sourceIds: string[] }[];
  openQuestions: string[];
  nextSteps: string[];
}
export interface ContextState extends Entity {
  runId: string;
  phase: "ready" | "compacting";
  summary: ContextSummary | null;
}
export interface ContextPort {
  load(): Promise<ContextSummary | null>;
  save(summary: ContextSummary, expectedVersion: number): Promise<void>;
  status(phase: ContextState["phase"]): Promise<void>;
  sources(): Promise<SourceInfo[]>;
  read(sourceId: string, offset: number, limit: number): Promise<string>;
  search(query: string): Promise<string>;
  pause(message: string): Promise<void>;
}
