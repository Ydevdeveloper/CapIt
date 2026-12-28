/**
 * Comprehensive natural-language parser for CapIt slash commands and user-stated token/time caps.
 *
 * Supports digits, underscores/commas, decimals, K/M/B/T suffixes, long words, and spelled-out
 * English numbers all the way up to Trillions (e.g. "500K", "1mil", "1.5B", "2T", "1 trillion",
 * "half a million", "two hundred fifty thousand", "one and a half million", "half an hour",
 * "fifteen minutes", "1h 30m").
 *
 * Also paired with native AI MCP activation (`capit_start`) in all 4 harnesses as a fallback
 * for any creative or indirect phrasing.
 */
import { createHash } from "node:crypto";

const SMALL_WORDS = {
  zero: 0,
  one: 1,
  a: 1,
  an: 1,
  two: 2,
  couple: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  dozen: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

const SCALE_MULT = {
  k: 1e3,
  grand: 1e3,
  thousand: 1e3,
  thousands: 1e3,
  m: 1e6,
  mil: 1e6,
  mill: 1e6,
  mils: 1e6,
  mills: 1e6,
  mln: 1e6,
  mn: 1e6,
  millie: 1e6,
  million: 1e6,
  millions: 1e6,
  b: 1e9,
  bil: 1e9,
  bill: 1e9,
  bils: 1e9,
  bills: 1e9,
  bn: 1e9,
  billion: 1e9,
  billions: 1e9,
  t: 1e12,
  tril: 1e12,
  trill: 1e12,
  trils: 1e12,
  trills: 1e12,
  tn: 1e12,
  trillion: 1e12,
  trillions: 1e12,
};

const SCALE_REGEX_SRC =
  "(?:trillions?|trills?|trils?|tn|billions?|bills?|bils?|bn|millions?|mills?|mils?|millie|mln|mn|thousands?|grand|k|m|b|t)";

/**
 * Parses a numeric expression containing digits and/or English number words + K/M/B/T scales up to trillions.
 * Examples:
 *   "150k" -> 150000
 *   "1mil" -> 1000000
 *   "1.5B" -> 1500000000
 *   "2T" -> 2000000000000
 *   "half a million" -> 500000
 *   "quarter million" -> 250000
 *   "one and a half million" -> 1500000
 *   "two hundred fifty thousand" -> 250000
 *   "1_000_000" -> 1000000
 */
export function parseFlexibleNumber(expr) {
  if (!expr) return null;
  let s = String(expr)
    .toLowerCase()
    .replace(/[_]/g, "")
    .replace(/,/g, "")
    .replace(/-/g, " ")
    .trim();
  if (!s) return null;

  // Split glued digit+suffix like "1.5mil", "500k", "2t", "10b"
  s = s.replace(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${SCALE_REGEX_SRC})\\b`, "gi"), "$1 $2");

  // Handle "X and a half [scale]" -> (X + 0.5) * scale
  const andHalf = s.match(
    new RegExp(`^(.+?)\\s+and\\s+(?:a\\s+)?half(?:\\s+(?:of\\s+)?(?:a\\s+)?(${SCALE_REGEX_SRC}))?$`, "i")
  );
  if (andHalf) {
    const base = parseFlexibleNumber(andHalf[1]);
    if (base !== null) {
      const mult = andHalf[2] ? SCALE_MULT[andHalf[2].toLowerCase()] || 1 : 1;
      return mult > 1 ? Math.round((base + 0.5) * mult) : base + 0.5;
    }
  }

  // Handle "half (a/an/of a) [scale]" or "quarter (of a) [scale]"
  const fracMatch = s.match(
    new RegExp(`^(?:a\\s+)?(half|quarter)\\s+(?:of\\s+)?(?:an?\\s+)?(${SCALE_REGEX_SRC})$`, "i")
  );
  if (fracMatch) {
    const frac = fracMatch[1] === "half" ? 0.5 : 0.25;
    const mult = SCALE_MULT[fracMatch[2].toLowerCase()] || 1;
    return Math.round(frac * mult);
  }
  if (/^(?:a\s+)?half(?:\s+(?:of\s+)?an?)?$/i.test(s)) return 0.5;
  if (/^(?:a\s+)?quarter(?:\s+(?:of\s+)?an?)?$/i.test(s)) return 0.25;

  const words = s.split(/\s+/).filter((w) => w && w !== "and" && w !== "of");
  if (words.length === 0) return null;

  let total = 0;
  let current = 0;
  let sawAny = false;

  for (const w of words) {
    if (/^\d+(?:\.\d+)?$/.test(w)) {
      current += Number.parseFloat(w);
      sawAny = true;
    } else if (Object.prototype.hasOwnProperty.call(SMALL_WORDS, w)) {
      current += SMALL_WORDS[w];
      sawAny = true;
    } else if (w === "hundred" || w === "hundreds") {
      current = (current === 0 ? 1 : current) * 100;
      sawAny = true;
    } else if (Object.prototype.hasOwnProperty.call(SCALE_MULT, w)) {
      const mult = SCALE_MULT[w];
      total += (current === 0 ? 1 : current) * mult;
      current = 0;
      sawAny = true;
    } else {
      // Unknown word breaks clean number phrase
      return null;
    }
  }

  if (!sawAny) return null;
  const result = total + current;
  return Number.isFinite(result) && result > 0 ? result : null;
}

export function parseTokenAmount(numStr, unitStr = "") {
  const combined = `${numStr || ""} ${unitStr || ""}`.trim();
  const v = parseFlexibleNumber(combined);
  return v !== null ? Math.round(v) : null;
}

export function parseDurationMs(numStr, unitStr = "") {
  const val = parseFlexibleNumber(numStr);
  if (val === null || !Number.isFinite(val) || val <= 0) return null;
  const u = (unitStr || "").toLowerCase();
  if (u.startsWith("d")) return Math.round(val * 86_400_000);
  if (u.startsWith("h")) return Math.round(val * 3_600_000);
  if (u.startsWith("m")) return Math.round(val * 60_000);
  if (u.startsWith("s")) return Math.round(val * 1_000);
  return null;
}

function normalizePrompt(rawText) {
  return String(rawText || "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .replace(/<\/?USER_REQUEST>/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Keep the prompt out of persisted state, including text past the old 400-character boundary.
export function normalizePromptKey(rawText) {
  return createHash("sha256").update(normalizePrompt(rawText)).digest("hex");
}

export const PRESETS = {
  quick: { maxTimeMs: 30000, maxTokens: 5000 },
  small: { maxTimeMs: 120000, maxTokens: 25000 },
  normal: { maxTimeMs: 600000, maxTokens: 100000 },
  deep: { maxTimeMs: 1800000, maxTokens: 500000 },
  unlimited: {},
};

export const LIMITS = ["maxTokens", "maxTimeMs", "maxReasoningTokens", "maxOutputTokens"];
export function budgetFields(input) {
  return Object.fromEntries(LIMITS.filter(key => Number.isSafeInteger(input?.[key]) && input[key] > 0)
    .map(key => [key, input[key]]));
}

function parseCommandBudget(raw) {
  let rest = raw.trim();
  const result = {};
  // Consume every quantity so an invalid second limit cannot silently disappear.
  while (rest) {
    const m = /^(?:(reasoning|thinking|output|total|tokens?|time)\s+)?(\d[\d,_]*(?:\.\d+)?)\s*(million|mil|thousand|[kmbt]|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|[shd])?(?:\s*(?:(reasoning|output|total)\s+)?tokens?)?(?=\s|,|$)/i.exec(rest);
    if (!m) return null;
    const type = (m[1] || m[4] || "").toLowerCase();
    const unit = m[3] || "";
    const duration = /^(?:s|h|d)/i.test(unit) || /^min/i.test(unit) ||
      (/^m$/i.test(unit) && (type === "time" || type === "thinking" ||
        (unit === "m" && !type && !/tokens?$/i.test(m[0]))));
    if (duration && type && !["thinking", "time"].includes(type)) return null;
    const field = duration ? "maxTimeMs" : type === "output" ? "maxOutputTokens" :
      ["reasoning", "thinking"].includes(type) ? "maxReasoningTokens" : "maxTokens";
    if (!duration && type === "time") return null;
    const amount = duration ? parseDurationMs(m[2], unit) : parseTokenAmount(m[2], unit);
    if (!Number.isSafeInteger(amount) || amount <= 0 || (duration && amount > 604800000)) return null;
    if (result[field] && field !== "maxTimeMs") return null;
    result[field] = (result[field] || 0) + amount;
    if (duration && result[field] > 604800000) return null;
    rest = rest.slice(m[0].length).replace(/^[,\s]*(?:(?:and|or)\s+)?/i, "");
  }
  return Object.keys(result).length ? result : null;
}

export function parseUserInput(rawText, config = {}) {
  const prompt = normalizePrompt(rawText);
  const promptKey = prompt ? normalizePromptKey(prompt) : "";
  // Keep quoted examples out of command detection as well as budget detection.
  const text = withoutExamples(prompt);
  if (!text) return { command: null, maxTokens: null, maxTimeMs: null, hasCap: false, promptKey };

  const slashMatch = text.match(/^\/capit(?:\s+(\S+)(?:\s+(.*))?)?$/i);
  if (slashMatch) {
    const sub = (slashMatch[1] || "show").toLowerCase();
    if (sub === "hide" || sub === "close") {
      return { command: "hide", maxTokens: null, maxTimeMs: null, hasCap: false, promptKey };
    }
    if (sub === "unlimited" || sub === "stop" || sub === "clear" || sub === "reset" || sub === "cancel") {
      return { command: "stop", maxTokens: null, maxTimeMs: null, hasCap: false, promptKey };
    }
    if (sub === "off" || sub === "disable") return { command: "off", hasCap: false, promptKey };
    if (sub === "on" || sub === "enable") return { command: "on", hasCap: false, promptKey };
    if (sub === "status") {
      return { command: "status", maxTokens: null, maxTimeMs: null, hasCap: false, promptKey };
    }
    if (sub === "show") return { command: "show", hasCap: false, promptKey };
    const presets = { ...PRESETS, ...config.presets };
    const spec = text.replace(/^\/capit\s+(?:start\s+|preset\s+)?/i, "");
    const name = spec.toLowerCase();
    if (name === "unlimited") return { command: "stop", hasCap: false, promptKey };
    const fields = Object.hasOwn(presets, name) ? budgetFields(presets[name]) : parseCommandBudget(spec);
    if (fields && Object.keys(fields).length) {
      return { maxTokens: null, maxTimeMs: null, ...fields, command: "start", explicit: true, hasCap: true, promptKey };
    }
    const subCaps = findCaps("cap " + spec);
    if (subCaps.maxTokens || subCaps.maxTimeMs) {
      return {
        command: "start",
        maxTokens: subCaps.maxTokens,
        explicit: true,
        maxTimeMs: subCaps.maxTimeMs,
        hasCap: true,
        promptKey,
      };
    }
    return { command: "invalid", hasCap: false, promptKey,
      error: "No budget set. Use /capit 30s 500 tokens, /capit reasoning 5000, or /capit preset quick." };
  }

  const inline = /(?:^|\s)\/capit(?:\s|$)/i.exec(text);
  if (inline && !describesLimit(text, inline.index, inline[0])) {
    const power = /^\s*\/capit\s+(off|on)[.!]?$/i.exec(text.slice(inline.index));
    if (power) return { command: power[1].toLowerCase(), hasCap: false, promptKey };
    const caps = findCaps(text);
    return {
      command: caps.hasCap ? "start" : "show",
      ...caps,
      hasCap: caps.hasCap,
      promptKey,
    };
  }

  const caps = findCaps(text);
  const preset = config.defaultPreset;
  if (!caps.hasCap && preset && preset !== "unlimited") {
    const fields = budgetFields(({ ...PRESETS, ...config.presets })[preset]);
    if (Object.keys(fields).length) return { ...fields, command: "auto_start", hasCap: true, promptKey, fromDefault: true };
  }
  return {
    command: caps.hasCap ? "auto_start" : null,
    ...caps,
    hasCap: caps.hasCap,
    promptKey,
  };
}

// Reusable number-expression building block (digits with optional K/M/B/T OR English number words + scale)
const NUM_WORD_UNIT =
  "(?:half|quarter|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|couple|dozen)";
const NUM_EXPR =
  `(?:` +
  `\\d[\\d,_]*(?:\\.\\d+)?\\s*(?:and\\s+(?:a\\s+)?half\\s+)?(?:${SCALE_REGEX_SRC})?` +
  `|` +
  `(?:a\\s+)?(?:half|quarter)\\s+(?:of\\s+)?(?:an?\\s+)?${SCALE_REGEX_SRC}` +
  `|` +
  `(?:(?:an?|${NUM_WORD_UNIT})(?:[\\s-]+(?:and\\s+)?(?:an?|${NUM_WORD_UNIT}|${SCALE_REGEX_SRC})){0,20})` +
  `)`;

const SCALED_NUM_EXPR =
  `(?:` +
  `\\d[\\d,_]*(?:\\.\\d+)?\\s*(?:and\\s+(?:a\\s+)?half\\s+)?${SCALE_REGEX_SRC}` +
  `|` +
  `(?:a\\s+)?(?:half|quarter)\\s+(?:of\\s+)?(?:an?\\s+)?${SCALE_REGEX_SRC}` +
  `|` +
  `(?:(?:an?|${NUM_WORD_UNIT})(?:[\\s-]+(?:and\\s+)?(?:an?|${NUM_WORD_UNIT})){0,20}\\s+${SCALE_REGEX_SRC})` +
  `)`;

const TIME_NUM_EXPR =
  `(?:` +
  `\\d+(?:\\.\\d+)?` +
  `|` +
  `(?:a\\s+)?(?:half|quarter)(?:\\s+(?:of\\s+)?an?)?` +
  `|` +
  `(?:an?|${NUM_WORD_UNIT})(?:[\\s-]+(?:and\\s+)?(?:a\\s+half|${NUM_WORD_UNIT})){0,20}` +
  `)`;

function withoutExamples(text) {
  return text.replace(/```[\s\S]*?(?:```|$)|`[^`]*`|"[^"]*"|“[^”]*”|(?<!\w)'[^']*'(?!\w)|‘[^’]*’/g, " ").trim();
}

// Evaluate each candidate separately. A prompt can describe a software limit
// and give the agent a different, real deadline in the very same sentence.
function describesLimit(text, index, cue) {
  const before = text.slice(Math.max(0, index - 120), index)
    .replace(/\b(?:for example|for instance|e\.g\.)\s*,?/gi, "example ")
    .split(/[.!?;]|,(?!\d)|\b(?:and|but|then)\s+/i).at(-1).trim();
  const after = text.slice(index + cue.length, index + cue.length + 90).trim();

  // Examples and pasted instructions can contain convincing budget cues.
  if (/\b(?:examples?|samples?|such as|suppose|pretend)\b/i.test(before)) return true;
  if (/\b(?:readme|docs|documentation)\s*:?$/i.test(before) ||
      /^(?:in|to|from) (?:the )?(?:readme|docs|documentation)\b/i.test(after)) return true;
  if (/\b(?:expires?|triggers?|retries|times? out|resets?|refreshes?)$/i.test(before)) return true;

  // Preserve explicit task instructions even when the task is to fix a timer.
  if (/^(?:you\s+(?:only\s+)?have|give\s+(?:you|yourself)|in|within)\b/i.test(cue) ||
      /\b(?:give yourself|you have)(?: an?)?$/i.test(before) ||
      /^(?:for\s+(?:yourself|this task|your work)|to\s+(?:finish|complete))\b/i.test(after)) return false;

  if (/\b(?:document|describe|explain|illustrate|mention|quote|demonstrate|how does|what does|what is)\b/i.test(before)) return true;
  if (/^(?:bug|error|issue|setting|option|example)\b/i.test(after)) return true;
  if (/^(?:for|on) (?:the |an? )?(?:api|requests?|connections?|uploads?|downloads?|server|client|model|files?|calls?|responses?)\b/i.test(after)) return true;
  if (/\b(?:api|server|request|response|upload|download|model|client|connection|socket|http|test|config|retry|countdown|rate)(?:\s+(?:has|uses|an?|the|its|default|of))*$/i.test(before)) return true;

  const timer = /\b(?:timeout|timer)\b/i.test(cue) ||
    (/^for\b/i.test(cue) && /\b(?:timer|timeout)$/i.test(before));
  if (timer && before) return true;
  return /\b(?:cap|limit|budget|deadline)\b/i.test(cue) &&
    /\b(?:implement|fix|change|remove|increase|decrease|raise|lower|debug|test|there's|there is|has|hit|hits)\b/i.test(before);
}

// Work the user can ask the agent to do for a set time, as in "research this
// for 10 minutes". Other verbs ("cache it for 10 minutes") describe the product.
const TIMED_WORK = /^(?:work|research|think|investigate|explore|study|brainstorm|review|focus|look|dig|debug|refactor|fix|improve|polish|read|analy[sz]e|audit|write|practice|continue|keep (?:going|working)|try|search|code|plan|optimi[sz]e|clean|spend|do|use)\b/i;
const FILLER = /^(?:(?:please|now|just|ok|okay|so|then|first|next|also|go|let's|let us|can you|could you|would you|i want you to|i need you to|you (?:can|should|must))\s+)+/i;
const BEHAVIOR = "(?:loads?|renders?|(?:dis)?appears?|fades?|opens?|closes?|starts?|boots?|responds?|returns?|runs?|refresh(?:es)?|reloads?|expires?|logged|dies?|crash(?:es)?|fails?|happens?|vanish(?:es)?|hides?|shows?|finishes|completes|ends?|stops?|animates?|slides?|connects?|reconnects?|syncs?|updates?|executes?|launch(?:es)?|times?)";
const ADVERB = "(?:\\s+(?:out|up|down|in|off|away|back|again|quickly|smoothly|fully|completely|automatically|\\w+ly))?";
const CAUSES_BEHAVIOR = new RegExp(`^(?:make|makes|ensure|have|let|get|help|keep|force)\\b.*\\b${BEHAVIOR}${ADVERB}$`, "i");
const NESTED_BEHAVIOR = new RegExp(
  `\\b(?:that|which|should|must|to|can|will|it|so)\\s+(?:\\w+\\s+){0,2}${BEHAVIOR}\\b(?:\\s+\\w+){0,3}$`, "i");
const STATEMENT = /^(?:i|i['’](?:ll|m|ve)|we|we['’](?:ll|re|ve)|users?|customers?|people|visitors?|the|an?|they|he|she|it|its|our|my|your|sessions?|tokens?|links?|pages?|apps?|when|if|after|because|everything|everyone)\b/i;

// "in 5 minutes" can be a deadline for the agent or a fact about the software.
// Only the former is a budget. A missed one can still be set with /capit.
function describesBehavior(text, index, cue) {
  const sentence = text.slice(Math.max(0, index - 200), index).split(/[.!?;]\s/).at(-1).trim().replace(FILLER, "");
  const clause = sentence.split(/,(?!\d)|\b(?:and|but|then)\s+/i).at(-1).trim().replace(FILLER, "");
  if (!clause) return false;
  if (/^for\b/i.test(cue)) return !TIMED_WORK.test(clause);
  if (/\b(?:done|finished|complete|completed|ready|due|need|want|like)\b/i.test(clause)) return false;
  if (/\b(?:where|when|whenever|because)\s/i.test(clause)) return true;
  if (CAUSES_BEHAVIOR.test(clause) || NESTED_BEHAVIOR.test(clause)) return true;
  return STATEMENT.test(clause) && STATEMENT.test(sentence);
}

const UNIT_SECONDS = { d: 86400, h: 3600, m: 60, s: 1 };
const COMPOUND_UNIT = "(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)";
const COMPOUND = new RegExp(
  `(?<![\\w.,])\\d+(?:\\.\\d+)?\\s*${COMPOUND_UNIT}(?:\\s*(?:and\\s+)?\\d+(?:\\.\\d+)?\\s*${COMPOUND_UNIT})+\\b`, "gi");

// Turn "1h 30m" or "10 minutes 30 seconds" into one quantity so no part is lost.
function joinCompoundDurations(text) {
  return text.replace(COMPOUND, (match) => {
    let total = 0;
    let previous = Infinity;
    for (const [, amount, unit] of match.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
      const size = UNIT_SECONDS[unit[0].toLowerCase()];
      // A capital M means millions, and repeated units are separate quantities.
      if (unit === "M" || size >= previous) return match;
      total += Number(amount) * size;
      previous = size;
    }
    return Number(total.toFixed(3)) + " seconds";
  });
}

export function extractCaps(text) {
  return findCaps(withoutExamples(text));
}

function findCaps(text) {
  let maxTokens = null;
  let maxTimeMs = null;
  const categories = {};
  text = joinCompoundDurations(text)
    .replace(/\b(?:do not|don't|don’t)\s+(?:think|reason|deliberate|spend|use)\s+(?:for\s+)?more than\b/gi, "at most")
    .replace(/\blimit (?:your )?(?:thinking|reasoning|deliberation) (?:time )?to\b/gi, "you have")
    .replace(/\b(?:you (?:only )?have|use|spend|at most|no more than|limit to|within)\s+(\d[\d,_]*(?:\.\d+)?[kmbt]?)\s+(reasoning|thinking|output)\s+tokens?\b/gi,
      (cue, amount, kind, index) => {
        if (!describesLimit(text, index, cue)) {
          const value = parseTokenAmount(amount);
          if (value > 0) categories[/output/i.test(kind) ? "maxOutputTokens" : "maxReasoningTokens"] = value;
        }
        return " ";
      });

  // Carry a shared cue across two explicitly joined limits, in either order.
  // "You have 10 minutes and 50k tokens" gives both quantities a cue.
  text = text.replace(
    /\b(?:you\s+(?:only\s+)?have|use|spend|cap|limit\s+to)\s+\d[\d,_.]*\s*([kmbt]?\s*tokens?|days?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s+(?:and|or)\s+(?=\d[\d,_.]*\s*([kmbt]?\s*tokens?|days?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b)/gi,
    (match, first, second, index) => {
      if (/tokens?$/i.test(first) === /tokens?$/i.test(second) || describesLimit(text, index, match)) return match;
      return match + "you have ";
    }
  );

  // --- TOKEN CAPS (digits or words, up to Trillions) ---
  const tokenRegexes = [
    // Cue + number + "token(s)"
    new RegExp(
      `\\b(?:use|spend|limit(?:\\s+(?:it|this|yourself|task|usage))?\\s*(?:to|at)?|cap(?:\\s+(?:it|this|yourself|task))?\\s*(?:at|to)?|max(?:imum)?(?:\\s+of)?|budget(?:\\s+of)?|only(?:\\s+have|\\s+use)?|you\\s+(?:only\\s+)?have(?:\\s+max(?:imum)?)?|within|under|at\\s+most|no\\s+more\\s+than|up\\s+to)\\s+(?:about\\s+|around\\s+|roughly\\s+)?(${NUM_EXPR})\\s*tokens?\\b`,
      "i"
    ),
    // Number + "token(s)" + cue ("1mil token cap", "half a million tokens max", "2T token limit")
    new RegExp(`\\b(${NUM_EXPR})\\s*tokens?\\s*(?:max(?:imum)?|limit|cap|budget)\\b`, "i"),
    // "token(s)" + cue + number ("token cap 500K", "token limit of 1 trillion", "tokens max 2.5B")
    new RegExp(`\\btokens?\\s*(?:max(?:imum)?|limit|cap|budget)\\s*(?:of|is|:|=|to|at)?\\s*(${NUM_EXPR})\\b`, "i"),
    // Scaled number + cap/limit/budget without the word "token" ("1mil cap", "500k limit", "1 trillion budget")
    new RegExp(`\\b(${SCALED_NUM_EXPR})\\s*(?:cap|limit|budget)\\b`, "i"),
    new RegExp(`\\b(?:cap|limit|budget)\\s*(?:of|is|:|=|to|at)?\\s*(${SCALED_NUM_EXPR})\\b`, "i"),
  ];

  // Bare m means minutes, M means millions. Explicit token cues take precedence.
  tokenSearch: for (const [index, re] of tokenRegexes.entries()) {
    for (const m of text.matchAll(new RegExp(re.source, "gi"))) {
      if (describesLimit(text, m.index, m[0])) continue;
      // "Keep the prompt under 8k tokens" limits the prompt, not the task.
      if (index === 0 && /^(?:under|within|up to|at most|no more than)\b/i.test(m[0]) &&
          /\b(?:prompts?|context(?: window)?|responses?|repl(?:y|ies)|messages?|documents?|files?|chunks?|payloads?|inputs?|outputs?|history|summar(?:y|ies)|readme|descriptions?)(?: size| length)?$/i
            .test(text.slice(Math.max(0, m.index - 40), m.index).trim())) continue;
      if (index >= 3) {
        // Only digits take a one-letter scale: "limit to a T-shirt" is not a trillion.
        if (!/\d/.test(m[1]) && /\s[kmbt]$/i.test(m[1])) continue;
        if (/(?:\d|\s)m$/.test(m[1])) continue;
        if (/\btime\s*$/i.test(text.slice(Math.max(0, m.index - 16), m.index))) continue;
      }
      const parsed = parseFlexibleNumber(m[1]);
      if (parsed >= 1 && parsed <= 9e15) {
        maxTokens = Math.round(parsed);
        break tokenSearch;
      }
    }
  }

  const timeRegexes = [
    // "you only have 15 minutes", "you have half an hour", "give you ten mins"
    new RegExp(
      `\\b(?:you\\s+(?:only\\s+)?have|only\\s+have|have\\s+only|give\\s+(?:you|yourself|this))\\s+(?:up\\s+to\\s+|max(?:imum)?\\s+)?(${TIME_NUM_EXPR})\\s*(days?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\\b`,
      "i"
    ),
    // "time limit of 15 minutes", "max time half an hour", "timer for 5 minutes", "cap time at 20m"
    new RegExp(
      `\\b(?:time\\s*(?:limit|cap|budget)|timer|timeout|deadline|limit(?:\\s+(?:it|this|yourself|time))?\\s*(?:to|at)?|cap(?:\\s+(?:it|this|time))?\\s*(?:at|to)?|max(?:imum)?(?:\\s+time)?(?:\\s+of)?|at\\s+most|no\\s+more\\s+than)\\s*(?:of|is|for|:|=)?\\s*(${TIME_NUM_EXPR})\\s*(days?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\\b`,
      "i"
    ),
    // "15 minutes max", "half an hour limit", "10m cap", "90s timeout"
    new RegExp(
      `\\b(${TIME_NUM_EXPR})\\s*(days?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\\s*(?:max(?:imum)?|limit|cap|timer|timeout|budget|deadline)\\b`,
      "i"
    ),
    // "in 15 minutes", "in half an hour", "within ten minutes", "for 10 minutes"
    new RegExp(
      `\\b(?:in\\s+(?:under\\s+|less\\s+than\\s+)?|within\\s+|for\\s+)(${TIME_NUM_EXPR})\\s*(days?|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\\b`,
      "i"
    ),
  ];

  timeSearch: for (const [index, re] of timeRegexes.entries()) {
    for (const m of text.matchAll(new RegExp(re.source, "gi"))) {
      if (describesLimit(text, m.index, m[0])) continue;
      // Number words need a whole unit: "go in as drawn" is not "in a s".
      if (/[a-z]$/i.test(m[1]) && (m[2].length === 1 || !/\s/.test(m[0].slice(m[0].lastIndexOf(m[1]) + m[1].length)[0]))) continue;
      // "Think about it for a second" is not a deadline.
      if (/^(?:in|for)\s+an?\s+(?:sec|min)/i.test(m[0])) continue;
      if (index === 3 && describesBehavior(text, m.index, m[0])) continue;
      const before = text.slice(Math.max(0, m.index - 64), m.index);
      const after = text.slice(m.index + m[0].length, m.index + m[0].length + 100);
      // A duration of media or a recording is not a deadline for the assistant.
      if (/^\s+(?:of|into|from)\s+(?:(?:the|this|that|a|an|my|our)\s+)?(?:video|audio|movie|film|clip|recording|podcast|episode|footage|lecture)\b/i.test(after)) continue;
      if (/^m$/i.test(m[2])) {
        // "token cap 10m" means millions, but "use 150k tokens in 10m"
        // introduces a separate duration after the token quantity.
        if ((index === 1 && /\btokens?\s*$/i.test(before)) || /^\s*tokens?\b/i.test(after)) continue;
        if (m[2] === "M" && !/\b(?:time|timer|timeout|deadline)\b/i.test(m[0])) continue;
      }
      const parsed = parseDurationMs(m[1], m[2]);
      if (parsed >= 1 && parsed <= 7 * 86_400_000) {
        maxTimeMs = parsed;
        break timeSearch;
      }
    }
  }

  return {
    maxTokens,
    maxTimeMs,
    ...categories,
    hasCap: Boolean(maxTokens || maxTimeMs || Object.keys(categories).length),
  };
}
