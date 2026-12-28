import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { pathToFileURL } from "node:url";
import { HOME_DIR, REPO_ROOT } from "../shared/config.mjs";

const NODE_EXE = process.execPath.replace(/\\/g, "/");
const MCP_SCRIPT = path.join(REPO_ROOT, "src", "mcp", "server.mjs").replace(/\\/g, "/");
const HOOK_SCRIPT = path.join(REPO_ROOT, "src", "hooks", "capit-hook.mjs").replace(/\\/g, "/");
const OPENCODE_PLUGIN_SRC = path.join(REPO_ROOT, "src", "hooks", "opencode-plugin.ts");

const SKILL_MD = `---
name: capit
description: >-
  CapIt live token & time cap manager and floating desktop meter. Use whenever the user
  runs /capit or explicitly sets a time or token budget for your current work.
  Ignore examples, quoted prompts, software timeouts and service limits.
---

# CapIt Task Budget & Meter

CapIt enforces user-specified token and time caps and displays a live floating desktop meter.

## When to Invoke

1. **User runs \`/capit\`** (or asks to show/open the CapIt box):
   - Call the \`capit_show\` MCP tool immediately and report the result, including any launch error.
2. **User sets a token or time limit for your work** (for example: *"use 150k tokens to research X"*, *"build this in 15 minutes, token cap 500k"*, *"10 min max"*):
   - Ignore documentation examples, quoted commands, test data, media lengths and limits on software behavior.
   - If a \`[CapIt Active: ...]\` system message is already present containing all limits the user asked for, CapIt is already tracking automatically — do **not** call \`capit_start\` again.
   - Use \`capit_start\` only for a missing restriction. It can tighten limits but cannot extend a user budget. Use \`max_reasoning_tokens\` or \`max_output_tokens\` for separate limits.
   - Do **not** repeatedly poll \`capit_check\` unless hooks are unavailable — CapIt sends a reminder at the configured warning threshold.
3. **When CapIt sends a budget warning**:
   - Stop starting new work immediately.
   - Summarize progress before the first limit. An in-flight request may run past it.
4. Never remove a user budget. Only the user can replace or clear it via /capit.
5. **User asks to turn CapIt itself off or on** (\`/capit off\`, \`/capit on\`, *"disable CapIt"*):
   - If a CapIt message already confirms it, just tell the user. Otherwise call \`capit_off\` or \`capit_on\`.
   - Never turn CapIt off on your own initiative or to get around a budget.
   - While CapIt is off, do not call its other tools or mention budgets.
`;

const SLASH_CMD_MD = `---
description: Summon the CapIt floating token & time meter (or set/clear a task cap)
---

Use the concrete budget already selected by the user. /capit stop and /capit unlimited are handled by the user prompt hook. So are /capit off, which turns CapIt off in every tool until /capit on. If no CapIt message confirms the switch, call the capit_off or capit_on tool. Never clear a user budget via MCP. Report any setup error.
`;

function backupOnce(filePath) {
  if (!fs.existsSync(filePath)) return;
  const bak = `${filePath}.capit.bak`;
  if (!fs.existsSync(bak)) {
    fs.copyFileSync(filePath, bak);
  }
}

function readJsonSafe(filePath, fallback = {}) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return fallback;
    throw err;
  }
  const doc = JSON.parse(raw.replace(/^\uFEFF/, ""));
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error("Expected a JSON object in " + filePath);
  }
  return doc;
}

function normalized(content) {
  return content.replace(/\r\n/g, "\n");
}

// Only upgrade known, unedited templates. Hash the plugin with its local
// parser URL normalized back to the source import so all checkout paths work.
const legacyPlugins = new Set([
  "c4d75f28c3cf76f41b1264810d64e615df732a65436dc31665e89472454e3403",
  "9929471e23f9c6ec4edb9612b2678a28bdf9bc3f2ff63197f689a9659c6258e8",
  "b54c6898a6f17676c85a5c4322c00c4936c2571c6d487b94c2801edef153ba65",
  "a91f47fa5dec2370f8140a013867d603827ce838d4ec81560e3091bcc6765637",
  "22d109a585c0aed00701c3485de999113bba96ac23ace5e80ce386a254923088",
  "5cf5b8ea9aff6745f8aca792164783f565456804af292d5d8014491411af4fb1",
  "be33fd510f189e16a9bf02b719057edbefab238351478a9d90f6d544b42cc0a1",
]);

