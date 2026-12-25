import fs from "node:fs";
import { STATE_FILE, ensureCapitHome } from "../shared/config.mjs";
import { formatDurationHuman, formatPercent, formatTokensCompact } from "../shared/format.mjs";
import { normalizePromptKey, budgetFields, LIMITS } from "../shared/parser.mjs";

// Older plugins sent the entire prompt as their deduplication key.
function privatePromptKey(value) {
  if (typeof value !== "string" || !value) return "";
  return /^[a-f0-9]{64}$/.test(value) ? value : normalizePromptKey(value);
}

export class BudgetManager {
  constructor(cfg, stateFile = STATE_FILE) {
    this.cfg = cfg;
    this.stateFile = stateFile;
    // The widget focuses one session, but enforcement tracks every session.
    this.caps = new Map();
    /** @type {Map<string, { sessionId: string|null, filePath?: string|null, lastSeenMs: number, working: boolean, stoppedAt: number }>} */
    this.hints = new Map();
    this.recentSessions = new Map();
    this._load();
  }

  _load() {
    if (!this.stateFile) return;
    if (this.stateFile === STATE_FILE) ensureCapitHome();
    try {
      if (!fs.existsSync(this.stateFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      if (raw && raw.caps && typeof raw.caps === "object") {
        let migrated = false;
        for (const [k, v] of Object.entries(raw.caps)) {
          if (v?.active) {
            v.harnessId ||= k; // Migrate older state keyed by harness only.
            const key = privatePromptKey(v.promptKey);
            if (key !== v.promptKey) {
              v.promptKey = key;
              migrated = true;
            }
            this.caps.set(this.key(v.harnessId, v.sessionId), v);
          }
        }
        if (migrated) this._save();
      }
    } catch {
      // Ignore corrupt state
    }
  }

  _save() {
    if (!this.stateFile) return;
    if (this.stateFile === STATE_FILE) ensureCapitHome();
    try {
      const capsObj = {};
      for (const [k, v] of this.caps.entries()) {
        capsObj[k] = v;
      }
      fs.writeFileSync(this.stateFile, JSON.stringify({ caps: capsObj, updatedAt: Date.now() }, null, 2));
    } catch {
      // Non-fatal
    }
  }

  key(harnessId, sessionId) {
    return JSON.stringify([harnessId, sessionId || null]);
  }

  listCaps(harnessId) {
    return [...this.caps.values()].filter(cap => cap.harnessId === harnessId);
  }

  sessionCandidates(harnessId) {
    const ids = new Set(this.listCaps(harnessId).map(cap => cap.sessionId));
    const cutoff = Date.now() - this.cfg.activeWindowMs;
    for (const [key, hint] of this.recentSessions) {
      if (hint.lastSeenMs < cutoff) this.recentSessions.delete(key);
      else if (hint.harnessId === harnessId) ids.add(hint.sessionId);
    }
    return [...ids];
  }

  focusedCap(harnessId) {
    const hint = this.hints.get(harnessId);
    return this.getCap(harnessId, hint?.sessionId ?? null) ?? this.listCaps(harnessId).at(-1);
  }

  recordHeartbeat(harnessId, { sessionId = null, filePath = null, working = true } = {}) {
    if (!harnessId) return;
    const prev = this.hints.get(harnessId);
    const now = Date.now();
    if (sessionId) {
      const key = this.key(harnessId, sessionId);
      if (working) this.recentSessions.set(key, { harnessId, sessionId, lastSeenMs: now });
      else this.recentSessions.delete(key);
    }
    this.hints.set(harnessId, {
      sessionId: sessionId || prev?.sessionId || null,
      filePath: filePath || (sessionId === prev?.sessionId ? prev.filePath : null),
      lastSeenMs: now,
      working,
      stoppedAt: working ? 0 : now,
    });
  }

  markStopped(harnessId, { sessionId = null, clearCap = true } = {}) {
    if (!harnessId) return;
    this.recentSessions.delete(this.key(harnessId, sessionId));
    if (clearCap) this.stopCap(harnessId, sessionId);
    const prev = this.hints.get(harnessId);
    if (prev && prev.sessionId !== sessionId) return;
    this.recordHeartbeat(harnessId, { sessionId, working: false });
  }

  getActiveHints() {
    const now = Date.now();
    const out = {};
    for (const [harnessId, hint] of this.hints.entries()) {
      const cap = this.focusedCap(harnessId);
      const isFresh = hint.working && now - hint.lastSeenMs <= Math.max(this.cfg.activeWindowMs, 300_000);
      out[harnessId] = {
        sessionId: cap ? cap.sessionId : hint.sessionId,
        filePath: !cap || cap.sessionId === hint.sessionId ? hint.filePath : null,
        working: Boolean(cap || isFresh),
        stoppedAt: hint.stoppedAt || 0,
      };
    }
    for (const { harnessId } of this.caps.values()) {
      const cap = this.focusedCap(harnessId);
      if (!out[harnessId]) {
        out[harnessId] = {
          sessionId: cap.sessionId || null,
          filePath: null,
          working: true,
          stoppedAt: 0,
        };
      }
    }
    return out;
  }

  /**
   * Starts or idempotently merges a cap so background-task wakeups and duplicate
   * hook+MCP invocations NEVER reset startTimeMs or baselineTokens!
   */
  startCap(
    harnessId,
    {
      sessionId = null,
      maxTokens = null,
      maxTimeMs = null,
      maxReasoningTokens = null, maxOutputTokens = null, currentBuckets = {},
      fromDefault = false, explicit = false,
      currentSessionTokens = 0,
      startTimeMsOverride = null,
      label = "",
      promptKey = "",
      source = "hook",
      forceNew = false,
    } = {}
  ) {
    const now = Date.now();
    const requested = budgetFields({ maxTokens, maxTimeMs, maxReasoningTokens, maxOutputTokens });
    if (!Object.keys(requested).length) return null;
    promptKey = privatePromptKey(promptKey);
    if (source !== "manual") this.claimManualCap(harnessId, sessionId, currentSessionTokens, currentBuckets);
    const existing = this.getCap(harnessId, sessionId);
    const duplicate = promptKey && promptKey === existing?.promptKey;
    // MCP may add restrictions, but can never restart the clock or relax a limit.
    // A manual CLI budget stays in force until the user explicitly replaces it.
    if (existing && (existing.launched || source === "mcp" || fromDefault || (!forceNew && (duplicate ||
        (existing.source === "manual" && source !== "manual" && !explicit))))) {
      if (!fromDefault) {
        for (const key of LIMITS) {
          if (requested[key]) existing[key] = Math.min(existing[key] ?? Infinity, requested[key]);
        }
      }
      if (source !== "mcp" && existing.source === "mcp") existing.source = source;
      this.recordHeartbeat(harnessId, { sessionId, working: true });
      this._save();
      return { cap: existing, reused: true };
    }

    const cap = {
      id: `cap_${now}_${Math.random().toString(36).slice(2, 7)}`,
      harnessId,
      sessionId: sessionId || null,
      label: label || "",
      promptKey: promptKey || "",
      source,
      active: true,
      maxTokens: requested.maxTokens ?? null,
      maxTimeMs: requested.maxTimeMs ?? null,
      maxReasoningTokens: requested.maxReasoningTokens ?? null,
      maxOutputTokens: requested.maxOutputTokens ?? null,
      baselineReasoning: currentBuckets?.reasoning || 0,
      baselineOutput: currentBuckets?.output || 0,
      startTimeMs:
        startTimeMsOverride && Number.isFinite(startTimeMsOverride) && startTimeMsOverride <= now
          ? startTimeMsOverride
          : now,
      baselineTokens: Math.max(0, Math.round(Number(currentSessionTokens) || 0)),
      warned5Pct: false,
      canceled: false,
      finalNoticeSent: false,
    };

    this.caps.set(this.key(harnessId, sessionId), cap);
    this.recordHeartbeat(harnessId, { sessionId: cap.sessionId, working: true });
    this._save();
    return { cap, reused: false };
  }

  // A CLI budget created before a conversation exists belongs to the first
  // session that checks in. Move it once, preserving elapsed time and notices.
  claimManualCap(harnessId, sessionId, currentSessionTokens = 0, buckets = {}) {
    if (!sessionId || this.getCap(harnessId, sessionId)) return;
    const pending = this.getCap(harnessId, null);
    if (pending?.source !== "manual") return;
    this.caps.delete(this.key(harnessId, null));
    pending.sessionId = sessionId;
    // A resumed conversation may already have a long history. Start counting
    // at the first check-in, but keep the timer started by the CLI.
    pending.baselineTokens = Math.max(0, Math.round(currentSessionTokens || 0));
    pending.baselineReasoning = buckets?.reasoning || 0;
    pending.baselineOutput = buckets?.output || 0;
    this.caps.set(this.key(harnessId, sessionId), pending);
    this._save();
  }

  stopCap(harnessId, sessionId = null) {
    const existed = this.caps.delete(this.key(harnessId, sessionId));
    if (existed) this._save();
    return existed;
  }

  clearAllCaps() {
    this.caps.clear();
    this._save();
  }

  getCap(harnessId, sessionId) {
    if (sessionId === undefined) return this.focusedCap(harnessId) ?? null;
    return this.caps.get(this.key(harnessId, sessionId)) ?? null;
  }

  computeCapMetrics(harnessId, harnessData, cap = this.focusedCap(harnessId)) {
    if (!cap) return null;

    const now = Date.now();
    // Use the cap's specific session tokens if available so switching/other tabs never scramble the math
    const current = harnessData?.current;
    const matches = current?.id === cap.sessionId;
    const currentTokensTotal = (matches ? current?.tokens : null) ?? cap.baselineTokens;
    const usedTokens =
      currentTokensTotal >= cap.baselineTokens
        ? currentTokensTotal - cap.baselineTokens
        : currentTokensTotal;
    const elapsedMs = Math.max(0, now - cap.startTimeMs);

    const tokenRatio = cap.maxTokens ? usedTokens / cap.maxTokens : 0;
    const timeRatio = cap.maxTimeMs ? elapsedMs / cap.maxTimeMs : 0;
    const buckets = matches ? current?.buckets : null;
    const delta = (total, baseline = 0) => total == null ? 0 : total >= baseline ? total - baseline : total;
    const usedReasoningTokens = delta(buckets?.reasoning, cap.baselineReasoning);
    const usedOutputTokens = delta(buckets?.output, cap.baselineOutput);
    const reasoningRatio = cap.maxReasoningTokens ? usedReasoningTokens / cap.maxReasoningTokens : 0;
    const outputRatio = cap.maxOutputTokens ? usedOutputTokens / cap.maxOutputTokens : 0;
    const maxRatio = Math.max(tokenRatio, timeRatio, reasoningRatio, outputRatio);

    const remainingTokens = cap.maxTokens ? Math.max(0, cap.maxTokens - usedTokens) : null;
    const remainingTimeMs = cap.maxTimeMs ? Math.max(0, cap.maxTimeMs - elapsedMs) : null;

    const warnAt = typeof this.cfg.warnFraction === "number" ? this.cfg.warnFraction : 0.95;
    let phase = "ok";
    if (maxRatio >= 1.0 || cap.canceled) {
      phase = "exceeded";
    } else if (maxRatio >= warnAt) {
      phase = "warning";
    }

    return {
      id: cap.id,
      harnessId,
      sessionId: cap.sessionId,
      label: cap.label,
      startTimeMs: cap.startTimeMs,
      maxTokens: cap.maxTokens,
      maxTimeMs: cap.maxTimeMs,
      usedTokens,
      reasoningReported: !!buckets?.reasoningReported, outputReported: !!buckets?.outputReported,
      usedReasoningTokens, usedOutputTokens, reasoningRatio, outputRatio,
      maxReasoningTokens: cap.maxReasoningTokens ?? null,
      maxOutputTokens: cap.maxOutputTokens ?? null,
      elapsedMs,
      remainingTokens,
      remainingTimeMs,
      tokenRatio: Math.min(1, Math.max(0, tokenRatio)),
      timeRatio: Math.min(1, Math.max(0, timeRatio)),
      maxRatio,
      phase,
      warned5Pct: cap.warned5Pct,
      canceled: cap.canceled,
    };
  }

  evaluateForAi(harnessId, harnessData, {
    sessionId = harnessData?.current?.id ?? null, consumeNotices = true, source = "hook",
  } = {}) {
    const current = harnessData?.current;
    this.claimManualCap(harnessId, sessionId, current?.id === sessionId ? current.tokens : 0, current?.id === sessionId ? current.buckets : null);
    const cap = this.getCap(harnessId, sessionId);
    if (!cap) {
      return {
        hasCap: false,
        status: "none",
        notifyAi: false,
        hardStop: false,
        terminateTurn: false,
        message: "",
        metrics: null,
      };
    }

    const metrics = this.computeCapMetrics(harnessId, harnessData, cap);
    const warnAt = typeof this.cfg.warnFraction === "number" ? this.cfg.warnFraction : 0.95;

    if (metrics.maxRatio >= 1.0 || cap.canceled) {
      const shouldNotifyFinal = !cap.finalNoticeSent;
      const shouldTerminate = source === "pre_invocation";

      if (consumeNotices) {
        cap.canceled = true;
        if (shouldNotifyFinal) {
          cap.finalNoticeSent = true;
        }
        this._save();
      }

      const parts = [];
      if (cap.maxTokens) parts.push(`${formatTokensCompact(metrics.usedTokens)} / ${formatTokensCompact(cap.maxTokens)} tokens`);
      if (cap.maxReasoningTokens) parts.push(metrics.usedReasoningTokens + " / " + cap.maxReasoningTokens + " reasoning tokens");
      if (cap.maxOutputTokens) parts.push(metrics.usedOutputTokens + " / " + cap.maxOutputTokens + " output tokens");
      if (cap.maxTimeMs) parts.push(`${formatDurationHuman(metrics.elapsedMs)} / ${formatDurationHuman(cap.maxTimeMs)}`);

      return {
        hasCap: true,
        status: "exceeded",
        notifyAi: shouldNotifyFinal,
        hardStop: true,
        terminateTurn: shouldTerminate,
        message:
          `[CapIt LIMIT REACHED: ${parts.join(" | ")}] ` +
          "Stop work now. Do not call further tools. If the host allows it, summarize completed work briefly.",
        metrics,
      };
    }

    if (metrics.maxRatio >= warnAt) {
      const shouldWarnNow = !cap.warned5Pct && !(harnessId === "antigravity" && source === "pre_tool");
      // Antigravity pre-tool can deny, but cannot deliver a warning.
      if (consumeNotices && shouldWarnNow) {
        cap.warned5Pct = true;
        this._save();
      }

      const remParts = [];
      if (cap.maxReasoningTokens) remParts.push((cap.maxReasoningTokens - metrics.usedReasoningTokens) + " reasoning tokens left");
      if (cap.maxOutputTokens) remParts.push((cap.maxOutputTokens - metrics.usedOutputTokens) + " output tokens left");
      if (cap.maxTimeMs !== null) {
        remParts.push(`${formatDurationHuman(metrics.remainingTimeMs)} remaining (of ${formatDurationHuman(cap.maxTimeMs)})`);
      }
      if (cap.maxTokens !== null) {
        remParts.push(`${formatTokensCompact(metrics.remainingTokens)} tokens remaining (of ${formatTokensCompact(cap.maxTokens)})`);
      }

      return {
        hasCap: true,
        // Keep the original status for clients using the default threshold.
        status: shouldWarnNow ? (warnAt === 0.95 ? "warn_5pct" : "warning") : "warned",
        notifyAi: shouldWarnNow,
        hardStop: false,
        terminateTurn: false,
        message: shouldWarnNow
          ? `[CapIt WARNING: ${remParts.join(" | ")}] ` +
            `${formatPercent(1 - metrics.maxRatio)} remains before the first limit is reached. ` +
            `Stop starting new work immediately, prepare a clear summary of everything you accomplished and created, and deliver it to the user now.`
          : "",
        metrics,
      };
    }

    return {
      hasCap: true,
      status: "ok",
      notifyAi: false,
      hardStop: false,
      terminateTurn: false,
      message: "",
      metrics,
    };
  }
}
