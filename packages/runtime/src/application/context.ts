import {
  type ArticleChunk,
  type ContextSummary,
  RuntimeError,
  readingProgress,
  type SourceInfo,
} from "@pba/contracts/workbench";
import { assertExecution } from "../domain/state.ts";
import type { Transaction } from "../ports/store.ts";
import { required } from "./records.ts";
import type { Runtime } from "./runtime.ts";

export class ContextMemory {
  readonly runtime: Runtime;
  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }

  load(runId: string) {
    return this.runtime.tx(async (tx) => (await tx.get("contexts", runId))?.summary ?? null);
  }
  status(runId: string, epoch: number, phase: "ready" | "compacting") {
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      assertExecution(e.run, e.lease, epoch);
      const old = await tx.get("contexts", runId);
      await tx.put("contexts", {
        ...this.runtime.entity(runId),
        runId,
        phase,
        summary: old?.summary ?? null,
      });
      await this.runtime.event(
        tx,
        await required(tx, "conversations", e.run.conversationId),
        "context_updated",
      );
    });
  }
  save(runId: string, epoch: number, summary: ContextSummary, expectedVersion: number) {
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      assertExecution(e.run, e.lease, epoch);
      const old = await tx.get("contexts", runId);
      // Lost commit acknowledgements are idempotent, never trigger a second summary call.
      if (old?.summary?.version === summary.version && old.summary.modelCallId === summary.modelCallId)
        return;
      if ((old?.summary?.version ?? 0) !== expectedVersion || summary.version !== expectedVersion + 1)
        throw new RuntimeError("context_version_conflict");
      const call = await required(tx, "modelCalls", summary.modelCallId);
      if (call.runId !== runId || call.state !== "settled")
        throw new RuntimeError("context_model_call_unsettled");
      const sources = await this.documents(tx, runId);
      const allowed = new Set(sources.map((s) => s.id));
      if (summary.findings.some((f) => f.sourceIds.some((id) => !allowed.has(id))))
        throw new RuntimeError("context_source_out_of_scope");
      await tx.put("contexts", { ...this.runtime.entity(runId), runId, phase: "ready", summary });
      await this.runtime.event(
        tx,
        await required(tx, "conversations", e.run.conversationId),
        "context_compacted",
      );
    });
  }
  private async documents(tx: Transaction, runId: string) {
    await required(tx, "runs", runId);
    const actions = (await tx.list("actions")).filter((a) => a.runId === runId);
    return readingProgress(actions).map((progress) => {
      const chunks: { id: string; chunk: ArticleChunk }[] = [];
      for (const action of actions) {
        if (action.outcome !== "succeeded" || action.request.type !== "read_page" || !action.result) continue;
        try {
          const chunk = JSON.parse(action.result) as ArticleChunk;
          if (chunk?.kind === "article_chunk" && chunk.url === progress.url && chunk.hash === progress.hash)
            chunks.push({ id: action.id, chunk });
        } catch {
          /* Non-article receipts are not evidence. */
        }
      }
      const first = chunks[0];
      if (!first) throw new RuntimeError("context_source_missing");
      let text = "";
      for (const { chunk } of chunks.sort((a, b) => a.chunk.offset - b.chunk.offset)) {
        if (chunk.offset > text.length) break;
        if (chunk.end > text.length) text += chunk.text.slice(text.length - chunk.offset);
      }
      return { id: first.id, title: first.chunk.title, ...progress, text };
    });
  }
  sources(runId: string): Promise<SourceInfo[]> {
    return this.runtime.tx(async (tx) =>
      (await this.documents(tx, runId)).map(({ text: _text, complete: _complete, ...source }) => source),
    );
  }
  read(runId: string, sourceId: string, offset: number, limit: number) {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 6000
    )
      throw new RuntimeError("invalid_source_range");
    return this.runtime.tx(async (tx) => {
      const source = (await this.documents(tx, runId)).find((s) => s.id === sourceId);
      if (!source) throw new RuntimeError("context_source_out_of_scope");
      if (offset >= source.covered) throw new RuntimeError("source_range_not_read");
      const end = Math.min(offset + limit, source.covered);
      return JSON.stringify({
        kind: "saved_source",
        sourceId,
        url: source.url,
        hash: source.hash,
        offset,
        end,
        text: source.text.slice(offset, end),
        nextOffset: end < source.covered ? end : null,
      });
    });
  }
  search(runId: string, query: string) {
    if (!query.trim() || query.length > 200) throw new RuntimeError("invalid_source_query");
    return this.runtime.tx(async (tx) =>
      JSON.stringify(
        (await this.documents(tx, runId))
          .flatMap((s) => {
            const at = s.text.toLowerCase().indexOf(query.toLowerCase());
            return at < 0
              ? []
              : [
                  {
                    sourceId: s.id,
                    url: s.url,
                    offset: Math.max(0, at - 100),
                    text: s.text.slice(Math.max(0, at - 100), at + 700),
                  },
                ];
          })
          .slice(0, 8),
      ),
    );
  }
}
