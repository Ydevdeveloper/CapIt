import fs from "node:fs";
import path from "node:path";
import { HOME_DIR, computeEffectiveTokens, computeRawTokens } from "../../shared/config.mjs";
import { getCachedFile, pruneCacheByPrefix, setCachedFile } from "./cache.mjs";
import { followFile } from "./follow.mjs";

const CODEX_ROOT = path.join(HOME_DIR, ".codex");
const CODEX_SESSIONS = path.join(CODEX_ROOT, "sessions");
const CODEX_ARCHIVED = path.join(CODEX_ROOT, "archived_sessions");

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
  return { firstTs: null, lastTs: null, prevTs: null, elapsedMs: 0, latestTotals: null, sessionId: null };
}

function parseCodexSession(filePath, idleGapCapMs) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }

  const cached = getCachedFile(filePath, stat.mtimeMs, stat.size);
  if (cached) return cached;

  let history;
  try {
    history = followFile(filePath, stat, newHistory, (h, line) => {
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

      if (!line.includes('"token_count"') && !line.includes('"session_meta"')) return;

      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }

      if (obj.type === "session_meta" && obj.payload?.id) {
        h.sessionId = obj.payload.id;
      }

      const p = obj.payload;
      if (p && p.type === "token_count" && p.info?.total_token_usage) {
        h.latestTotals = p.info.total_token_usage;
      }
    }).acc;
  } catch {
    return null;
  }
  const { firstTs, lastTs, elapsedMs, latestTotals } = history;
  const sessionId = history.sessionId || path.basename(filePath, ".jsonl");

  const buckets = emptyBuckets();
  if (latestTotals) {
    const rawInput = Number(latestTotals.input_tokens) || 0;
    const cachedInput = Number(latestTotals.cached_input_tokens) || 0;
    const cacheWrite = Number(latestTotals.cache_write_input_tokens) || 0;
    const output = Number(latestTotals.output_tokens) || 0;
    const reasoning = Number(latestTotals.reasoning_output_tokens) || 0;

    buckets.uncachedInput = rawInput >= cachedInput ? rawInput - cachedInput : rawInput;
    buckets.cacheRead = cachedInput;
    buckets.cacheWrite = cacheWrite;
    buckets.output = output >= reasoning ? output - reasoning : output;
    buckets.reasoning = reasoning;
    buckets.reasoningReported = Number.isFinite(latestTotals.reasoning_output_tokens);
    buckets.outputReported = Number.isFinite(latestTotals.output_tokens);
  }

  const data = {
    id: sessionId,
    mtimeMs: stat.mtimeMs,
    firstTs: firstTs || stat.birthtimeMs || stat.mtimeMs,
    lastTs: lastTs || stat.mtimeMs,
    elapsedMs,
    buckets,
  };

  setCachedFile(filePath, stat.mtimeMs, stat.size, data);
  return data;
}

export function scanCodex(cfg, activeHint = null) {
  const installed = fs.existsSync(CODEX_ROOT);
  const totalBuckets = emptyBuckets();
  let totalElapsedMs = 0;
  let sessionCount = 0;
  let latestActive = null;

  if (!installed) {
    return {
      id: "codex",
      name: "Codex",
      installed: false,
      active: false,
      total: { tokens: 0, rawTokens: 0, elapsedMs: 0, sessions: 0, buckets: totalBuckets },
      current: null,
    };
  }

  const now = Date.now();
  const files = [];
  if (fs.existsSync(CODEX_SESSIONS)) collectJsonlFiles(CODEX_SESSIONS, files);
  if (fs.existsSync(CODEX_ARCHIVED)) collectJsonlFiles(CODEX_ARCHIVED, files);
  const seen = new Set(files);

  for (const filePath of files) {
    const parsed = parseCodexSession(filePath, cfg.sessionIdleGapCapMs);
    if (!parsed) continue;
    sessionCount++;
    addBuckets(totalBuckets, parsed.buckets);
    totalElapsedMs += parsed.elapsedMs;

    const isHintedWorking =
      Boolean(activeHint?.working) &&
      (activeHint.sessionId === parsed.id || activeHint.filePath === filePath);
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

  pruneCacheByPrefix(CODEX_SESSIONS, seen);
  pruneCacheByPrefix(CODEX_ARCHIVED, seen);
  if (latestActive) totalElapsedMs += latestActive.liveExtraMs;

  return {
    id: "codex",
    name: "Codex",
    installed: true,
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
