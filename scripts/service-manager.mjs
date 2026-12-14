import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { gatewayEnvironment } from "./config.mjs";

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// Use an OS-owned listener so the lock is released even if a launcher is killed.
async function withLifecycleLock(config, operation) {
  const port = config.dashboardPort;
  const address = process.platform === "win32"
    ? { path: `\\\\.\\pipe\\lark-codex-gateway-lifecycle-${port}` }
    : { host: "127.0.0.1", port: 1024 + ((port + 31744) % 64512) };
  const deadline = Date.now() + config.codexTimeoutMs + config.readyTimeoutMs + 30000;
  const lock = net.createServer((socket) => socket.destroy());
  for (;;) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          lock.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          lock.off("error", onError);
          resolve();
        };
        lock.once("error", onError);
        lock.once("listening", onListening);
        lock.listen({ ...address, exclusive: true });
      });
      break;
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
      if (Date.now() >= deadline) throw new Error(`等待网关 ${port} 的启停操作完成超时`);
      await wait(200);
    }
  }
  try {
    return await operation();
  } finally {
    await new Promise((resolve) => lock.close(resolve));
  }
}

async function dashboardPortInUse(config) {
  const url = new URL(gatewayDashboardUrl(config));
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: url.hostname.replace(/^\[|\]$/g, ""), port: config.dashboardPort });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", (error) => {
      if (error.code === "ECONNREFUSED") resolve(false);
      else reject(error);
    });
    socket.setTimeout(1000, () => {
      socket.destroy();
      reject(new Error(`无法确认管理端口 ${config.dashboardPort} 是否空闲`));
    });
  });
}

function isGateway(health) {
  return health?.ok === true &&
    typeof health.gatewayVersion === "string" &&
    Number.isSafeInteger(health.processId) && health.processId > 0;
}

async function inspectGateway(config) {
  const deadline = Date.now() + config.readyTimeoutMs;
  for (;;) {
    const health = await getGatewayHealth(config).catch(() => null);
    if (health) {
      if (!isGateway(health)) throw new Error(`端口 ${config.dashboardPort} 上的服务不是飞书 Codex 网关`);
      return health;
    }
    if (!(await dashboardPortInUse(config))) return null;
    if (Date.now() >= deadline) {
      throw new Error(`端口 ${config.dashboardPort} 已被占用，但网关健康接口没有响应`);
    }
    await wait(200);
  }
}

export function processExists(processId) {
  if (!Number.isSafeInteger(processId) || processId <= 0) {
    return false;
  }
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") {
      return false;
    }
    if (error.code === "EPERM") {
      return true;
    }
    throw error;
  }
}

export function processGroupExists(processGroupId) {
  if (process.platform === "win32" || !Number.isSafeInteger(processGroupId) || processGroupId <= 0) {
    return false;
  }
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") {
      return false;
    }
    if (error.code === "EPERM") {
      return true;
    }
    throw error;
  }
}

export async function waitForProcessesToExit(
  processIds,
  timeoutMs = 10000,
  processGroupIds = [],
) {
  const targets = [...new Set(processIds.filter((processId) =>
    Number.isSafeInteger(processId) && processId > 0))];
  const groupTargets = [...new Set(processGroupIds.filter((processGroupId) =>
    Number.isSafeInteger(processGroupId) && processGroupId > 0))];
  const deadline = Date.now() + timeoutMs;
  while (
    (targets.some(processExists) || groupTargets.some(processGroupExists)) &&
    Date.now() < deadline
  ) {
    await wait(200);
  }
  const remaining = targets.filter(processExists);
  const remainingGroups = groupTargets.filter(processGroupExists);
  if (remaining.length > 0 || remainingGroups.length > 0) {
    throw new Error(
      `进程 ${remaining.join(", ") || "(none)"} / 进程组 ` +
      `${remainingGroups.join(", ") || "(none)"} 未能在 ${timeoutMs}ms 内停止`,
    );
  }
}

export function gatewayDashboardUrl(config) {
  const host = ["0.0.0.0", "::", "[::]"].includes(config.dashboardHost)
    ? "127.0.0.1"
    : config.dashboardHost;
  return `http://${host}:${config.dashboardPort}`;
}

