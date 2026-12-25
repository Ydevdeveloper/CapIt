export function formatPercent(fraction) {
  return `${Number((fraction * 100).toFixed(2))}%`;
}

export function formatTokensCompact(n) {
  const num = Math.max(0, Math.round(Number(n) || 0));
  if (num >= 1_000_000_000_000) {
    const v = num / 1_000_000_000_000;
    return `${v >= 100 ? Math.round(v) : Number(v.toFixed(v >= 10 ? 1 : 2))}T`;
  }
  if (num >= 1_000_000_000) {
    const v = num / 1_000_000_000;
    return `${v >= 100 ? Math.round(v) : Number(v.toFixed(v >= 10 ? 1 : 2))}B`;
  }
  if (num >= 1_000_000) {
    const v = num / 1_000_000;
    return `${v >= 100 ? Math.round(v) : Number(v.toFixed(v >= 10 ? 1 : 2))}M`;
  }
  if (num >= 1_000) {
    const v = num / 1_000;
    return `${v >= 100 ? Math.round(v) : Number(v.toFixed(1))}k`;
  }
  return String(num);
}

export function formatTokensFull(n) {
  return Math.max(0, Math.round(Number(n) || 0)).toLocaleString("en-US");
}

export function formatDurationCompact(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (x) => String(x).padStart(2, "0");
  if (hrs > 0) {
    return `${hrs}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

export function formatDurationHuman(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}
