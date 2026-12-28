import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withDaemon } from "./fixture.mjs";

test("the Release meter opens a live connection and responds to hide/show", {
  skip: process.platform !== "win32" && "The desktop meter needs Windows",
  timeout: 45000,
}, t => withDaemon(t, async ({ base, env, post, state, run }) => {
  const exe = path.resolve(import.meta.dirname, "../widget/bin/Release/net10.0-windows/CapItWidget.exe");
  assert.ok(existsSync(exe), "Build the Release meter with npm run build-widget first");
  const health = async () => (await fetch(base + "health", { signal: AbortSignal.timeout(3000) })).json();
  assert.equal((await health()).clients, 0);
  const meter = spawn(exe, ["--show", "--harness", "codex"], { env, stdio: "ignore" });
  await once(meter, "spawn");
  const closed = once(meter, "close");
  try {
    const expires = Date.now() + 20000;
    while ((await health()).clients === 0) {
      assert.equal(meter.exitCode, null, "The widget exited during startup");
      assert.ok(Date.now() < expires, "The widget never connected to the test daemon");
      await delay(150);
    }
    assert.equal((await state()).widgetVisible, true);
    await post("widget/hide");
    assert.equal((await state()).widgetVisible, false);
    const show = await post("widget/show", { harness: "codex" });
    assert.equal(show.signaled, true);
    assert.equal(show.launched, false);
    await delay(500);
    assert.equal((await state()).widgetVisible, true);
    assert.equal((await health()).clients, 1);
    assert.equal(meter.exitCode, null);
    assert.equal(run(["bin/capit.mjs", "off"]).status, 0);
    await Promise.race([closed, delay(8000).then(() => assert.fail("The meter stayed open after CapIt was turned off"))]);
  } finally {
    if (meter.exitCode === null && !meter.signalCode) meter.kill();
    await closed;
  }
}));