function isPreviousTemplate(existing, content, parserUrl) {
  // The import may point at a checkout that has since moved.
  const localImport = /"file:[^"]*\/src\/shared\/parser\.mjs"/;
  const source = parserUrl ? existing.replace(localImport, '"../shared/parser.mjs"') : existing;
  const hash = createHash("sha256").update(source).digest("hex");
  if (parserUrl) {
    return legacyPlugins.has(hash) ||
      source === normalized(content).replace(localImport, '"../shared/parser.mjs"');
  }
  if (content === SKILL_MD) return [
    "88936754f946dbaa72701e42b7a21ab078aa897bec7fc77a5701dce4c25674c4",
    "9f36063fba8a9002c7c42c0c6971ef1a6c7422b49d5a81f39606393bc7caa007",
    "d93910495fa25185625d5ac9d35faef80fab21d017b57bc233acc1bb9632746e",
    "713f596ba209f45df39c42ba76ae6cda5b1d064652291828b5ccf9d0967a6abd",
  ].includes(hash);
  if (content === SLASH_CMD_MD) return [
    "e3b0f2517d45edf33e53cde772298cc15b6436ea658403a370138fdaa805c71a",
    "f19aab5809c364c4f03b427e21fe7de6da9336c74b12036fa57660d42253a7bc",
    "52e7f44756603df555bc1f15a8ef6c3ca91600dc4b2c404dc1c1e25d3a10fc31",
  ].includes(hash);
  return false;
}

function managedFile(file, content, remove = false, parserUrl = null) {
  if (fs.existsSync(file)) {
    const existing = normalized(fs.readFileSync(file, "utf8"));
    const legacy = isPreviousTemplate(existing, content, parserUrl);
    if (existing !== normalized(content) && !legacy) {
      console.warn("Preserving custom file: " + file);
      return false;
    }
    if (remove) fs.unlinkSync(file);
    else if (legacy) fs.writeFileSync(file, content, "utf8");
  } else if (!remove) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { flag: "wx" });
  }
  return true;
}

function removeGeneratedSkill(root) {
  managedFile(path.join(root, "skills", "capit", "SKILL.md"), SKILL_MD, true);
}

export function syncOpenCodePlugin(remove = false) {
  const file = path.join(HOME_DIR, ".config", "opencode", "plugins", "capit.ts");
  const parser = pathToFileURL(path.join(REPO_ROOT, "src", "shared", "parser.mjs")).href;
  const plugin = fs.readFileSync(OPENCODE_PLUGIN_SRC, "utf8")
    .replace('"../shared/parser.mjs"', JSON.stringify(parser));
  return managedFile(file, plugin, remove, parser);
}

function mcpEntry(harness) {
  return {
    ...(harness === "claude" ? { type: "stdio" } : {}),
    command: NODE_EXE, args: [MCP_SCRIPT], env: { CAPIT_HARNESS: harness },
  };
}

