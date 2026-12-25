import { scanAntigravity } from "./antigravity.mjs";
import { scanClaude } from "./claude.mjs";
import { scanCodex } from "./codex.mjs";
import { scanOpenCode } from "./opencode.mjs";

const scanners = {
  antigravity: scanAntigravity,
  claude: scanClaude,
  codex: scanCodex,
  opencode: scanOpenCode,
};
export const HARNESS_ORDER = Object.keys(scanners);

// A prompt can arrive before the host updates its busy flag. Look up a named
// session for accounting without making idle rows active in the desktop view.
export function scanSession(cfg, harness, sessionId, fallbackHint) {
  if (!Object.hasOwn(scanners, harness)) return null;
  const hint = sessionId ? { sessionId, working: true, includeIdle: true } : fallbackHint;
  const data = scanners[harness](cfg, hint);
  return sessionId && data.current?.id !== sessionId ? null : data;
}

export function scanAllHarnesses(cfg, hintsByHarness = {}) {
  const results = {};
  for (const id of HARNESS_ORDER) results[id] = scanners[id](cfg, hintsByHarness[id]);

  const list = HARNESS_ORDER.map((id) => results[id]);
  const installed = list.filter((h) => h.installed);
  const active = list.filter((h) => h.active);

  return {
    harnesses: results,
    ordered: list,
    installedIds: installed.map((h) => h.id),
    activeIds: active.map((h) => h.id),
  };
}
