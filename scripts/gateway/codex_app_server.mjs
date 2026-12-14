import readline from "node:readline";
import { spawnCodexAppServer } from "./codex_executable.mjs";
import { terminateChildProcess } from "./child_shutdown.mjs";

import { prepareCodexEnvironment } from "./codex_environment.mjs";

function appendCaptured(current, chunk, maxChars = 20000) {
  return `${current}${chunk}`.slice(-maxChars);
}

function latestFinalMessage(turn, completedMessages) {
  const turnMessages = (turn?.items ?? []).filter((item) => item.type === "agentMessage");
  const messages = [...completedMessages, ...turnMessages];
  return (
    [...messages].reverse().find((item) => item.phase === "final_answer") ??
    [...messages].reverse().find((item) => item.phase !== "commentary") ??
    messages.at(-1)
  );
}

function publicUsage(usage) {
  const counts = (source) => Object.fromEntries(
    ["totalTokens", "inputTokens", "outputTokens", "cachedInputTokens"]
      .filter((key) => Number.isFinite(source?.[key]))
      .map((key) => [key, source[key]]),
  );
  return {
    modelContextWindow: Number.isFinite(usage.modelContextWindow) ? usage.modelContextWindow : null,
    last: counts(usage.last),
    total: counts(usage.total),
  };
}

export function buildThreadStartParams({ cwd, model, effort }) {
  return {
    cwd,
    model,
    ...(process.env.GATEWAY_CODEX_FULL_ACCESS === "1"
      ? { sandbox: "danger-full-access", approvalPolicy: "never" }
      : {}),
    config: { model_reasoning_effort: effort },
  };
}

export function buildThreadResumeParams({ threadId, cwd, model, effort }) {
  return {
    threadId,
    cwd,
    model,
    ...(process.env.GATEWAY_CODEX_FULL_ACCESS === "1"
      ? { sandbox: "danger-full-access", approvalPolicy: "never" }
      : {}),
    config: { model_reasoning_effort: effort },
    excludeTurns: true,
  };
}

export function buildTurnStartParams({ threadId, input, cwd, model, effort }) {
  return {
    threadId,
    input,
    cwd,
    model,
    effort,
    ...(process.env.GATEWAY_CODEX_FULL_ACCESS === "1"
      ? { sandboxPolicy: { type: "dangerFullAccess" }, approvalPolicy: "never" }
      : {}),
  };
}