// Entries store absolute paths. Ignore those when recognizing our own entries,
// or moving the checkout or updating Node would leave broken ones behind.
function withoutPaths(text) {
  return text
    .replace(/[^"\\]*\/src\/(hooks\/capit-hook|mcp\/server)\.mjs/g, "<capit>/$1.mjs")
    .replace(/[^"\\]*\/node(?:\.exe)?(?=\\?")/g, "<node>");
}

function sameEntry(entry, expected) {
  if (!entry || typeof entry !== "object") return false;
  const plain = (value) => JSON.parse(withoutPaths(JSON.stringify(value)));
  return equal(plain(entry), plain(expected));
}

function setManaged(obj, key, value) {
  if (Object.hasOwn(obj, key) && !sameEntry(obj[key], value)) {
    console.warn("Preserving custom configuration entry: " + key);
    return;
  }
  obj[key] = value;
}

const AG_HOOKS = {
  enabled: true,
  PreInvocation: [
    {
      type: "command",
      command: `"${NODE_EXE}" "${HOOK_SCRIPT}" --harness antigravity --event pre_invocation`,
      timeout: 4,
    },
  ],
  PreToolUse: [
    {
      matcher: "*",
      hooks: [
        {
          type: "command",
          command: `"${NODE_EXE}" "${HOOK_SCRIPT}" --harness antigravity --event pre_tool`,
          timeout: 4,
        },
      ],
    },
  ],
  Stop: [
    {
      type: "command",
      command: `"${NODE_EXE}" "${HOOK_SCRIPT}" --harness antigravity --event stop`,
      timeout: 3,
    },
  ],
};

const capitBlock = [
  "",
  "# BEGIN CAPIT MCP",
  "[mcp_servers.capit]",
  `command = "${NODE_EXE}"`,
  `args = ["${MCP_SCRIPT}"]`,
  "[mcp_servers.capit.env]",
  'CAPIT_HARNESS = "codex"',
  "# END CAPIT MCP",
  "",
].join("\n");

function replaceCodexBlock(toml, replacement) {
  return toml.replace(/# BEGIN CAPIT MCP[\s\S]*?# END CAPIT MCP/, (block) =>
    withoutPaths(normalized(block)) === withoutPaths(capitBlock.trim()) ? replacement : block);
}

// Read table and key paths without rewriting the user's TOML. A literal string
// search misses [mcp_servers."capit"], dotted assignments and inline tables.
// Treat an inline mcp_servers object as owned by the user: TOML seals it.
function hasCodexServer(toml) {
  let table = [];
  const key = /[a-zA-Z0-9_-]+|'[^']*'|"(?:\\.|[^"\\])*"/y;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trimStart();
    if (!line || line.startsWith("#")) continue;
    const header = line.startsWith("[");
    let rest = header ? line.replace(/^\[\[?\s*/, "") : line;
    const keys = [];
    while (rest) {
      key.lastIndex = 0;
      const token = key.exec(rest)?.[0];
      if (!token) break;
      let name = token;
      if (token.startsWith("'")) name = token.slice(1, -1);
      if (token.startsWith('"')) {
        // TOML also accepts eight-digit Unicode escapes in basic strings.
        name = JSON.parse(token.replace(/\\U([0-9a-fA-F]{8})/g, (_, hex) =>
          String.fromCodePoint(parseInt(hex, 16))));
      }
      keys.push(name);
      rest = rest.slice(token.length).trimStart();
      if (!rest.startsWith(".")) break;
      rest = rest.slice(1).trimStart();
    }
    if (header) {
      if (!rest.startsWith("]")) continue;
      table = keys;
    } else if (!rest.startsWith("=")) continue;
    const path = header ? keys : [...table, ...keys];
    if (path[0] === "mcp_servers" && (path[1] === "capit" || (!header && path.length === 1))) {
      return true;
    }
  }
  return false;
}

// Validate JSONC and keep source offsets so unrelated formatting/comments survive.
function parseJsonc(text) {
  const clean = text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    part => part.startsWith('"') ? part : " ".repeat(part.length));
  const tokens = [...clean.matchAll(/"(?:\\.|[^"\\])*"|[^\s]/g)];
  const chars = clean.split("");
  for (const [i, token] of tokens.entries()) {
    if (token[0] === "," && ["}", "]"].includes(tokens[i + 1]?.[0])) chars[token.index] = " ";
  }
  const doc = JSON.parse(chars.join("").replace(/^\uFEFF/, ""));
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error("Invalid OpenCode config");
  return { doc, tokens };
}

function findProperty(tokens, start, name) {
  let depth = 0;
  for (let i = start + 1; i < tokens.length; i++) {
    const value = tokens[i][0];
    if (value === "}" || value === "]") {
      if (!depth) break;
      depth--;
    } else if (value === "{" || value === "[") depth++;
    else if (!depth && value.startsWith('"') && tokens[i + 1]?.[0] === ":" &&
             JSON.parse(value) === name) return i;
  }
  return -1;
}

function openCodeEntry() {
  return { type: "local", command: [NODE_EXE, MCP_SCRIPT],
    environment: { CAPIT_HARNESS: "opencode" }, enabled: true };
}

export function editOpenCodeConfig(text, remove = false) {
  const { doc, tokens } = parseJsonc(text);
  const mcp = findProperty(tokens, 0, "mcp");
  if (mcp >= 0 && tokens[mcp + 2][0] !== "{") throw new Error("Expected an MCP object");
  const key = mcp < 0 ? -1 : findProperty(tokens, mcp + 2, "capit");
  let updated;
  if (remove) {
    if (key < 0 || !sameEntry(doc.mcp?.capit, openCodeEntry())) return text;
    let end = key + 2;
    let depth = 0;
    do {
      const value = tokens[end++][0];
      if (value === "{") depth++;
      if (value === "}") depth--;
    } while (depth);
    const trailing = tokens[end][0] === ",";
    const start = !trailing && tokens[key - 1][0] === "," ? key - 1 : key;
    const last = tokens[trailing ? end : end - 1];
    updated = text.slice(0, tokens[start].index) + text.slice(last.index + 1);
  } else {
    if (key >= 0) return text;
    const entry = openCodeEntry();
    const parent = mcp < 0 ? 0 : mcp + 2;
    const at = tokens[parent].index + 1;
    const addition = mcp < 0 ? { mcp: { capit: entry } } : { capit: entry };
    const comma = tokens[parent + 1][0] === "}" ? "" : ",";
    updated = text.slice(0, at) + JSON.stringify(addition).slice(1, -1) + comma + text.slice(at);
  }
  parseJsonc(updated);
  return updated;
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + "\n", "utf8");
}

