# CapIt

**Set time and token budgets for AI coding agents directly in your prompt.**

CapIt tracks each conversation separately in **Antigravity, Claude Code, Codex, and OpenCode**. A floating Windows meter shows how much time and how many tokens each task has used.

[Quick start](#quick-start) · [Prompt examples](#prompt-examples) · [How limits work](#how-limits-work) · [Privacy](#privacy) · [Commands](#terminal-commands) · [Configuration](#configuration)

> Build the search page in 15 minutes, token cap 150k.

With this prompt, CapIt asks the agent to wrap up when **45 seconds** or **7,500 tokens** remain, whichever comes first. The first limit reached triggers [the tool’s enforcement action](#how-limits-work).

## Quick start

You need 64-bit **Windows 10 or 11** and at least one supported coding tool. Everything else is included.

1. [**Download CapIt**](https://github.com/Ydevdeveloper/CapIt/releases/latest/download/CapIt-windows-x64.zip).
2. Right-click the file, choose **Extract All** and open the **CapIt** folder.
3. Double-click **Install CapIt**. It connects the coding tools it finds and opens the meter.
4. **Restart your coding tools.** In Codex, also [trust the CapIt hooks](#trust-the-hooks-in-codex).

Then try: *“Fix this bug. You have 5 minutes and 50k tokens.”*

Windows may warn that the publisher is unknown because CapIt is not code signed. You can compare the file with the `.sha256` checksum on the release page, read the source or [build it yourself](#install-from-source).

To update, download the new version and run **Install CapIt** again. To remove CapIt, open **Settings → Apps → Installed apps** in Windows. Open the meter from the Start menu at any time.

### Trust the hooks in Codex

Codex ignores new hooks until you approve them.

1. Open `/hooks` in the Codex CLI or **Settings → Hooks** in the desktop app.
2. Check that the commands for `UserPromptSubmit`, `PreToolUse`, and `Stop` point to `src/hooks/capit-hook.mjs` in your CapIt folder, normally `%LOCALAPPDATA%\Programs\CapIt`. Trust those entries if they match.
3. Start a new conversation. [Codex skips hooks awaiting review](https://developers.openai.com/codex/hooks/), so repeat this check if Codex flags a change after an update.

### Install from source

Use **Windows**, **Git**, and **Node.js 24**. Building the optional desktop meter also requires the **.NET 10 SDK**. CapIt uses Node’s built-in SQLite support and has no external npm dependencies.

In PowerShell, choose a permanent location for the checkout. The installer saves absolute paths in your coding tools’ configuration.

```powershell
git clone https://github.com/Ydevdeveloper/CapIt.git
cd CapIt
npm run build-widget
npm run install-harnesses
npm start
```

Restart your coding tools and [trust the hooks in Codex](#trust-the-hooks-in-codex).

Run `npm run status` from the checkout to check usage in the terminal.

<details>
<summary>Run without the desktop meter</summary>

Skip `npm run build-widget` and run `npm run daemon` in a dedicated terminal in place of `npm start`. You can omit the .NET SDK. If the meter is missing, a request to show it reports an error and any active budgets keep running.

</details>

<details>
<summary>What the installer changes</summary>

The installer detects local tools and configures their hooks, commands, and MCP integrations. It saves a one-time `.capit.bak` beside existing configuration files it patches. If it reports invalid JSON, fix the indicated file and rerun the installer.

</details>

## Prompt examples

| Prompt | Budget |
| --- | --- |
| “Use 150k tokens to review this PR.” | 150,000 tokens |
| “Use 150k tokens in 10m.” | 150,000 tokens or 10 minutes, whichever comes first |
| `/capit 100k tokens` | 100,000 tokens |
| “You have half an hour to finish.” | 30 minutes |
| “Finish in 1h 30m.” | 90 minutes |
| “10m cap” | 10 minutes |
| “10M cap” | 10 million tokens |
| “Token cap 10m” | 10 million tokens because the unit is explicit |
| `/capit 15m 50k tokens` | Stop at the first of the two limits, in either order |
| `/capit reasoning 5000 output 2000` | Separate reported reasoning and output budgets |
| `/capit thinking 30s` | 30 seconds of elapsed task time, including tool calls |
| `/capit total 50000` | 50,000 tokens under your configured counting mode |
| `/capit 5s` or `/capit 100 tokens` | Short tasks and small budgets |

Time limits can be as short as one second and as long as seven days. Token limits start at one token. “Limit your thinking to 5 minutes” and “Do not spend more than 5000 tokens” also work. Use explicit commands when you need a particular category.

CapIt looks for a budget for the current task. It skips quoted examples, code spans and common descriptions of software limits or media lengths. In “Implement a 10 second timeout for the API call in 5 minutes,” the task gets **5 minutes**. Descriptions of product behavior, such as “Make the homepage load in 2 seconds” or “Cache the results for 10 minutes,” do not start a budget. Use an explicit command such as `/capit 15m` if a prompt could be read either way.

## How limits work

CapIt tracks usage silently until any budget reaches **95%** by default. It then asks the agent to summarize its work once. If usage jumps straight to **100%**, the agent may get no advance warning.

**You control prompt and manual budgets.** The assistant can add a restriction or tighten an existing one through MCP. It cannot raise a limit, restart the clock, or clear a user-owned budget through those tools. Use an explicit `/capit` command to replace your budget or `/capit stop` to clear it.

**A budget lasts for one turn.** When the agent’s turn ends, CapIt clears the budget, including a manual one set with `capit cap`. Set it again for the next task. Antigravity keeps it while a background task is still running, and a `run` budget lasts until its process exits. An interrupted Claude Code or Codex turn may not report that it ended, so the budget can remain. If it had run out, your next prompt clears it, unless it was a manual budget.

**Turn CapIt off.** `/capit off` clears every budget, stops the daemon and closes the meter in all coding tools. It stays off after a restart or an update until you use `/capit on` or open CapIt from the Start menu. You can also ask the assistant to turn CapIt off. It is told to do this only at your request, and CapIt refuses the off tool once a budget has run out. `/capit off` always works.

This is a cooperative control. A program with local shell access can still act as your OS user.

| Coding tool | What happens at the limit |
| --- | --- |
| Antigravity | Blocks further tool calls and ends the turn at the next invocation. |
| Claude Code | Blocks subsequent tool calls. |
| Codex | Blocks subsequent tool calls. |
| OpenCode | Requests an interrupt after a short grace period and retries if the request fails. |

> [!IMPORTANT]
> A request already in progress can exceed the budget. CapIt depends on local usage records and the timing of each tool’s hooks. Use your provider’s billing controls for a strict spending ceiling.

### Stop a process even while it is thinking

Use `run` for a dedicated command-line task. CapIt starts the executable directly and monitors it independently of tool calls. This example starts a harmless process that would otherwise run for a minute.

```powershell
node bin/capit.mjs run --harness codex --budget "5s" -- node -e "setTimeout(()=>{},60000)"
```

Replace everything after `--` with the executable and its arguments. Use an executable path on Windows, not a shell alias or batch script. At the deadline CapIt forcibly terminates the launched process tree and returns exit code 124. This can interrupt writes. Use it for isolated tasks, never for a shared editor or long-running service. A lost daemon check also stops the process. A normal exit preserves the child exit code.

For token budgets, pass `--session <id>` before `--` or let the first inherited hook associate the new session. If the hook never reports a session or required categories are unavailable after ten seconds, the launcher stops the task. A time-only budget requires no session ID. The launcher does not attach to unrelated desktop sessions or guarantee that upstream billing stops.

### Native client integrations

If your application owns the live request, import [the interruption adapters](src/shared/interrupt.mjs). Bind them on turn start and dispose them on completion. The adapters poll the local daemon for that session. A normal desktop hook installation cannot acquire another application's live RPC connection.

```js
import { watchCodexTurn, watchClaudeQuery } from "./src/shared/interrupt.mjs";

// Codex App Server client. The callback returns a promise for the RPC result.
const disposeTurn = watchCodexTurn({
  threadId, turnId, request: (method, params) => client.request(method, params),
  onWarning: console.warn,
});
// Call disposeTurn() when this turn completes.

// Claude Agent SDK with streaming input. Use the live Query and session ID.
const disposeQuery = watchClaudeQuery({ sessionId, query, onWarning: console.warn });
// Call disposeQuery() when the query ends.
```

See [Codex turn interruption](https://developers.openai.com/codex/app-server/) and [Claude's streaming Query interface](https://code.claude.com/docs/en/agent-sdk/typescript). Both adapters accept an AbortSignal as `signal` for cleanup. OpenCode uses its plugin directly.


## Privacy

CapIt runs locally without a CapIt account, API key or telemetry service. It reads the supported tools’ session logs and databases to calculate usage. Hooks inspect prompt text on your computer to detect budgets. Your coding tool and model provider still handle conversations, tool calls and budget notices under their own settings.

| Location | What it can contain |
| --- | --- |
| `~/.capit/state.json` | Active budgets, session IDs, timing, optional labels and a hash of the prompt for duplicate detection |
| `~/.capit/scan-cache.json` | Local file paths, session identifiers and cached usage data |
| `~/.capit/` | Settings, the running process ID and optional OpenCode diagnostics. Set `CAPIT_DEBUG=1` to log timestamps and event names. |
| Coding tool settings | Absolute installation paths and one-time `.capit.bak` copies of edited configuration files. These backups may contain credentials from the original settings. |

The daemon listens only on the loopback interface. Its local API has no login. Other programs on the same computer can read usage, session titles and IDs or change budgets. Avoid forwarding the port or sharing the daemon across users.

**Before sharing a bug report**, remove account names, email addresses, file paths, session details and credentials. Keep tool settings, backups and the contents of `~/.capit/` private.

To remove local data, uninstall CapIt from Windows Settings. For a source checkout, run `npm run uninstall-harnesses`, close the meter and [stop the daemon](#update-and-restart). Then delete `~/.capit/` if you no longer need your settings or budgets. Review any `.capit.bak` files separately before deleting them. Your coding tools keep their own histories.

## Desktop meter

| Command | Action |
| --- | --- |
| `/capit` | Show the meter |
| `/capit hide` | Hide the meter and keep tracking |
| `/capit stop` | Clear the current conversation’s budget |
| `/capit off` | Turn CapIt off in every tool until you turn it back on |
| `/capit on` | Turn CapIt back on |

Choose **Current** for the live session or **Total** for all recorded sessions. Click the tool’s name to switch to another coding tool. The meter shows one session per tool, even when several budgets are active. A bar is blue in normal use, amber from 80% of its limit and red once the limit is reached. The number turns amber at the warning threshold, when the agent is asked to wrap up. Closing the meter keeps tracking active.

The bottom line says what happens at the limit: **Stops work at the limit** when a launcher or interruption client is polling, **Ends the turn at the limit** for Antigravity, **Blocks tools at the limit** for standard Codex and Claude hooks, and **Tracking only, will not stop work** for OpenCode without an active interrupt watcher. The name changes to **Offline** if the daemon disconnects. The notch on each bar marks the warning threshold. Hook-based enforcement requires installed, trusted hooks. The status describes the control path, not a guarantee of immediate cancellation.

Reasoning and output counts use the host's reported breakdown. **n/a** means a category has not been reported for the session. It cannot trigger a stop yet. Some hosts combine reasoning and output or publish usage only after the request ends. Pair a category budget with a time limit for coverage.

## Terminal commands

Run these from the checkout directory. With the download, open a terminal in `%LOCALAPPDATA%\Programs\CapIt` and use `.\capit.cmd` in place of `node bin/capit.mjs`, for example `.\capit.cmd status`.

| Command | Effect |
| --- | --- |
| `npm run status` | Print current and total usage for detected tools |
| `node bin/capit.mjs cap "use 150k tokens" --harness codex` | Start a manual budget for Codex |
| `node bin/capit.mjs presets` | Show built-in presets and local overrides |
| `node bin/capit.mjs cap --preset quick --harness codex` | Apply a preset to Codex |
| `node bin/capit.mjs hide` | Hide the meter and keep tracking |
| `node bin/capit.mjs stop --harness codex` | Clear all Codex budgets |
| `node bin/capit.mjs stop` | Clear all budgets across all tools |
| `node bin/capit.mjs off` | Turn CapIt off in every tool until you turn it back on |
| `node bin/capit.mjs on` | Turn CapIt back on and show the meter |
| `npm test` | Run the regression suite, including isolated daemon and simulated interrupt tests |
| `npm run test-widget` | Test the Release meter on Windows after building it. Close any running CapIt meter first. |
| `npm run package` | Build the Windows download in `dist/`. Needs Node.js 24 and the .NET 10 SDK. |
| `npm run test-package` | Install, update and uninstall that download in a temporary profile |
| `npm run uninstall-harnesses` | Remove CapIt integrations from detected tools |

The harness names are `antigravity`, `claude`, `codex`, and `opencode`. Manual budgets default to Antigravity. With no active session, the budget waits for the first session of that tool to check in. The clock starts immediately. Add `--session <id>` to target a specific session.

## Configuration

### Presets

| Command | Time | Tokens |
| --- | ---: | ---: |
| `/capit quick` | 30 seconds | 5,000 |
| `/capit small` | 2 minutes | 25,000 |
| `/capit normal` | 10 minutes | 100,000 |
| `/capit deep` | 30 minutes | 500,000 |
| `/capit unlimited` | Clears this budget | No limit |

No preset is applied automatically by default. Set `defaultPreset` to a preset name to budget otherwise unbudgeted prompts. Explicit limits take precedence. The default applies again on the next ordinary prompt. A custom preset replaces the full preset of the same name. Use positive integers for `maxTimeMs`, `maxTokens`, `maxReasoningTokens` and `maxOutputTokens`.

To customize the defaults, edit `~/.capit/config.json` and restart the daemon.

```json
{
  "tokenMode": "effective",
  "cacheReadWeight": 0.1,
  "warnFraction": 0.95,
  "strictMode": false,
  "autoStart": true,
  "defaultPreset": "unlimited",
  "presets": {
    "review": { "maxTimeMs": 90000, "maxReasoningTokens": 3000, "maxOutputTokens": 1500 }
  }
}
```

Set `warnFraction` to the fraction of the budget used when CapIt should warn you. For example, `0.8` turns the relevant meter bar amber at 80% usage. The warning reports how much remains when CapIt checks the budget. Set it to `1` to skip the advance warning.

### Token accounting

CapIt counts uncached input, cache writes, output, and reasoning at full weight. The `tokenMode` setting determines how much cached input counts.

| Mode | Tokens counted for 10,000 cached input tokens |
| --- | ---: |
| `effective` (default) | 1,000 at the default `cacheReadWeight` of 0.1 |
| `raw` | 10,000 |
| `uncached` | 0 |

Tokens used by Claude Code subagents count toward the conversation that started them.

### Work with multiple sessions

The daemon keeps separate baselines, timers, and warning flags for each tool and session. MCP clients can call `capit_start`, `capit_check`, `capit_stop`, `capit_show`, `capit_off`, and `capit_on`. When several sessions are active, pass `session_id` to the first three tools. A client dedicated to one conversation can set `CAPIT_SESSION_ID`. CapIt asks for the ID if several sessions are active or if it cannot find a session for `capit_start`. For separate category limits, use `max_reasoning_tokens` and `max_output_tokens`. The MCP stop tool can clear MCP-created budgets only.

### If the daemon disconnects

CapIt starts its daemon when a coding tool opens. If it stops later, for example after a crash, the next prompt or tool call in Antigravity, Claude Code or Codex starts it again. Active budgets resume with their original start time. Set `"autoStart": false` in `~/.capit/config.json` to manage the daemon yourself.

The widget displays **Offline** and dims the last readings until the connection recovers. By default, hooks report an unavailable budget check but allow work to continue. Set `"strictMode": true` in `~/.capit/config.json` to deny ordinary tool calls while checks are unavailable. Antigravity can terminate the invocation and the OpenCode plugin requests an interrupt. The four CapIt management tools remain available for recovery.

Strict mode applies even when the daemon cannot confirm whether a budget exists. Restart the daemon and verify the budget before resuming work. If the original start request failed, set the budget again.

## Update and restart

For the download, run **Install CapIt** from the new version. The steps below are for a source checkout.

From the existing checkout, finish active tasks and run the following commands. If you changed the installed OpenCode plugin yourself, save a copy before reinstalling.

```powershell
git pull --ff-only
npm test
npm run install-harnesses
```

The installer updates recognized CapIt plugin versions in `~/.config/opencode/plugins/capit.ts`. It preserves custom files and reports conflicts. Keep the checkout in place because the installed plugin imports the shared prompt parser from it. Rebuild with `npm run build-widget` if the widget changed.

For a foreground daemon, press Ctrl+C in its terminal. For a background daemon on Windows, use the health endpoint to identify the running process. The following check reads the local settings and verifies the command before stopping it. Skip this step if the daemon is already offline.

```powershell
$url = node --input-type=module -e "import { getDaemonUrl } from './src/shared/config.mjs'; console.log(getDaemonUrl())"
$health = Invoke-RestMethod "$url/api/health"
$daemon = Get-CimInstance Win32_Process -Filter "ProcessId = $($health.pid)"
if ($daemon.Name -eq 'node.exe' -and $daemon.CommandLine -match 'capit\.mjs"?\s+daemon\b') {
    Stop-Process -Id $daemon.ProcessId
}
```

Start CapIt again and verify that the health response contains `ok = True` and a new process ID.

```powershell
npm start
$url = node --input-type=module -e "import { getDaemonUrl } from './src/shared/config.mjs'; console.log(getDaemonUrl())"
Invoke-RestMethod "$url/api/health"
node bin/capit.mjs status
```

Restart open coding tools to reload the plugin and MCP processes. In Codex, review any changed hooks in `/hooks` or **Settings → Hooks**. The CLI's `stop` command clears budgets and leaves the daemon running.

## Windows testing

The [Windows workflow](.github/workflows/windows.yml) runs on pushes and pull requests to `main` and can be started from the Actions tab. It runs the Node.js 24 tests, builds the Release meter with .NET 10 and starts the executable against an isolated daemon. The smoke test checks the live event connection and sends hide and show commands. It uses a temporary profile and synthetic sessions, so no coding tool account or API key is needed.

## Project layout

| Directory | Contents |
| --- | --- |
| [src/daemon](src/daemon) | Local HTTP server, session budgets, and usage trackers |
| [src/hooks](src/hooks) | Lifecycle hooks and OpenCode plugin |
| [src/shared](src/shared) | Prompt parser, configuration, and token accounting |
| [src/install](src/install) | Integration installer and uninstaller |
| [src/mcp](src/mcp) | MCP server |
| [widget](widget) | Windows WPF meter |
| [test](test) | Node test suite |

## License

[MIT](LICENSE)