async function runCodexAppServer(options) {
  const {
    command,
    prefixArgs = [],
    threadId = null,
    threadTitle = "",
    prompt = null,
    localImages = [],
    cwd,
    model = "gpt-5.6-sol",
    effort = "high",
    timeoutMs,
    onProgress,
    skipResume = false,
    clientName = "lark-codex-gateway",
    clientTitle = "Lark Codex Gateway",
    clientVersion = "1.0.0",
  } = options;

  const codexEnvironment = await prepareCodexEnvironment(process.env);

  const child = await spawnCodexAppServer(
    { command, prefixArgs },
    {
      cwd,
      env: codexEnvironment.environment,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );

  let nextRequestId = 1;
  let stderr = "";
  let exited = false;
  let activeThreadId = threadId;
  let turnId = null;
  let interruptRequest = null;
  let finished = false;
  let timeout = null;
  const pendingRequests = new Map();
  const completedTurns = new Map();
  const turnWaiters = new Map();
  const completedMessages = [];

  const report = async (event) => {
    try {
      await onProgress?.(event);
    } catch {
      // 进度卡片更新失败时，网关仍需拿到 Codex 的正式回复。
    }
  };

  const rejectPending = (error) => {
    for (const pending of pendingRequests.values()) {
      pending.reject(error);
    }
    pendingRequests.clear();
    for (const waiter of turnWaiters.values()) {
      waiter.reject(error);
    }
    turnWaiters.clear();
  };

  child.stdin.on("error", rejectPending);

  const writeMessage = (message) => {
    if (exited || child.stdin.destroyed) {
      throw new Error("Codex App Server 输入流已经关闭");
    }
    child.stdin.write(`${JSON.stringify(message)}\n`, "utf8");
  };

  const request = (method, params) => {
    const id = nextRequestId;
    nextRequestId += 1;
    return new Promise((resolve, reject) => {
      pendingRequests.set(id, { resolve, reject, method });
      writeMessage({ method, id, params });
    });
  };

  const interrupt = async () => {
    if (!turnId || exited || finished || completedTurns.has(turnId)) return false;
    if (!interruptRequest) {
      interruptRequest = request("turn/interrupt", { threadId: activeThreadId, turnId }).catch((error) => {
        interruptRequest = null;
        throw error;
      });
    }
    await interruptRequest;
    return true;
  };

  const waitForTurn = (id) => {
    const completed = completedTurns.get(id);
    if (completed) {
      return Promise.resolve(completed);
    }
    return new Promise((resolve, reject) => {
      turnWaiters.set(id, { resolve, reject });
    });
  };

  const stdoutReader = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  stdoutReader.on("line", (line) => {
    if (!line.trim()) {
      return;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      rejectPending(new Error(`Codex App Server 返回了无效 JSON: ${error.message}`));
      return;
    }

    if (message.id !== undefined && ("result" in message || "error" in message)) {
      const pending = pendingRequests.get(message.id);
      if (!pending) {
        return;
      }
      pendingRequests.delete(message.id);
      if (message.error) {
        const error = new Error(`${pending.method} 失败: ${JSON.stringify(message.error)}`);
        error.rpcCode = message.error.code;
        error.rpcMessage = message.error.message;
        error.rpcMethod = pending.method;
        pending.reject(error);
      } else {
        // 同一批 stdout 数据里可能紧跟进度通知，在读取下一行前先绑定回合。
        if (pending.method === "turn/start" && message.result?.turn?.id) {
          turnId = message.result.turn.id;
          void report({ type: "started", threadId: activeThreadId, turnId, model, effort, interrupt });
        }
        pending.resolve(message.result);
      }
      return;
    }

    if (message.id !== undefined && message.method) {
      writeMessage({
        id: message.id,
        error: {
          code: -32601,
          message: `飞书网关无法处理 App Server 请求: ${message.method}`,
        },
      });
      return;
    }

    const params = message.params;
    if (finished || !activeThreadId || params?.threadId !== activeThreadId) return;

    if (message.method === "turn/completed") {
      const completedTurn = params.turn;
      const completedTurnId = completedTurn?.id;
      if (!completedTurnId || completedTurns.has(completedTurnId)) {
        return;
      }
      completedTurns.set(completedTurnId, completedTurn);
      const waiter = turnWaiters.get(completedTurnId);
      if (waiter) {
        turnWaiters.delete(completedTurnId);
        waiter.resolve(completedTurn);
      }
      return;
    }

    if (!turnId || params.turnId !== turnId || completedTurns.has(turnId)) return;
    if (message.method === "item/completed" && params.item?.type === "agentMessage") {
      const item = params.item;
      completedMessages.push(item);
      if (item.phase === "commentary" && typeof item.text === "string") {
        void report({ type: "commentary", text: item.text });
      }
    } else if (message.method === "turn/plan/updated" && Array.isArray(params.plan)) {
      const plan = params.plan
        .filter((entry) => typeof entry?.step === "string" && ["pending", "inProgress", "completed"].includes(entry.status))
        .map(({ step, status }) => ({ step, status }));
      void report({ type: "plan", plan });
    } else if (message.method === "thread/tokenUsage/updated" && params.tokenUsage) {
      void report({ type: "usage", tokenUsage: publicUsage(params.tokenUsage) });
    }
  });

  child.stderr.on("data", (chunk) => {
    stderr = appendCaptured(stderr, chunk.toString("utf8"));
  });

  const exitPromise = new Promise((resolve, reject) => {
    child.once("error", (error) => {
      rejectPending(error);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      exited = true;
      const result = { code, signal };
      if (pendingRequests.size > 0 || turnWaiters.size > 0) {
        rejectPending(
          new Error(
            `Codex App Server 在回合完成前退出，退出码 ${code ?? "null"}，信号 ${signal ?? "none"}` +
              `${stderr ? `: ${stderr.trim()}` : ""}`,
          ),
        );
      }
      resolve(result);
    });
  });

  if (timeoutMs > 0) {
    timeout = setTimeout(() => {
      const error = new Error(`Codex App Server 处理超时（${timeoutMs}ms）`);
      rejectPending(error);
      child.kill("SIGTERM");
    }, timeoutMs);
  }

  try {
    await request("initialize", {
      clientInfo: { name: clientName, title: clientTitle, version: clientVersion },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    writeMessage({ method: "initialized" });
    let created = false;
    if (activeThreadId && !skipResume) {
      await request("thread/resume", buildThreadResumeParams({
        threadId: activeThreadId,
        cwd,
        model,
        effort,
      }));
    } else {
      const startedThread = await request(
        "thread/start",
        buildThreadStartParams({ cwd, model, effort }),
      );
      activeThreadId = startedThread?.thread?.id;
      if (!activeThreadId) {
        throw new Error("thread/start 响应中缺少 thread.id");
      }
      created = true;
      if (threadTitle) {
        await request("thread/name/set", {
          threadId: activeThreadId,
          name: threadTitle,
        });
      }
    }
    if (prompt === null) {
      return { threadId: activeThreadId, threadTitle, created };
    }
    const input = [{ type: "text", text: prompt, text_elements: [] }];
    for (const imagePath of localImages) {
      if (typeof imagePath === "string" && imagePath.trim()) {
        input.push({ type: "localImage", path: imagePath });
      }
    }
    await request(
      "turn/start",
      buildTurnStartParams({ threadId: activeThreadId, input, cwd, model, effort }),
    );
    if (!turnId) {
      throw new Error("turn/start 响应中缺少 turn.id");
    }
    const completedTurn = await waitForTurn(turnId);
    if (completedTurn.status === "interrupted") {
      const error = new Error("Codex 回合已停止");
      error.code = "TURN_INTERRUPTED";
      throw error;
    }
    if (completedTurn.status !== "completed") {
      throw new Error(
        `Codex 回合状态为 ${completedTurn.status}` +
          `${completedTurn.error?.message ? `: ${completedTurn.error.message}` : ""}`,
      );
    }
    const finalMessage = latestFinalMessage(completedTurn, completedMessages);
    const response = finalMessage?.text?.trim();
    return {
      response: response || "Codex 已完成处理，但没有返回文本。",
      turnId,
      threadId: activeThreadId,
    };
  } finally {
    finished = true;
    if (turnId) void report({ type: "ended" });
    if (timeout) {
      clearTimeout(timeout);
    }
    if (!child.stdin.destroyed) {
      child.stdin.end();
    }
    const exitResult = await Promise.race([
      exitPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
    ]).catch(() => null);
    if (!exitResult && !exited) {
      await terminateChildProcess(child);
    }
  }
}

export async function createCodexAppServerThread(options) {
  return runCodexAppServer({ ...options, threadId: null, prompt: null });
}

export async function runCodexAppServerTurn(options) {
  return runCodexAppServer(options);
}
