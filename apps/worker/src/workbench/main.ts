import { syncApiKeyFromKeychain } from "./activity.ts";
import { runWorker } from "./worker.ts";

await syncApiKeyFromKeychain();
await runWorker();
