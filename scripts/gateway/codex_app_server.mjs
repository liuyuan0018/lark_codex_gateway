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

// Only expose known activity categories. Commands, paths, arguments and tool output stay local.
function activityLabel(item) {
  switch (item.type) {
    case "commandExecution": {
      const actions = new Set(Array.isArray(item.commandActions) ? item.commandActions.map(a => a?.type) : []);
      if (actions.size === 1) {
        if (actions.has("read")) return "正在查阅文件";
        if (actions.has("listFiles")) return "正在浏览目录";
        if (actions.has("search")) return "正在搜索";
      }
      // Recognize common shell operations without passing any command text to Feishu.
      const cmd = typeof item.command === "string" ? item.command : "";
      if (/\b(?:git\s+(?:log|blame|show)|filelog|annotate)\b/i.test(cmd)) return "正在追查版本历史";
      if (/\b(?:git\s+diff|diff2|Compare-Object)\b/i.test(cmd)) return "正在对比改动";
      if (/\b(?:npm\s+(?:test|run check)|node\s+--test|pytest)\b/i.test(cmd)) return "正在运行测试";
      if (/\b(?:rg|Select-String|grep)\s/i.test(cmd)) return "正在搜索文件内容";
      if (/\bGet-Content\b/i.test(cmd)) return "正在查阅文件";
      if (/\bGet-ChildItem\b/i.test(cmd)) return "正在浏览目录";
      return "正在执行命令";
    }
    case "fileChange": return "正在修改文件";
    case "webSearch": return "正在搜索网页";
    case "dynamicToolCall":
    case "mcpToolCall": return "正在调用工具";
    case "collabAgentToolCall": return "正在协作";
    default: return "";
  }
}

function userInputResult(ids, answers) {
  if (!answers || typeof answers !== "object" || Array.isArray(answers) || Object.keys(answers).length !== ids.length) {
    return null;
  }
  const entries = [];
  for (const id of ids) {
    const values = answers[id];
    if (!Object.hasOwn(answers, id) || !Array.isArray(values) || !values.length ||
        !values.every(value => typeof value === "string" && value.trim())) return null;
    entries.push([id, { answers: values }]);
  }
  return { answers: Object.fromEntries(entries) };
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
    onUserInput,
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
  const pendingInputs = new Map();
  const activities = new Map();
  let activity = "";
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

  const showActivity = (text) => {
    if (activity === text) return;
    activity = text;
    void report({ type: "activity", text });
  };

  const cancelInput = (id) => {
    const controller = pendingInputs.get(id);
    pendingInputs.delete(id);
    controller?.abort();
  };

  const cancelInputs = () => {
    for (const id of pendingInputs.keys()) cancelInput(id);
  };

  const closeTurnControls = () => {
    cancelInputs();
    for (const [id, pending] of pendingRequests) {
      if (pending.method !== "turn/steer") continue;
      pendingRequests.delete(id);
      pending.resolve(null);
    }
  };

  const rejectPending = (error) => {
    cancelInputs();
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
    if (exited || child.stdin.destroyed || child.stdin.writableEnded) {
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

  const running = () => turnId && !exited && !finished && !completedTurns.has(turnId) &&
    !child.stdout.readableEnded && !child.stdin.destroyed && !child.stdin.writableEnded;

  const steer = async (text) => {
    if (!running() || interruptRequest || typeof text !== "string" || !text.trim()) return false;
    try {
      const result = await request("turn/steer", {
        threadId: activeThreadId, expectedTurnId: turnId,
        input: [{ type: "text", text, text_elements: [] }],
      });
      return result?.turnId === turnId;
    } catch {
      // Never replay a failed or ambiguous steer as a new turn.
      return false;
    }
  };

  // A question is a server request, not a normal message. Keep reading stdio while the card is open.
  const askUser = async ({ id, params }) => {
    const controller = new AbortController();
    pendingInputs.set(id, controller);
    let result;
    try {
      const questions = params.questions;
      if (Array.isArray(questions) && questions.length &&
          questions.every(q => typeof q?.id === "string" && q.id && !q.isSecret)) {
        const ids = questions.map(q => q.id);
        if (new Set(ids).size === ids.length) {
          result = userInputResult(ids, await onUserInput(params, controller.signal));
        }
      }
    } catch {
      // Do not send handler exceptions or partial form data back over RPC.
    }
    if (pendingInputs.get(id) !== controller || !running()) return;
    pendingInputs.delete(id);
    writeMessage(result ? { id, result } : { id, error: { code: -32000, message: "User input unavailable" } });
  };

  const interrupt = async () => {
    if (!running()) return false;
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
  stdoutReader.once("close", closeTurnControls);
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
          void report({ type: "started", threadId: activeThreadId, turnId, model, effort, interrupt, steer });
        }
        pending.resolve(message.result);
      }
      return;
    }

    if (message.id !== undefined && message.method) {
      if (finished || exited || child.stdin.destroyed || child.stdin.writableEnded) return;
      cancelInput(message.id);
      if (message.method === "item/tool/requestUserInput" && typeof onUserInput === "function" &&
          running() && message.params?.threadId === activeThreadId && message.params.turnId === turnId) {
        void askUser(message).catch(rejectPending);
        return;
      }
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

    if (message.method === "serverRequest/resolved") {
      cancelInput(params.requestId);
      return;
    }

    if (message.method === "turn/completed") {
      const completedTurn = params.turn;
      const completedTurnId = completedTurn?.id;
      if (!completedTurnId || completedTurns.has(completedTurnId)) {
        return;
      }
      completedTurns.set(completedTurnId, completedTurn);
      if (completedTurnId === turnId) closeTurnControls();
      const waiter = turnWaiters.get(completedTurnId);
      if (waiter) {
        turnWaiters.delete(completedTurnId);
        waiter.resolve(completedTurn);
      }
      return;
    }

    if (!turnId || params.turnId !== turnId || completedTurns.has(turnId)) return;
    if (message.method === "error" && params.willRetry === true) {
      showActivity("正在重试");
    } else if (message.method === "item/started" || message.method === "item/completed") {
      const item = params.item;
      if (item?.id) {
        const label = activityLabel(item);
        if (message.method === "item/started" && label) activities.set(item.id, label);
        if (message.method === "item/completed") activities.delete(item.id);
        showActivity([...activities.values()].at(-1) ?? "");
      }
    }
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
      const resumed = await request("thread/resume", buildThreadResumeParams({
        threadId: activeThreadId,
        cwd,
        model,
        effort,
      }));
      if (resumed?.thread?.id && resumed.thread.id !== activeThreadId) {
        throw new Error("恢复的 Codex 会话与原会话不一致");
      }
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
    closeTurnControls();
    showActivity("");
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
