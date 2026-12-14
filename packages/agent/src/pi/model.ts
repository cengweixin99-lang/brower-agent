import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";

export interface PiModel {
  model: Model<string>;
  visionModel?: Model<string>;
  stream: StreamFn;
}
