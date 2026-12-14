const reference = (e) => ({ traceId: e.traceId, spanId: e.spanId, event: e.event, time: e.time });
const order = (a, b) =>
  a.time.localeCompare(b.time) || (a.processInstanceId === b.processInstanceId ? a.sequence - b.sequence : 0);
const numeric = (value) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
export const qualityEvent = (e) =>
  e.status === "error" ||
  [
    "model.provider",
    "activity.execute",
    "action.dispatch",
    "action.receipt",
    "context.prepared",
    "progress.evidence",
    "agent.tool.blocked",
    "agent.budget.observed",
    "model.admission.rejected",
    "model.context.prepared",
  ].includes(e.event);

// These are observed execution facts, not a score for model reasoning or business correctness.
export function runInsights(events, outcomes, nodes) {
  const runs = new Map();
  const ensure = (id) => {
    if (!runs.has(id)) runs.set(id, { runId: id, events: [], nodes: [] });
    return runs.get(id);
  };
  for (const e of events) if (e.runId) ensure(e.runId).events.push(e);
  for (const node of nodes) if (node.runId) ensure(node.runId).nodes.push(node);
  for (const outcome of outcomes) ensure(outcome.runId).result = outcome;
  const bySpan = new Map(nodes.map((n) => [`${n.traceId}/${n.spanId}`, n]));
  // Suppress an ancestor only when its error is uncoded or matches its descendant.
  // This is propagation grouping, never proof of a unique root cause.
  const propagated = new Set();
  for (const node of nodes) {
    if (node.end?.status !== "error") continue;
    let parent = node.parentSpanId;
    const seen = new Set([node.spanId]);
    while (parent && !seen.has(parent) && seen.size < 100) {
      seen.add(parent);
      const ancestor = bySpan.get(`${node.traceId}/${parent}`);
      if (!ancestor) break;
      if (
        ancestor.end?.status === "error" &&
        (!ancestor.end.errorCode || ancestor.end.errorCode === node.end.errorCode)
      )
        propagated.add(ancestor);
      parent = ancestor.parentSpanId;
    }
  }
  return [...runs.values()].map((run) => {
    run.events.sort(order);
    const selected = (name) => run.events.filter((e) => e.event === name);
    const distinctSpans = (name) => new Set(selected(name).map((e) => `${e.traceId}/${e.spanId}`)).size;
    const receipts = new Map();
    for (const e of selected("action.receipt")) receipts.set(e.actionId ?? `${e.traceId}/${e.spanId}`, e);
    const actionOutcomes = {};
    for (const e of receipts.values()) {
      const value = [
        "succeeded",
        "failed_no_effect",
        "failed_with_effect",
        "unknown",
        "waiting",
        "cancelled",
      ].includes(e.attributes?.outcome)
        ? e.attributes.outcome
        : "unclassified";
      actionOutcomes[value] = (actionOutcomes[value] ?? 0) + 1;
    }
    const contexts = selected("context.prepared");
    const toolBlocks = selected("agent.tool.blocked");
    const budget = selected("agent.budget.observed").at(-1);
    const refusals = selected("model.admission.rejected");
    const refusal = refusals.at(-1);
    const providerContext = selected("model.context.prepared").at(-1);
    const metrics = (event, keys) =>
      Object.fromEntries(keys.map((key) => [key, numeric(event?.attributes?.[key]) ?? null]));
    const progress = selected("progress.evidence");
    const latest = progress.at(-1);
    const clues = [];
    const clue = (kind, nextStep, evidence) =>
      clues.push({
        kind,
        scope:
          run.result?.attributes?.outcome === "completed" ? "historical_observation" : "observed_evidence",
        interpretation: "investigation_hint_not_proven_cause",
        nextStep,
        evidence: evidence.map(reference),
      });
    if (run.result?.attributes?.outcome === "suspended")
      clue(
        "business_wait",
        "Check the current Run wait reason and resolve it through the explicit control/approval flow; do not replay actions.",
        [run.result],
      );
    const unknown = [...receipts.values()].filter((e) => e.attributes?.outcome === "unknown");
    if (unknown.length)
      clue(
        "action_result_unknown",
        "Reconcile the action ledger and external effect before any retry; missing confirmation does not mean no effect.",
        unknown.slice(-3),
      );
    const blocked = [...receipts.values()].filter((e) =>
      ["failed_no_effect", "failed_with_effect"].includes(e.attributes?.outcome),
    );
    if (blocked.length)
      clue(
        "action_failure",
        "Inspect the linked action, target validation and dispatch spans; distinguish no-effect from possible partial effects.",
        blocked.slice(-3),
      );
    if (latest?.attributes?.warning)
      clue(
        "progress_warning",
        "Inspect the latest progress evidence and handoff reason; repeated observation is not proof of useful progress.",
        [latest],
      );
    const truncated = contexts.filter((e) => e.attributes?.truncated);
    if (truncated.length)
      clue(
        "context_truncated",
        "Check observation size and context budgeting; truncation may hide relevant elements but does not prove a bad model decision.",
        truncated.slice(-1),
      );
    const search = selected("search.verification").at(-1);
    if (search)
      clue(
        "search_results_unverified",
        "Inspect search.verification reason, DOM predicate flags and network counts. Missing/hidden results, query mismatch and challenge are observations, not proof of non-delivery. Do not resubmit an unknown action.",
        [search],
      );
    if (refusal)
      clue(
        "local_budget_refusal",
        "Compare estimated input/output reservation, requiredMicros, availableMicros and held unknown/reserved amounts in model.admission.rejected; currency TOKENS is a token allowance, not money. Requests may remain. This refusal precedes provider dispatch, is not provider balance evidence, and must not cause automatic budget increases or action replay.",
        [refusal],
      );
    if (toolBlocks.length)
      clue(
        "tool_call_blocked",
        "Inspect the single-tool and final-request rules; blocked calls are not browser dispatches.",
        toolBlocks.slice(-1),
      );
    const failures = run.nodes.filter((n) => n.end?.status === "error" && !propagated.has(n));
    for (const e of run.events)
      if (
        e.status === "error" &&
        e.durationMs === undefined &&
        !["run.result", "action.receipt"].includes(e.event)
      )
        failures.push({ end: e });
    failures.sort((a, b) => order(a.end, b.end));
    for (const node of failures.slice(0, 5)) {
      const code = node.end.errorCode ?? "uncoded_error";
      const nextStep = code.startsWith("model_timeout")
        ? "Inspect first-event/output and provider timing; verify provider availability before considering a new call."
        : ["40P01", "55P03", "57014"].includes(code)
          ? "Inspect transaction/lock durations and database availability; verify commit state before retry."
          : [
                "stale_target",
                "stale_observation",
                "target_missing",
                "observation_changed",
                "search_target_not_actionable",
              ].includes(code)
            ? "Inspect observation and target-validation evidence; do not force or blindly repeat the input."
            : "Inspect this span and its parent/child evidence together with the business ledger; this is a candidate failure location, not a proven root cause.";
      clue(code, nextStep, [node.end]);
    }
    const successes = run.nodes.filter((n) => n.end?.status === "ok").sort((a, b) => order(a.end, b.end));
    return {
      runId: run.runId,
      outcome: run.result?.attributes?.outcome ?? "unknown",
      reason: run.result?.attributes?.reason,
      scope: "observed_records_only",
      providerAttempts: distinctSpans("model.provider"),
      activityAttempts: distinctSpans("activity.execute"),
      dispatchSpans: distinctSpans("action.dispatch"),
      actionsWithReceipts: receipts.size,
      receiptEvents: selected("action.receipt").length,
      actionOutcomes,
      contexts: contexts.length,
      toolBlockEvents: toolBlocks.length,
      remainingRequestsLastObserved: numeric(budget?.attributes?.remainingRequests) ?? null,
      budgetRefusalEvents: refusals.length,
      lastBudgetRefusal: refusal
        ? {
            reason: ["request_limit", "token_limit", "cost_limit", "budget_overrun"].includes(
              refusal.attributes?.reason,
            )
              ? refusal.attributes.reason
              : null,
            currency: ["TOKENS", "USD", "CNY", "TEST"].includes(refusal.attributes?.currency)
              ? refusal.attributes.currency
              : null,
            ...metrics(refusal, [
              "estimatedInputTokens",
              "estimatedOutputTokens",
              "requiredMicros",
              "limitMicros",
              "availableMicros",
              "settledMicros",
              "reservedMicros",
              "unknownMicros",
              "requests",
              "remainingRequests",
              "unknownRequests",
            ]),
            ...Object.fromEntries(
              ["requestLimitReached", "reservationExceedsAvailable", "overrun"].map((key) => [
                key,
                typeof refusal.attributes?.[key] === "boolean" ? refusal.attributes[key] : null,
              ]),
            ),
            evidence: reference(refusal),
          }
        : null,
      lastProviderContext: providerContext
        ? {
            ...metrics(providerContext, [
              "bytes",
              "systemBytes",
              "userBytes",
              "assistantBytes",
              "toolResultBytes",
              "messages",
              "workspaceMessages",
              "estimatedInputTokens",
              "estimatedOutputTokens",
            ]),
            evidence: reference(providerContext),
          }
        : null,
      truncatedContexts: truncated.length,
      progress: latest
        ? {
            verifiedTurnsLatest: numeric(latest.attributes?.verified),
            unchangedLatest: numeric(latest.attributes?.unchanged),
            maxUnchangedObserved: progress.reduce(
              (max, e) => Math.max(max, numeric(e.attributes?.unchanged) ?? 0),
              0,
            ),
            passiveLatest: numeric(latest.attributes?.passive),
            evidence: reference(latest),
          }
        : null,
      lastSuccessfulStage: successes.length ? reference(successes.at(-1).end) : null,
      failureCandidates: failures.length,
      clues,
    };
  });
}

export function traceIntegrity(report, scan = {}) {
  const reasons = [];
  for (const [key, count] of Object.entries({
    incomplete_spans: report.incomplete.length,
    missing_starts: report.missingStarts.length,
    missing_parents: report.missingParents.length,
    cyclic_parents: report.cyclicParents.length,
    damaged_lines: scan.damagedLines ?? 0,
    unavailable_files: scan.unavailableFiles ?? 0,
    changing_files: scan.changedFiles ?? 0,
    reported_write_failures: scan.writeFailures ?? 0,
    metadata_limited: report.limited ? 1 : 0,
  }))
    if (count) reasons.push({ kind: key, count });
  return {
    status: !report.total ? "no_data" : reasons.length ? "gaps_detected" : "no_observed_gaps",
    reasons,
    assurance:
      "Not a completeness guarantee: disabled tracing, lost tails, retention and uninstrumented boundaries may be invisible. Scan health is directory-wide; recovery notices describe process-wide failures (possibly from another directory), not the selected Run.",
  };
}
