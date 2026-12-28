import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const HOME_DIR = os.homedir();
export const CAPIT_HOME = path.join(HOME_DIR, ".capit");
export const STATE_FILE = path.join(CAPIT_HOME, "state.json");
export const CONFIG_FILE = path.join(CAPIT_HOME, "config.json");
export const OFF_FILE = path.join(CAPIT_HOME, "off"); // Present while CapIt is turned off.
export const DAEMON_PID_FILE = path.join(CAPIT_HOME, "daemon.pid");
const envPort = Number(process.env.CAPIT_PORT);

export const DEFAULT_CONFIG = {
  port: Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 ? envPort : 47821,
  strictMode: false, // Block ordinary tools when budget checks are unavailable.
  autoStart: true, // Let coding tools start the daemon when it is not running.
  host: "127.0.0.1",
  // "effective" = uncachedInput + cacheWrite + output + reasoning + 0.10 * cacheRead
  // "raw"       = uncachedInput + cacheWrite + cacheRead + output + reasoning
  // "uncached"  = uncachedInput + cacheWrite + output + reasoning
  tokenMode: "effective",
  cacheReadWeight: 0.1,
  warnFraction: 0.95, // Fraction of the budget consumed when the warning fires.
  activeWindowMs: 120_000, // 2 minutes recent log activity = active session
  sessionIdleGapCapMs: 600_000, // Cap idle gaps > 10m when summing historical elapsed time
};

export function ensureCapitHome() {
  fs.mkdirSync(CAPIT_HOME, { recursive: true });
}

export function loadConfig() {
  ensureCapitHome();
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8").replace(/^\uFEFF/, ""));
      // A copied config must never expose the unauthenticated daemon to
      // another machine or redirect hook traffic away from loopback.
      const cfg = { ...DEFAULT_CONFIG, ...parsed, host: DEFAULT_CONFIG.host };
      if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) {
        cfg.port = DEFAULT_CONFIG.port;
      }
      if (!Number.isFinite(cfg.warnFraction) || cfg.warnFraction <= 0 || cfg.warnFraction > 1) {
        cfg.warnFraction = DEFAULT_CONFIG.warnFraction;
      }
      return cfg;
    }
  } catch {
    // Fallback to defaults
  }
  return { ...DEFAULT_CONFIG };
}

export function getDaemonUrl(cfg = loadConfig()) {
  return `http://${cfg.host}:${cfg.port}`;
}

export function getWidgetExePath() {
  const candidates = [
    path.join(REPO_ROOT, "meter", "CapItWidget.exe"), // The ready-made package.
    path.join(REPO_ROOT, "widget", "bin", "Release", "net10.0-windows", "CapItWidget.exe"),
    path.join(REPO_ROOT, "widget", "bin", "Release", "net9.0-windows", "CapItWidget.exe"),
    path.join(REPO_ROOT, "widget", "bin", "Release", "net8.0-windows", "CapItWidget.exe"),
    path.join(REPO_ROOT, "widget", "bin", "Debug", "net10.0-windows", "CapItWidget.exe"),
    path.join(CAPIT_HOME, "bin", "CapItWidget.exe"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

export function computeEffectiveTokens(buckets, cfg = DEFAULT_CONFIG) {
  const uncachedInput = Math.max(0, Number(buckets.uncachedInput) || 0);
  const cacheWrite = Math.max(0, Number(buckets.cacheWrite) || 0);
  const cacheRead = Math.max(0, Number(buckets.cacheRead) || 0);
  const output = Math.max(0, Number(buckets.output) || 0);
  const reasoning = Math.max(0, Number(buckets.reasoning) || 0);

  if (cfg.tokenMode === "raw") {
    return uncachedInput + cacheWrite + cacheRead + output + reasoning;
  }
  if (cfg.tokenMode === "uncached") {
    return uncachedInput + cacheWrite + output + reasoning;
  }
  const weight = typeof cfg.cacheReadWeight === "number" ? cfg.cacheReadWeight : 0.1;
  return Math.round(uncachedInput + cacheWrite + output + reasoning + cacheRead * weight);
}

export function computeRawTokens(buckets) {
  return (
    Math.max(0, Number(buckets.uncachedInput) || 0) +
    Math.max(0, Number(buckets.cacheWrite) || 0) +
    Math.max(0, Number(buckets.cacheRead) || 0) +
    Math.max(0, Number(buckets.output) || 0) +
    Math.max(0, Number(buckets.reasoning) || 0)
  );
}
