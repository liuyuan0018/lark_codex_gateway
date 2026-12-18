import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getGatewayHealth, processExists, startGateway, stopGateway } from "../service-manager.mjs";

const serviceManagerUrl = new URL("../service-manager.mjs", import.meta.url).href;

async function fixture(t) {
  const portProbe = net.createServer();
  await new Promise((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const dashboardPort = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));

  const pluginRoot = await mkdtemp(path.join(os.tmpdir(), "lark-gateway-lifecycle-"));
  const config = {
    codexWorkdir: pluginRoot, stateDir: pluginRoot, dashboardHost: "127.0.0.1", dashboardPort,
    codexTimeoutMs: 5000, readyTimeoutMs: 3000,
    chatRoutes: [], topicChatRoutes: [], chatModelOverrides: [], allowedChatIds: [],
    allowedSenderIds: [], commandSenderIds: [], anySenderChatIds: [], acceptedMessageTypes: [],
  };
  const options = { pluginRoot, config, configFingerprint: "first", expectedVersion: "test" };
  t.after(async () => {
    const health = await getGatewayHealth(config, 300).catch(() => null);
    if (health?.gatewayVersion === "test") await stopGateway(config);
    await rm(pluginRoot, { recursive: true, force: true });
  });
  const entryDir = path.join(pluginRoot, "scripts", "gateway");
  await mkdir(entryDir, { recursive: true });
  await writeFile(path.join(entryDir, "gateway.mjs"), `
    import http from "node:http";
    import { existsSync } from "node:fs";
    import { appendFileSync } from "node:fs";
    import path from "node:path";
    import { randomUUID } from "node:crypto";
    const stateDir = process.env.GATEWAY_STATE_DIR;
    const history = path.join(stateDir, "fixture-history");
    const shutdownId = randomUUID();
    let stopping = false;
    const server = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        ok: true, gatewayVersion: "test", processId: process.pid, shutdownId,
        persistencePath: path.join(stateDir, "traffic.ndjson"),
        configFingerprint: process.env.GATEWAY_CONFIG_FINGERPRINT,
        connectionState: stopping ? "stopping" : "connected",
      }));
    });
    server.listen(Number(process.env.GATEWAY_DASHBOARD_PORT), "127.0.0.1", () => {
      appendFileSync(history, "started " + process.pid + "\\n");
    });
    const timer = setInterval(() => {
      if (!existsSync(path.join(stateDir, "shutdown-" + shutdownId + ".request"))) return;
      clearInterval(timer);
      stopping = true;
      setTimeout(() => {
        appendFileSync(history, "drained " + process.pid + "\\n");
        server.close();
      }, 500);
    }, 50);
  `);
  return { ...options, history: path.join(pluginRoot, "fixture-history") };
}

function startInSeparateProcess(options) {
  return new Promise((resolve, reject) => {
    const code = `import { startGateway } from ${JSON.stringify(serviceManagerUrl)};
      const { health } = await startGateway(${JSON.stringify(options)});
      console.log(health.processId);`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve(Number(stdout.trim()));
      else reject(new Error(stderr));
    });
  });
}

test("MCP initialization and tools only use a manually started gateway", async t => {
  const options = await fixture(t);
  const { pluginRoot, config } = options;
  await mkdir(path.join(pluginRoot, ".codex-plugin"));
  await writeFile(path.join(pluginRoot, ".codex-plugin/plugin.json"), JSON.stringify({ version: "test" }));
  for (const file of ["mcp-server.mjs", "config.mjs", "service-manager.mjs"]) {
    await copyFile(new URL("../" + file, import.meta.url), path.join(pluginRoot, "scripts", file));
  }
  const configPath = path.join(pluginRoot, "config.json");
  await writeFile(configPath, JSON.stringify({ codexWorkdir: pluginRoot, stateDir: pluginRoot,
    dashboardPort: config.dashboardPort, allowedChatIds: ["oc_test"], pollUserMessages: false }));
  function call(names) {
    const requests = [{ method: "initialize" }, ...names.map(name => ({
      method: "tools/call", params: { name: "lark_gateway_" + name, arguments: {} },
    }))];
    const child = spawnSync(process.execPath, ["scripts/mcp-server.mjs"], {
      cwd: pluginRoot, windowsHide: true, encoding: "utf8", timeout: 15000,
      env: { ...process.env, LARK_CODEX_GATEWAY_CONFIG: configPath },
      input: requests.map((req, id) => JSON.stringify({ jsonrpc: "2.0", id, ...req })).join("\n") + "\n",
    });
    assert.equal(child.status, 0, child.stderr);
    const results = child.stdout.trim().split("\n").map(JSON.parse).sort((a, b) => a.id - b.id);
    assert.equal(results.length, requests.length);
    assert.ok(results[0].result.serverInfo);
    return results.slice(1);
  }
  call([]);
  assert.equal(existsSync(options.history), false);
  const [status, ...others] = call(["status", "events", "dashboard", "send_message", "recall_message"]);
  assert.match(status.result.structuredContent.error, /未运行/);
  for (const item of others) assert.match(item.error.message, /未运行/);
  assert.equal(existsSync(options.history), false);
  const { health } = await startGateway(options);
  assert.equal(call(["status"])[0].result.structuredContent.processId, health.processId);
  await stopGateway(config);
  assert.match(call(["status"])[0].result.structuredContent.error, /未运行/);
  assert.equal((await readFile(options.history, "utf8")).trim().split("\n").length, 2);
});

test("concurrent manual starts share one gateway and a restart waits for the old gateway to drain", async (t) => {
  const options = await fixture(t);
  const [first, second] = await Promise.all([
    startInSeparateProcess(options),
    startInSeparateProcess(options),
  ]);
  assert.ok(first > 0);
  assert.equal(second, first);
  const replacement = await startGateway({ ...options, configFingerprint: "updated", replaceExisting: true });
  assert.notEqual(replacement.health.processId, first);
  assert.equal(processExists(first), false);
  assert.deepEqual((await readFile(options.history, "utf8")).trim().split("\n"), [
    `started ${first}`, `drained ${first}`, `started ${replacement.health.processId}`,
  ]);
  assert.equal((await getGatewayHealth(options.config)).processId, replacement.health.processId);
});

test("an occupied port with an unresponsive health endpoint cannot start a second gateway", async (t) => {
  const options = await fixture(t);
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(options.config.dashboardPort, "127.0.0.1", resolve));
  try {
    await assert.rejects(startGateway(options), /端口 .*已被占用/);
    assert.equal(existsSync(options.history), false);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});
