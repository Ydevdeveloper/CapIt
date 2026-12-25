import { daemonFetch } from "./daemon-client.mjs";
import { loadConfig } from "./config.mjs";

// Attach only to a turn owned by the caller. Always dispose when it ends.
// Client transports are supplied by the embedding app; no API keys are read.
function watch(harness, sessionId, interrupt, options = {}) {
  if (!sessionId) throw Error("A session ID is required");
  const { signal, onWarning, onError = console.error, intervalMs = 500 } = options;
  const check = options.check ?? (async () => {
    const result = await daemonFetch("/api/cap/check", { method: "POST",
      body: { harness, sessionId, source: "native", canInterrupt: true, consumeNotices: false } });
    if (!result.ok || typeof result.data?.hasCap !== "boolean") throw Error("CapIt offline");
    return result.data;
  });
  let timer, closed = false, warnedId, capId;
  function dispose() {
    closed = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", dispose);
  }
  async function poll() {
    try {
      let response;
      try {
        response = await check();
      } catch (error) {
        if (closed) return;
        onError(error);
        if (!(options.strictMode ?? loadConfig().strictMode)) return;
        response = { hardStop: true };
      }
      if (closed || response.hasCap === false) return;
      if (response.hasCap) {
        const metrics = response.metrics;
        if (metrics?.sessionId !== sessionId || metrics.harnessId !== harness) return;
        if (capId && capId !== metrics.id) return dispose();
        capId = metrics.id;
        if (response.notifyAi && !response.hardStop && warnedId !== capId) {
          warnedId = capId;
          onWarning?.(response.message);
        }
      }
      if (!closed && response.hardStop) {
        const result = await interrupt();
        if (result === false || result?.error || result?.ok === false) throw Error("Interrupt rejected");
        dispose();
      }
    } catch (error) {
      if (!closed) onError(error);
    } finally {
      if (!closed) timer = setTimeout(poll, Math.max(50, intervalMs));
    }
  }
  if (!signal?.aborted) {
    signal?.addEventListener("abort", dispose, { once: true });
    void poll();
  }
  return dispose;
}

export function watchCodexTurn({ threadId, turnId, request, ...options }) {
  if (!turnId || typeof request !== "function") throw Error("An active Codex turn and RPC client are required");
  return watch("codex", threadId, () => request("turn/interrupt", { threadId, turnId }), options);
}

export function watchClaudeQuery({ sessionId, query, ...options }) {
  if (typeof query?.interrupt !== "function") throw Error("A streaming Claude query is required");
  return watch("claude", sessionId, () => query.interrupt(), options);
}
