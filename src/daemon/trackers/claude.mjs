import fs from "node:fs";
import path from "node:path";
import { HOME_DIR, computeEffectiveTokens, computeRawTokens } from "../../shared/config.mjs";
import { getCachedFile, pruneCacheByPrefix, setCachedFile } from "./cache.mjs";
import { followFile } from "./follow.mjs";

const CLAUDE_ROOT = path.join(HOME_DIR, ".claude");
const CLAUDE_PROJECTS = path.join(CLAUDE_ROOT, "projects");

function emptyBuckets() {
  return { uncachedInput: 0, cacheWrite: 0, cacheRead: 0, output: 0, reasoning: 0 };
}

function addBuckets(target, src) {
  target.uncachedInput += src.uncachedInput;
  target.cacheWrite += src.cacheWrite;
  target.cacheRead += src.cacheRead;
  target.output += src.output;
  target.reasoning += src.reasoning;
}

function collectJsonlFiles(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      collectJsonlFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
  return out;
}

const TS_RE = /"timestamp"\s*:\s*"([^"]+)"/;

function newHistory() {
  return { perRequest: new Map(), firstTs: null, lastTs: null, prevTs: null, elapsedMs: 0, sessionId: null, lineIdx: 0 };
}

function parseClaudeSession({ filePath, mtimeMs, size, birthtimeMs }, idleGapCapMs, deadline) {
  const cached = getCachedFile(filePath, mtimeMs, size);
  if (cached) return cached;

  let history;
  try {
    const { acc, done } = followFile(filePath, { mtimeMs, size }, newHistory, (h, line) => {
      h.lineIdx++;
      if (line[0] !== "{") return;

      const tsMatch = TS_RE.exec(line);
      if (tsMatch) {
        const ts = Date.parse(tsMatch[1]);
        if (Number.isFinite(ts)) {
          if (h.firstTs === null) h.firstTs = ts;
          if (h.prevTs !== null && ts > h.prevTs) {
            h.elapsedMs += Math.min(ts - h.prevTs, idleGapCapMs);
          }
          h.prevTs = ts;
          h.lastTs = ts;
        }
      }

      if (!line.includes('"usage"')) return;

      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }

      if (obj.sessionId && typeof obj.sessionId === "string") {
        h.sessionId = obj.sessionId;
      }

      const usage = obj.message?.usage || obj.usage;
      if (usage && typeof usage === "object") {
        const key = obj.requestId || obj.message?.id || obj.uuid || `line_${h.lineIdx}`;
        const prev = h.perRequest.get(key) || emptyBuckets();
        const inp = Number(usage.input_tokens) || 0;
        const cw = Number(usage.cache_creation_input_tokens) || 0;
        const cr = Number(usage.cache_read_input_tokens) || 0;
        const out = Number(usage.output_tokens) || 0;
        const think = Number(usage.output_tokens_details?.thinking_tokens) || 0;
        prev.uncachedInput = Math.max(prev.uncachedInput, inp);
        prev.cacheWrite = Math.max(prev.cacheWrite, cw);
        prev.cacheRead = Math.max(prev.cacheRead, cr);
        prev.output = Math.max(prev.output, out >= think ? out - think : out);
        prev.reasoning = Math.max(prev.reasoning, think);
        prev.reasoningReported ||= Number.isFinite(usage.output_tokens_details?.thinking_tokens);
        prev.outputReported ||= Number.isFinite(usage.output_tokens);
        h.perRequest.set(key, prev);
      }
    }, deadline);
    if (!done) return null;
    history = acc;
  } catch {
    return null;
  }

  const buckets = emptyBuckets();
  for (const reqBuckets of history.perRequest.values()) mergeBuckets(buckets, reqBuckets);

  const data = {
    id: history.sessionId || ownerId(filePath) || path.basename(filePath, ".jsonl"),
    mtimeMs,
    firstTs: history.firstTs || birthtimeMs || mtimeMs,
    lastTs: history.lastTs || mtimeMs,
    elapsedMs: history.elapsedMs,
    buckets,
  };

  setCachedFile(filePath, mtimeMs, size, data);
  return data;
}

function mergeBuckets(target, src) {
  addBuckets(target, src);
  target.reasoningReported ||= !!src.reasoningReported;
  target.outputReported ||= !!src.outputReported;
}

// Subagents write to <project>/<session>/subagents/, beside <session>.jsonl.
function ownerId(filePath) {
  const parts = path.relative(CLAUDE_PROJECTS, filePath).split(path.sep);
  return parts.length > 2 ? parts[1] : null;
}

function belongsTo(filePath, sessionId) {
  return Boolean(sessionId) &&
    (path.basename(filePath, ".jsonl") === sessionId || ownerId(filePath) === sessionId);
}