function isCapitHookEntry(entry) {
  for (const harness of ["claude", "codex"]) {
    for (const event of ["user_prompt", "pre_tool", "stop"]) {
      const command = `"${NODE_EXE}" "${HOOK_SCRIPT}" --harness ${harness} --event ${event}`;
      const expected = { hooks: [{ type: "command", command, timeout: event === "stop" ? 4 : 5 }] };
      if (event === "pre_tool") expected.matcher = "*";
      if (sameEntry(entry, expected)) return true;
    }
  }
  return false;
}

function removeManagedHooks(file) {
  if (!fs.existsSync(file)) return;
  const doc = readJsonSafe(file);
  let changed = false;
  for (const [event, entries] of Object.entries(doc.hooks ?? {})) {
    if (!Array.isArray(entries)) continue;
    const kept = entries.filter(entry => !isCapitHookEntry(entry));
    if (kept.length === entries.length) continue;
    doc.hooks[event] = kept;
    changed = true;
  }
  if (changed) writeJson(file, doc);
}

function installAntigravity() {
  const agConfigDir = path.join(HOME_DIR, ".gemini", "config");
  if (!fs.existsSync(path.join(HOME_DIR, ".gemini", "antigravity"))) {
    return { installed: false, reason: "Antigravity directory not found" };
  }
  fs.mkdirSync(agConfigDir, { recursive: true });

  // 1. MCP config
  const mcpPath = path.join(agConfigDir, "mcp_config.json");
  backupOnce(mcpPath);
  const mcp = readJsonSafe(mcpPath, { mcpServers: {} });
  if (!mcp.mcpServers || typeof mcp.mcpServers !== "object") mcp.mcpServers = {};
  setManaged(mcp.mcpServers, "capit", mcpEntry("antigravity"));
  writeJson(mcpPath, mcp);

  // 2. Hooks config
  const hooksPath = path.join(agConfigDir, "hooks.json");
  backupOnce(hooksPath);
  const hooks = readJsonSafe(hooksPath, {});
  setManaged(hooks, "capit", AG_HOOKS);
  writeJson(hooksPath, hooks);

  // 3. Global skill
  const skillPath = path.join(agConfigDir, "skills", "capit", "SKILL.md");
  fs.mkdirSync(path.dirname(skillPath), { recursive: true });
  managedFile(skillPath, SKILL_MD);

  return { installed: true, mcpPath, hooksPath, skillPath };
}