export async function getGatewayHealth(config, timeoutMs = 2500) {
  const response = await fetch(`${gatewayDashboardUrl(config)}/api/health`, {
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(body?.detail || body?.error || `${response.status} ${response.statusText}`);
  }
  return body;
}

export function healthMatches(health, expectedVersion, configFingerprint) {
  return health?.connectionState === "connected" &&
    health?.gatewayVersion === expectedVersion &&
    health?.configFingerprint === configFingerprint;
}

async function stopLockedGateway(config, current) {
  if (!current) {
    return { stopped: false, reason: "not_running" };
  }
  const processId = Number.parseInt(current.processId, 10);
  const subscriptionProcessId = Number.parseInt(current.subscriptionProcessId, 10);
  const subscriptionProcessGroupId = Number.parseInt(current.subscriptionProcessGroupId, 10);
  if (!Number.isSafeInteger(processId) || processId <= 0 || processId === process.pid) {
    throw new Error("网关健康信息没有可停止的进程 ID");
  }
  const targets = [processId, subscriptionProcessId];
  const groups = [subscriptionProcessGroupId];
  if (typeof current.shutdownId === "string" && /^[a-f0-9-]{36}$/.test(current.shutdownId)) {
    const requestPath = path.join(config.stateDir, `shutdown-${current.shutdownId}.request`);
    if (path.dirname(current.persistencePath || "") !== config.stateDir) {
      throw new Error("当前网关的状态目录与配置不同，无法请求安全停止");
    }
    await writeFile(requestPath, "", { flag: "wx" }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    try {
      await waitForProcessesToExit(targets, config.codexTimeoutMs + 30000, groups);
    } finally {
      await unlink(requestPath).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  } else {
    await stopLegacyGateway(current, targets, groups);
  }
  if (await dashboardPortInUse(config)) {
    throw new Error(`旧网关已退出，但端口 ${config.dashboardPort} 仍被占用`);
  }
  return { stopped: true, processId, subscriptionProcessId, subscriptionProcessGroupId };
}

async function stopLegacyGateway(current, targets, groups) {
  const processId = current.processId;
  if (process.platform === "win32") {
    if (current.activeSessionCount || current.queueDepth || current.outboundQueueDepth) {
      throw new Error("旧版网关仍有任务，等待任务完成后再重启");
    }
    // Windows SIGTERM force-stops Node, so the legacy process cannot clean up its children.
    await new Promise((resolve, reject) => {
      const child = spawn("taskkill.exe", ["/PID", String(processId), "/T", "/F"], {
        stdio: "ignore", windowsHide: true,
      });
      child.once("error", reject);
      child.once("exit", (code) => {
        if (code === 0 || !processExists(processId)) resolve();
        else reject(new Error(`停止旧版网关进程树失败，taskkill 退出码 ${code}`));
      });
    });
  } else {
    try {
      process.kill(processId, "SIGTERM");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  await waitForProcessesToExit(targets, 10000, groups);
}

export function stopGateway(config) {
  return withLifecycleLock(config, async () => stopLockedGateway(config, await inspectGateway(config)));
}

export function startGateway(options) {
  return withLifecycleLock(options.config, () => startLockedGateway(options));
}

async function startLockedGateway({
  pluginRoot,
  config,
  configPath,
  configFingerprint,
  expectedVersion,
  replaceExisting = false,
  reuseExisting = false,
}) {
  const current = await inspectGateway(config);
  if (current && !replaceExisting && (reuseExisting || healthMatches(current, expectedVersion, configFingerprint))) {
    return { health: current, started: false, logs: null };
  }
  if (current && !replaceExisting) {
    throw new Error(
      `端口 ${config.dashboardPort} 已有网关运行，但版本或配置不同；请执行 restart`,
    );
  }
  if (current && replaceExisting) {
    await stopLockedGateway(config, current);
  }

  const logsDirectory = path.join(config.stateDir, "logs");
  await mkdir(logsDirectory, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const stdoutLog = path.join(logsDirectory, `gateway-${timestamp}.out.log`);
  const stderrLog = path.join(logsDirectory, `gateway-${timestamp}.err.log`);
  const stdoutFd = openSync(stdoutLog, "a");
  const stderrFd = openSync(stderrLog, "a");
  const gatewayEntry = path.join(pluginRoot, "scripts", "gateway", "gateway.mjs");
  let child;
  let spawnError = null;
  try {
    child = spawn(process.execPath, [gatewayEntry], {
      cwd: config.codexWorkdir,
      env: { ...process.env, ...gatewayEnvironment(config, configFingerprint, configPath) },
      detached: true,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", stdoutFd, stderrFd],
    });
    child.once("error", (error) => {
      spawnError = error;
    });
    child.unref();
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
  }

  const deadline = Date.now() + config.readyTimeoutMs;
  while (Date.now() < deadline) {
    await wait(250);
    if (spawnError) {
      throw new Error(`启动网关失败：${spawnError.message}`);
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`网关启动进程已退出（${child.exitCode ?? child.signalCode}）。日志：${stderrLog}`);
    }
    try {
      const health = await getGatewayHealth(config);
      if (health?.processId === child.pid && healthMatches(health, expectedVersion, configFingerprint)) {
        return {
          health,
          started: true,
          logs: { stdout: stdoutLog, stderr: stderrLog },
        };
      }
    } catch {
      // The dashboard is not ready yet.
    }
  }
  throw new Error(`等待飞书网关就绪超时。日志：${stderrLog}`);
}

export async function ensureGateway(options) {
  const current = await getGatewayHealth(options.config).catch(() => null);
  if (isGateway(current)) {
    return current;
  }
  const result = await startGateway({ ...options, reuseExisting: true });
  return result.health;
}