export function scanClaude(cfg, activeHint = null) {
  const installed = fs.existsSync(CLAUDE_ROOT);
  const totalBuckets = emptyBuckets();
  let totalElapsedMs = 0;
  let sessionCount = 0;
  let latestActive = null;

  if (!installed) {
    return {
      id: "claude",
      name: "Claude Code",
      installed: false,
      active: false,
      total: { tokens: 0, rawTokens: 0, elapsedMs: 0, sessions: 0, buckets: totalBuckets },
      current: null,
    };
  }

  const now = Date.now();
  const files = fs.existsSync(CLAUDE_PROJECTS) ? collectJsonlFiles(CLAUDE_PROJECTS) : [];
  const seen = new Set(files);
  // A budget check needs one session, not the totals for every project.
  const own = activeHint?.includeIdle ? files.filter((f) => belongsTo(f, activeHint.sessionId)) : [];
  // Sort newest first so active & recent sessions are ALWAYS parsed immediately
  const withStat = [];
  for (const filePath of own.length ? own : files) {
    try {
      const st = fs.statSync(filePath);
      withStat.push({ filePath, mtimeMs: st.mtimeMs, size: st.size, birthtimeMs: st.birthtimeMs });
    } catch {}
  }
  withStat.sort((a, b) => b.mtimeMs - a.mtimeMs);

  // Index old history in short slices so it never holds up a budget check.
  const deadline = performance.now() + (cfg.maxColdMsPerScan || 200);
  let pending = false;

  // A session and its subagents share one ID and one budget.
  const sessions = new Map();
  for (const item of withStat) {
    const needed = now - item.mtimeMs <= Math.max(cfg.activeWindowMs, 600_000) ||
      belongsTo(item.filePath, activeHint?.sessionId);
    if (!needed && performance.now() > deadline && !getCachedFile(item.filePath, item.mtimeMs, item.size)) {
      pending = true;
      continue;
    }
    const parsed = parseClaudeSession(item, cfg.sessionIdleGapCapMs, needed ? Infinity : deadline);
    if (!parsed) {
      if (!needed) pending = true;
      continue;
    }
    addBuckets(totalBuckets, parsed.buckets);
    totalElapsedMs += parsed.elapsedMs;

    let session = sessions.get(parsed.id);
    if (!session) {
      session = { id: parsed.id, mtimeMs: 0, firstTs: Infinity, lastTs: 0, elapsedMs: 0, buckets: emptyBuckets(), files: [] };
      sessions.set(parsed.id, session);
    }
    mergeBuckets(session.buckets, parsed.buckets);
    session.mtimeMs = Math.max(session.mtimeMs, parsed.mtimeMs);
    session.firstTs = Math.min(session.firstTs, parsed.firstTs);
    session.lastTs = Math.max(session.lastTs, parsed.lastTs);
    // Subagents run alongside the main conversation, so do not add their time.
    session.elapsedMs = Math.max(session.elapsedMs, parsed.elapsedMs);
    session.files.push(item.filePath);
  }
  sessionCount = sessions.size;

  for (const parsed of sessions.values()) {
    const isHintedWorking =
      Boolean(activeHint?.working) &&
      (activeHint.sessionId === parsed.id || parsed.files.includes(activeHint.filePath));
    const wasStopped =
      activeHint &&
      activeHint.working === false &&
      activeHint.stoppedAt > 0 &&
      parsed.mtimeMs <= activeHint.stoppedAt + 2000;
    const isRecentlyUpdated = !wasStopped && now - parsed.mtimeMs <= cfg.activeWindowMs;

    if (isHintedWorking || isRecentlyUpdated) {
      const liveExtraMs =
        isHintedWorking || now - parsed.mtimeMs <= 30_000
          ? Math.max(0, Math.min(now - parsed.lastTs, cfg.sessionIdleGapCapMs))
          : 0;
      const candidate = {
        id: parsed.id,
        title: parsed.id.slice(0, 8),
        startMs: parsed.firstTs,
        lastActivityMs: Math.max(parsed.lastTs, parsed.mtimeMs),
        elapsedMs: parsed.elapsedMs + liveExtraMs,
        liveExtraMs,
        tokens: computeEffectiveTokens(parsed.buckets, cfg),
        rawTokens: computeRawTokens(parsed.buckets),
        buckets: { ...parsed.buckets },
        priority: isHintedWorking ? 3 : 1,
      };
      if (
        !latestActive ||
        candidate.priority > latestActive.priority ||
        (candidate.priority === latestActive.priority &&
          candidate.lastActivityMs > latestActive.lastActivityMs)
      ) {
        latestActive = candidate;
      }
    }
  }

  pruneCacheByPrefix(CLAUDE_PROJECTS, seen);
  if (latestActive) totalElapsedMs += latestActive.liveExtraMs;

  return {
    id: "claude",
    name: "Claude Code",
    installed: true,
    pending,
    active: Boolean(latestActive),
    total: {
      tokens: computeEffectiveTokens(totalBuckets, cfg),
      rawTokens: computeRawTokens(totalBuckets),
      elapsedMs: totalElapsedMs,
      sessions: sessionCount,
      buckets: totalBuckets,
    },
    current: latestActive
      ? {
          id: latestActive.id,
          title: latestActive.title,
          startMs: latestActive.startMs,
          lastActivityMs: latestActive.lastActivityMs,
          elapsedMs: latestActive.elapsedMs,
          tokens: latestActive.tokens,
          rawTokens: latestActive.rawTokens,
          buckets: latestActive.buckets,
        }
      : null,
  };
}
