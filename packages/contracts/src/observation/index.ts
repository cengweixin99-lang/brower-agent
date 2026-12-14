import {
  ContractError,
  httpUrl,
  id,
  integer,
  list,
  nullableId,
  object,
  string,
  version,
} from "./validation.ts";
export interface ElementTarget {
  observationId: string;
  documentId: string;
  frameId: string;
  elementId: string;
}

export interface ObservedElement {
  elementId: string;
  frameId: string;
  role: string;
  name: string;
  href?: string;
}

export interface Observation {
  protocolVersion: 1;
  workspaceId: string;
  runId: string;
  sessionId: string;
  tabId: string;
  observationId: string;
  documentId: string;
  executionEpoch: number;
  capturedAt: number;
  url: string;
  title: string;
  text: string;
  screenshotArtifactId: string | null;
  elements: ObservedElement[];
}

export interface ObservedFrame {
  frameId: string;
  parentFrameId: string | null;
  documentId: string;
  url: string;
}
export interface ObservationSnapshot {
  observation: Observation;
  sequence: number;
  frames: ObservedFrame[];
  truncated: boolean;
}
export function parseObservation(value: unknown): Observation {
  const row = object(
    value,
    [
      "protocolVersion",
      "workspaceId",
      "runId",
      "sessionId",
      "tabId",
      "observationId",
      "documentId",
      "executionEpoch",
      "capturedAt",
      "url",
      "title",
      "text",
      "screenshotArtifactId",
      "elements",
    ],
    "observation",
  );
  const elements = list(
    row.elements,
    (value): ObservedElement => {
      const element = object(value, ["elementId", "frameId", "role", "name", "href"], "element");
      return {
        elementId: id(element.elementId, "elementId"),
        frameId: id(element.frameId, "frameId"),
        role: string(element.role, "role", 100),
        name: string(element.name, "name", 1000, 0),
        ...(element.href !== undefined ? { href: httpUrl(element.href, "href") } : {}),
      };
    },
    "elements",
    1000,
  );
  if (new Set(elements.map((element) => `${element.frameId}/${element.elementId}`)).size !== elements.length)
    throw new ContractError("elements.duplicate");
  return {
    protocolVersion: version(row.protocolVersion),
    workspaceId: id(row.workspaceId, "workspaceId"),
    runId: id(row.runId, "runId"),
    sessionId: id(row.sessionId, "sessionId"),
    tabId: id(row.tabId, "tabId"),
    observationId: id(row.observationId, "observationId"),
    documentId: id(row.documentId, "documentId"),
    executionEpoch: integer(row.executionEpoch, "executionEpoch", 1),
    capturedAt: integer(row.capturedAt, "capturedAt", 1),
    url: row.url === "about:blank" ? row.url : httpUrl(row.url, "url"),
    title: string(row.title, "title", 2000, 0),
    text: string(row.text, "text", 30_000, 0),
    screenshotArtifactId: nullableId(row.screenshotArtifactId, "screenshotArtifactId"),
    elements,
  };
}

export function parseObservationSnapshot(value: unknown): ObservationSnapshot {
  const row = object(value, ["observation", "sequence", "frames", "truncated"], "snapshot");
  const observation = parseObservation(row.observation);
  const frames = list(
    row.frames,
    (item): ObservedFrame => {
      const frame = object(item, ["frameId", "parentFrameId", "documentId", "url"], "frame");
      const url =
        frame.url === "about:blank" || frame.url === "about:srcdoc"
          ? frame.url
          : httpUrl(frame.url, "frame.url");
      return {
        frameId: id(frame.frameId, "frameId"),
        parentFrameId: nullableId(frame.parentFrameId, "parentFrameId"),
        documentId: id(frame.documentId, "frame.documentId"),
        url,
      };
    },
    "frames",
    20,
    1,
  );
  const frameIds = new Set(frames.map((frame) => frame.frameId));
  if (frameIds.size !== frames.length || frames.filter((frame) => frame.parentFrameId === null).length !== 1)
    throw new ContractError("frames.tree");
  const seen = new Set<string>();
  for (const frame of frames) {
    if (frame.parentFrameId !== null && !seen.has(frame.parentFrameId))
      throw new ContractError("frames.parent");
    seen.add(frame.frameId);
  }
  if (
    frames[0]?.documentId !== observation.documentId ||
    frames[0]?.url !== observation.url ||
    observation.elements.some((element) => !frameIds.has(element.frameId))
  )
    throw new ContractError("frames.references");
  if (typeof row.truncated !== "boolean") throw new ContractError("truncated");
  return { observation, frames, sequence: integer(row.sequence, "sequence", 1), truncated: row.truncated };
}
export interface ObservationIdentity {
  workspaceId: string;
  runId: string;
  sessionId: string;
  executionEpoch: number;
}