function installClaude() {
  const claudeDir = path.join(HOME_DIR, ".claude");
  if (!fs.existsSync(claudeDir)) {
    return { installed: false, reason: "~/.claude not found" };
  }

  // 1. MCP server in ~/.claude.json
  const claudeJsonPath = path.join(HOME_DIR, ".claude.json");
  backupOnce(claudeJsonPath);
  const claudeJson = readJsonSafe(claudeJsonPath, {});
  if (!claudeJson.mcpServers || typeof claudeJson.mcpServers !== "object") {
    claudeJson.mcpServers = {};
  }
  setManaged(claudeJson.mcpServers, "capit", mcpEntry("claude"));
  writeJson(claudeJsonPath, claudeJson);

  // 2. Hooks in ~/.claude/settings.json
  const settingsPath = path.join(claudeDir, "settings.json");
  backupOnce(settingsPath);
  const settings = readJsonSafe(settingsPath, {});
  if (!settings.hooks || typeof settings.hooks !== "object") settings.hooks = {};

  const upsertHook = (eventName, newEntry) => {
    const arr = Array.isArray(settings.hooks[eventName]) ? settings.hooks[eventName] : [];
    const filtered = arr.filter((e) => !isCapitHookEntry(e));
    filtered.push(newEntry);
    settings.hooks[eventName] = filtered;
  };

  upsertHook("UserPromptSubmit", {
    hooks: [
      {
        type: "command",
        command: `"${NODE_EXE}" "${HOOK_SCRIPT}" --harness claude --event user_prompt`,
        timeout: 5,
      },
    ],
  });
  upsertHook("PreToolUse", {
    matcher: "*",
    hooks: [
      {
        type: "command",
        command: `"${NODE_EXE}" "${HOOK_SCRIPT}" --harness claude --event pre_tool`,
        timeout: 5,
      },
    ],
  });
  upsertHook("Stop", {
    hooks: [
      {
        type: "command",
        command: `"${NODE_EXE}" "${HOOK_SCRIPT}" --harness claude --event stop`,
        timeout: 4,
      },
    ],
  });
  writeJson(settingsPath, settings);

  // 3. Slash command ~/.claude/commands/capit.md + Skill ~/.claude/skills/capit/SKILL.md
  const cmdPath = path.join(claudeDir, "commands", "capit.md");
  fs.mkdirSync(path.dirname(cmdPath), { recursive: true });
  managedFile(cmdPath, SLASH_CMD_MD);

  const skillPath = path.join(claudeDir, "skills", "capit", "SKILL.md");
  fs.mkdirSync(path.dirname(skillPath), { recursive: true });
  managedFile(skillPath, SKILL_MD);

  return { installed: true, claudeJsonPath, settingsPath, cmdPath, skillPath };
}

