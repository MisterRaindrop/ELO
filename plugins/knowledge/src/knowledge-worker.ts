// The knowledge plugin's process entry: the Hub forks the built file (dist/knowledge-worker.mjs).
// The raw layer is created once; the worker closes it after the last collection pass on shutdown.
import { runPluginWorker } from "../../../src/shared/plugins/worker-runtime";
import { createRawLayer } from "./raw";
import { createKnowledgeWorker } from "./worker";

runPluginWorker(async (host, trackBackground) => {
  const raw = await createRawLayer(host);
  return createKnowledgeWorker(host, raw, trackBackground);
});
