export const DEFAULT_CODEX_CONTEXT_WINDOW_SIZE = 200_000;

/**
 * Folds rollout rows (in file order) into the latest token usage. One state machine serves both the
 * path-only reader (readLatestCodexUsage) and the capture parse, so a hook reads a rollout once.
 */
export function createCodexUsageTracker(initial = null) {
  let latest = initial?.latest ?? null;
  let model = initial?.model ?? 'codex';
  let provider = initial?.provider ?? null;
  let openTaskCount = initial?.openTaskCount ?? 0;
  return {
    /** What a later tracker needs to continue from here (JSON-safe). */
    state() {
      return { latest, model, provider, openTaskCount };
    },
    accept(row) {
      const payload = row?.payload;
      if (row?.type === 'session_meta') {
        provider = payload?.model_provider ?? provider;
        model = payload?.model ?? model;
        return;
      }
      if (row?.type === 'turn_context') {
        model = payload?.model ?? model;
        return;
      }
      if (row?.type !== 'event_msg') return;
      if (payload?.type === 'task_started') {
        openTaskCount++;
        return;
      }
      if (payload?.type === 'task_complete') {
        openTaskCount = Math.max(0, openTaskCount - 1);
        return;
      }
      if (payload?.type !== 'token_count') return;
      const info = payload.info ?? {};
      const last = info.last_token_usage ?? {};
      const inputTokens = Number(last.input_tokens);
      if (!Number.isFinite(inputTokens) || inputTokens < 0) return;
      const outputTokens = Number.isFinite(Number(last.output_tokens)) ? Number(last.output_tokens) : 0;
      const transientOutputTokens = openTaskCount > 0 ? outputTokens : 0;
      const windowSize = Number(info.model_context_window);
      latest = {
        tokens: inputTokens + transientOutputTokens,
        inputTokens,
        model: model === 'codex' && provider ? provider : model,
        contextWindowSize:
          Number.isFinite(windowSize) && windowSize > 0 ? windowSize : DEFAULT_CODEX_CONTEXT_WINDOW_SIZE,
        contextWindowEstimated: !(Number.isFinite(windowSize) && windowSize > 0),
        outputTokens,
        transientOutputTokens,
        liveTurn: openTaskCount > 0,
        estimated: false,
        source: openTaskCount > 0 ? 'codex-rollout-token-count-live-turn' : 'codex-rollout-token-count',
      };
    },
    get latest() {
      return latest;
    },
  };
}