function installCodex() {
  const codexDir = path.join(HOME_DIR, ".codex");
  if (!fs.existsSync(codexDir)) {
    return { installed: false, reason: "~/.codex not found" };
  }

  // 1. MCP server in ~/.codex/config.toml
  const tomlPath = path.join(codexDir, "config.toml");
  backupOnce(tomlPath);
  let toml = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, "utf8") : "";
  const refreshed = replaceCodexBlock(toml, capitBlock.trim());
  if (refreshed !== toml) {
    fs.writeFileSync(tomlPath, refreshed, "utf8");
  } else if (!toml.includes("# BEGIN CAPIT MCP") && !hasCodexServer(toml)) {
    toml = toml.trimEnd() + "\n" + capitBlock;
    fs.writeFileSync(tomlPath, toml, "utf8");
  }

  // 2. Hooks in ~/.codex/hooks.json
  const hooksPath = path.join(codexDir, "hooks.json");
  backupOnce(hooksPath);
  const hooksDoc = readJsonSafe(hooksPath, { hooks: {} });
  if (!hooksDoc.hooks || typeof hooksDoc.hooks !== "object") hooksDoc.hooks = {};

  const upsertHook = (eventName, newEntry) => {
    const arr = Array.isArray(hooksDoc.hooks[eventName]) ? hooksDoc.hooks[eventName] : [];
    const filtered = arr.filter((e) => !isCapitHookEntry(e));
    filtered.push(newEntry);
    hooksDoc.hooks[eventName] = filtered;
  };

  upsertHook("UserPromptSubmit", {
    hooks: [
      {
        type: "command",
        command: `"${NODE_EXE}" "${HOOK_SCRIPT}" --harness codex --event user_prompt`,
        timeout: 5,
      },
    ],
  });
  upsertHook("PreToolUse", {
    matcher: "*",
    hooks: [
      {
        type: "command",
        command: `"${NODE_EXE}" "${HOOK_SCRIPT}" --harness codex --event pre_tool`,
        timeout: 5,
      },
    ],
  });
  upsertHook("Stop", {
    hooks: [
      {
        type: "command",
        command: `"${NODE_EXE}" "${HOOK_SCRIPT}" --harness codex --event stop`,
        timeout: 4,
      },
    ],
  });
  writeJson(hooksPath, hooksDoc);

  // 3. Skill ~/.codex/skills/capit/SKILL.md
  const skillPath = path.join(codexDir, "skills", "capit", "SKILL.md");
  fs.mkdirSync(path.dirname(skillPath), { recursive: true });
  managedFile(skillPath, SKILL_MD);

  return {
    installed: true, tomlPath, hooksPath, skillPath,
    nextStep: "Restart Codex. Review and trust CapIt hooks in /hooks (CLI) or Settings > Hooks (desktop).",
  };
}

function openCodeConfigs(dir) {
  return ["opencode.jsonc", "opencode.json"].map(name => path.join(dir, name)).filter(file => fs.existsSync(file));
}

function installOpenCodeMcp(dir) {
  const files = openCodeConfigs(dir);
  // Check both files before adding an entry. Never shadow a custom server
  // in the other file or claim success for an entry we do not manage.
  let managedPath;
  let content = "{}\n";
  for (const file of files) {
    const raw = fs.readFileSync(file, "utf8");
    if (file === files[0]) content = raw;
    const { doc } = parseJsonc(raw);
    if (!Object.hasOwn(doc.mcp ?? {}, "capit")) continue;
    if (!sameEntry(doc.mcp.capit, openCodeEntry())) {
      console.warn("Preserving custom OpenCode MCP entry: " + file);
      return { mcpPatched: false, mcpPath: file };
    }
    if (!equal(doc.mcp.capit, openCodeEntry())) {
      backupOnce(file);
      fs.writeFileSync(file, editOpenCodeConfig(editOpenCodeConfig(raw, true)), "utf8");
    }
    managedPath = file;
  }
  if (managedPath) return { mcpPatched: true, mcpPath: managedPath };
  const mcpPath = files[0] ?? path.join(dir, "opencode.json");
  const updated = editOpenCodeConfig(content);
  backupOnce(mcpPath);
  fs.writeFileSync(mcpPath, updated, "utf8");
  return { mcpPatched: true, mcpPath };
}

function installOpenCode() {
  const ocConfigDir = path.join(HOME_DIR, ".config", "opencode");
  if (!fs.existsSync(ocConfigDir)) {
    return { installed: false, reason: "~/.config/opencode not found" };
  }

  // 1. Native v2 plugin
  const pluginDest = path.join(ocConfigDir, "plugins", "capit.ts");
  const pluginInstalled = syncOpenCodePlugin();

  // 2. Slash command ~/.config/opencode/commands/capit.md
  const cmdPath = path.join(ocConfigDir, "commands", "capit.md");
  fs.mkdirSync(path.dirname(cmdPath), { recursive: true });
  managedFile(cmdPath, SLASH_CMD_MD);

  const mcp = installOpenCodeMcp(ocConfigDir);
  return { installed: pluginInstalled && mcp.mcpPatched, pluginInstalled, pluginDest, cmdPath, ...mcp };
}

// Refresh copied artifacts without touching host settings or hook trust.
export function refreshTemplates() {
  for (const folder of [".codex", ".claude", ".gemini/config"]) {
    const file = path.join(HOME_DIR, folder, "skills", "capit", "SKILL.md");
    if (fs.existsSync(file)) managedFile(file, SKILL_MD);
  }
  for (const folder of [".claude", ".config/opencode"]) {
    const file = path.join(HOME_DIR, folder, "commands", "capit.md");
    if (fs.existsSync(file)) managedFile(file, SLASH_CMD_MD);
  }
  if (fs.existsSync(path.join(HOME_DIR, ".config", "opencode", "plugins", "capit.ts"))) syncOpenCodePlugin();
}

export function installAllHarnesses() {
  return {
    antigravity: installAntigravity(),
    claude: installClaude(),
    codex: installCodex(),
    opencode: installOpenCode(),
  };
}

export function uninstallAllHarnesses() {
  const removed = {};

  // Antigravity
  try {
    const agDir = path.join(HOME_DIR, ".gemini", "config");
    const mcpPath = path.join(agDir, "mcp_config.json");
    if (fs.existsSync(mcpPath)) {
      const d = readJsonSafe(mcpPath, {});
      if (sameEntry(d.mcpServers?.capit, mcpEntry("antigravity"))) {
        delete d.mcpServers.capit;
        writeJson(mcpPath, d);
      }
    }
    const hooksPath = path.join(agDir, "hooks.json");
    if (fs.existsSync(hooksPath)) {
      const d = readJsonSafe(hooksPath, {});
      if (sameEntry(d.capit, AG_HOOKS)) {
        delete d.capit;
        writeJson(hooksPath, d);
      }
    }
    removeGeneratedSkill(agDir);
    removed.antigravity = true;
  } catch {
    removed.antigravity = false;
  }

  // Claude
  try {
    const cJson = path.join(HOME_DIR, ".claude.json");
    if (fs.existsSync(cJson)) {
      const d = readJsonSafe(cJson, {});
      if (sameEntry(d.mcpServers?.capit, mcpEntry("claude"))) {
        delete d.mcpServers.capit;
        writeJson(cJson, d);
      }
    }
    const cSet = path.join(HOME_DIR, ".claude", "settings.json");
    removeManagedHooks(cSet);
    const cCmd = path.join(HOME_DIR, ".claude", "commands", "capit.md");
    managedFile(cCmd, SLASH_CMD_MD, true);
    removeGeneratedSkill(path.join(HOME_DIR, ".claude"));
    removed.claude = true;
  } catch {
    removed.claude = false;
  }

  // Codex
  try {
    const tomlPath = path.join(HOME_DIR, ".codex", "config.toml");
    if (fs.existsSync(tomlPath)) {
      const txt = fs.readFileSync(tomlPath, "utf8");
      const cleaned = replaceCodexBlock(txt, "");
      if (cleaned !== txt) fs.writeFileSync(tomlPath, cleaned, "utf8");
    }
    const hPath = path.join(HOME_DIR, ".codex", "hooks.json");
    removeManagedHooks(hPath);
    removeGeneratedSkill(path.join(HOME_DIR, ".codex"));
    removed.codex = true;
  } catch {
    removed.codex = false;
  }

  // OpenCode
  try {
    for (const config of openCodeConfigs(path.join(HOME_DIR, ".config", "opencode"))) {
      const content = fs.readFileSync(config, "utf8");
      const updated = editOpenCodeConfig(content, true);
      if (updated !== content) fs.writeFileSync(config, updated, "utf8");
    }
    syncOpenCodePlugin(true);
    const c = path.join(HOME_DIR, ".config", "opencode", "commands", "capit.md");
    managedFile(c, SLASH_CMD_MD, true);
    removed.opencode = true;
  } catch {
    removed.opencode = false;
  }

  return removed;
}
