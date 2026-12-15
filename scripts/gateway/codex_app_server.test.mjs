import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { codexSettingsForRoute } from "../config.mjs";

import {
  buildThreadResumeParams,
  buildThreadStartParams,
  buildTurnStartParams,
  runCodexAppServerTurn,
} from "./codex_app_server.mjs";

function setTestEnvironment(t, key, value) {
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  process.env[key] = value;
}

test("a route can override model and effort independently on new and existing sessions", () => {
  const defaults = { codexModel: "gpt-6.1-sol", codexReasoningEffort: "high" };
  const route = { codexModel: "gpt-6.2-sol", codexReasoningEffort: "xhigh" };
  const selected = codexSettingsForRoute(defaults, route);
  for (const params of [buildThreadStartParams(selected), buildThreadResumeParams(selected)]) {
    assert.equal(params.model, "gpt-6.2-sol");
    assert.equal(params.config.model_reasoning_effort, "xhigh");
  }
  const turn = buildTurnStartParams(selected);
  assert.equal(turn.model, "gpt-6.2-sol");
  assert.equal(turn.effort, "xhigh");
  assert.deepEqual(codexSettingsForRoute(defaults, { codexReasoningEffort: "xhigh" }), {
    model: "gpt-6.1-sol", effort: "xhigh",
  });
  assert.deepEqual(codexSettingsForRoute(defaults, { codexModel: "gpt-6.2-sol" }), {
    model: "gpt-6.2-sol", effort: "high",
  });
  assert.deepEqual(codexSettingsForRoute(defaults), { model: "gpt-6.1-sol", effort: "high" });
});

test("Codex App Server requests keep the configured model and reasoning effort", (t) => {
  setTestEnvironment(t, "GATEWAY_CODEX_FULL_ACCESS", "0");
  const common = {
    cwd: "C:\\workspace",
    model: "gpt-5.6-sol",
    effort: "high",
  };

  assert.deepEqual(buildThreadStartParams(common), {
    cwd: common.cwd,
    model: "gpt-5.6-sol",
    config: { model_reasoning_effort: "high" },
  });

  assert.deepEqual(buildThreadResumeParams({ ...common, threadId: "thread-id" }), {
    threadId: "thread-id",
    cwd: common.cwd,
    model: "gpt-5.6-sol",
    config: { model_reasoning_effort: "high" },
    excludeTurns: true,
  });

  const input = [{ type: "text", text: "hello" }];
  assert.deepEqual(buildTurnStartParams({ ...common, threadId: "thread-id", input }), {
    threadId: "thread-id",
    input,
    cwd: common.cwd,
    model: "gpt-5.6-sol",
    effort: "high",
  });
});

// Use the real stdio transport without launching Codex or reading a user's provider settings.
function mockServer() {
  const lines = require("node:readline").createInterface({ input: process.stdin });
  const threadId = "thread";
  const turnId = "turn";
  const send = (...messages) => process.stdout.write(messages.map((msg) => JSON.stringify(msg) + "\n").join(""));
  const notify = (method, data) => ({ method, params: { threadId, turnId, ...data } });
  const item = (type, phase, text, extra) => notify("item/completed", { item: { type, phase, text }, ...extra });
  const complete = (status) => notify("turn/completed", { turn: { id: turnId, status, items: [] } });
  const ask = (id, overrides = {}) => ({
    id, ...notify("item/tool/requestUserInput", {
      itemId: "q-" + id, isBlocking: true, questions: [{ id: "scope" }, { id: "choice" }], ...overrides,
    }),
  });
  let interrupts = 0;
  let scenario;
  lines.on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === "turn/start") {
      const started = { id, result: { turn: { id: turnId, status: "inProgress" } } };
      scenario = params.input[0].text;
      if (scenario === "exit" || scenario === "disconnect") {
        send(started, ...(scenario === "disconnect" ? [ask("pending")] : []));
        lines.close();
        process.stdin.destroy();
        return;
      }
      if (scenario === "stop" || scenario === "steer") {
        send(started);
        return;
      }
      if (scenario === "activities") {
        const tool = (type, key, extra) => notify("item/started", {
          item: { id: key, type, arguments: "private arguments", command: "private command", ...extra },
        });
        const done = key => notify("item/completed", { item: { id: key, status: "failed", output: "private" } });
        send(started,
          notify("item/started", { threadId: "other", item: { id: "0", type: "webSearch" } }),
          notify("item/started", { turnId: "other", item: { id: "0", type: "webSearch" } }),
          tool("reasoning", "r", { text: "private reasoning" }),
          tool("commandExecution", "1", { commandActions: [{ type: "read", path: "private" }] }),
          tool("fileChange", "2"), tool("fileChange", "3"), done("2"), done("3"), done("1"),
          notify("error", { willRetry: true, error: { message: "private error" } }),
          tool("mcpToolCall", "4"), done("4"),
          tool("commandExecution", "5", { commandActions: [{ type: "search" }, { type: "unknown" }] }),
          tool("commandExecution", "history", { command: "pwsh -Command git log private" }),
          done("history"), complete("completed"), tool("webSearch", "6"));
        return;
      }
      if (scenario === "cancel") {
        send(started, ask("pending"),
          notify("serverRequest/resolved", { requestId: "pending" }),
          ask(8, { itemId: "old" }), ask(8, { itemId: "replacement" }),
          ask("unresolved"), notify("serverRequest/resolved", { threadId: "other", requestId: "unresolved" }));
        return;
      }
      if (scenario.startsWith("question:")) {
        const request = ask(42);
        if (scenario === "question:secret") request.params.questions[0].isSecret = true;
        if (scenario === "question:wrongThread") request.params.threadId = "other";
        if (scenario === "question:wrongTurn") request.params.turnId = "other";
        if (scenario === "question:approval") request.method = "item/commandExecution/requestApproval";
        send(started, request);
        return;
      }
      send(
        started,
        notify("turn/completed", { threadId: "other", turn: { id: turnId, status: "interrupted" } }),
        item("agentMessage", "commentary", "wrong thread", { threadId: "other" }),
        item("agentMessage", "commentary", "wrong turn", { turnId: "other" }),
        item("reasoning", "commentary", "private"),
        item("commandExecution", "commentary", "command"),
        item("agentMessage", undefined, "legacy"),
        item("agentMessage", "commentary", "public update"),
        notify("turn/plan/updated", {
          explanation: "omit", plan: [{ step: "check", status: "inProgress", extra: "omit" }],
        }),
        notify("thread/tokenUsage/updated", {
          tokenUsage: { last: { totalTokens: 9 }, total: { inputTokens: 40, cachedInputTokens: 12 },
            modelContextWindow: 100, extra: "omit" },
        }),
        item("agentMessage", "final_answer", "answer"),
        complete("completed"),
        item("agentMessage", "commentary", "too late"),
      );
    } else if (method === "turn/steer") {
      const text = params.input?.[0]?.text;
      if (params.threadId !== threadId || params.expectedTurnId !== turnId ||
          JSON.stringify(params.input) !== JSON.stringify([{ type: "text", text, text_elements: [] }]) ||
          !text.trim()) send(complete("failed"));
      else if (text === "wrong") send({ id, result: { turnId: "wrong" } });
      else if (text === "error") send({ id, error: { code: -1, message: "steer failed" } });
      else if (text === "late") send(complete("completed"), { id, result: { turnId } });
      else send({ id, result: { turnId } });
    } else if (id !== undefined && !method) {
      if (scenario === "cancel" && (id !== 8 || JSON.parse(line).result?.answers?.choice?.answers[0] !== "current")) {
        send(complete("failed"));
      } else {
        send(item("agentMessage", "final_answer", line), complete("completed"));
      }
    } else if (method === "turn/interrupt") {
      if (params.threadId !== threadId || params.turnId !== turnId) {
        send(complete("failed"));
      } else if (++interrupts === 1) {
        send({ id, error: { code: -1, message: "retry" } });
      } else {
        send({ id, result: {} }, complete("interrupted"));
      }
    } else if (id !== undefined) {
      send({ id, result: { thread: { id: threadId } } });
    }
  });
}

function runMockTurn(t, prompt, onProgress, onUserInput) {
  setTestEnvironment(t, "CODEX_HOME", path.join(tmpdir(), randomUUID()));
  return runCodexAppServerTurn({
    command: process.execPath,
    prefixArgs: ["-e", "(" + mockServer.toString() + ")()"],
    cwd: process.cwd(),
    threadId: prompt === "stop" ? "thread" : null,
    model: "test-model",
    effort: "high",
    timeoutMs: 5000,
    prompt,
    onProgress,
    onUserInput,
  });
}

test("public progress only includes this turn, even for messages in the same stdout chunk", async (t) => {
  const events = [];
  const result = await runMockTurn(t, "progress", (event) => {
    events.push(event);
    if (event.type === "commentary") throw new Error("sync callback error");
    if (event.type === "usage") return Promise.reject(new Error("async callback error"));
  });
  assert.deepEqual(result, { threadId: "thread", turnId: "turn", response: "answer" });
  const { interrupt, steer } = events[0];
  assert.deepEqual(events, [
    { type: "started", threadId: "thread", turnId: "turn", model: "test-model", effort: "high", interrupt, steer },
    { type: "commentary", text: "public update" },
    { type: "plan", plan: [{ step: "check", status: "inProgress" }] },
    { type: "usage", tokenUsage: {
      last: { totalTokens: 9 }, total: { inputTokens: 40, cachedInputTokens: 12 }, modelContextWindow: 100,
    } },
    { type: "ended" },
  ]);
  assert.equal(await interrupt(), false);
  assert.equal(await steer("too late"), false);
});

test("interrupt uses the running turn, deduplicates clicks, and permits retry after RPC failure", async (t) => {
  const events = [];
  let clicks;
  let retry;
  const result = runMockTurn(t, "stop", (event) => {
    events.push(event);
    if (event.type !== "started") return;
    clicks = Promise.allSettled([event.interrupt(), event.interrupt()]);
    retry = clicks.then(() => event.interrupt());
    return retry;
  });
  await assert.rejects(result, { code: "TURN_INTERRUPTED" });
  const results = await clicks;
  assert.deepEqual(results.map(({ status }) => status), ["rejected", "rejected"]);
  assert.equal(results[0].reason.rpcMethod, "turn/interrupt");
  assert.equal(await retry, true);
  assert.deepEqual(events.map(({ type }) => type), ["started", "ended"]);
  assert.equal(await events[0].interrupt(), false);
  assert.equal(await events[0].steer("too late"), false);
});

test("a lost process ends progress and invalidates its interrupt callback", async (t) => {
  const events = [];
  await assert.rejects(runMockTurn(t, "exit", (event) => events.push(event)), /回合完成前退出/);
  assert.deepEqual(events.map(({ type }) => type), ["started", "ended"]);
  assert.equal(await events[0].interrupt(), false);
  assert.equal(await events[0].steer("too late"), false);
});

test("steer only succeeds on an acknowledgement for the running turn", async (t) => {
  let results;
  await runMockTurn(t, "steer", event => {
    if (event.type !== "started") return;
    results = Promise.all(["   ", null, "ok", "wrong", "error", "late"].map(event.steer));
  });
  assert.deepEqual(await results, [false, false, true, false, false, false]);
});

test("activity follows parallel items, restores prior work and never copies payloads", async (t) => {
  const events = [];
  await runMockTurn(t, "activities", event => events.push(event));
  assert.deepEqual(events.filter(event => event.type === "activity"), [
    "正在查阅文件", "正在修改文件", "正在查阅文件", "", "正在重试", "正在调用工具", "", "正在执行命令", "正在追查版本历史", "正在执行命令", "",
  ].map(text => ({ type: "activity", text })));
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test("a question is answered on its RPC without blocking steering or starting another turn", async (t) => {
  let steer;
  let acknowledged;
  const { response } = await runMockTurn(t, "question:valid", event => {
    if (event.type === "started") steer = event.steer;
  }, async (params, signal) => {
    assert.equal(signal.aborted, false);
    assert.equal(params.itemId, "q-42");
    acknowledged = await steer("context");
    return { scope: ["one", "two"], choice: ["three"] };
  });
  assert.equal(acknowledged, true);
  assert.deepEqual(JSON.parse(response), { id: 42, result: { answers: {
    scope: { answers: ["one", "two"] }, choice: { answers: ["three"] },
  } } });
});

test("only matching non-secret input requests enter the handler, errors are sanitized", async (t) => {
  let calls = 0;
  for (const mode of ["unused", "approval", "wrongThread", "wrongTurn", "secret", "invalid", "throw", "cancel"]) {
    const handler = () => {
      calls++;
      if (mode === "throw") throw new Error("private details");
      return mode === "cancel" ? null : { scope: ["private answer"] };
    };
    const { response } = await runMockTurn(t, "question:" + mode, null, mode === "unused" ? undefined : handler);
    const reply = JSON.parse(response);
    assert.equal(reply.id, 42);
    assert.equal(reply.error.code, ["secret", "invalid", "throw", "cancel"].includes(mode) ? -32000 : -32601);
    assert.doesNotMatch(response, /private/);
  }
  assert.equal(calls, 3);
});

test("resolved, replaced, completed and disconnected questions abort without stale replies", async (t) => {
  const cancelled = [];
  function handler({ itemId }, signal) {
    if (itemId === "replacement") return { scope: ["one"], choice: ["current"] };
    return new Promise(resolve => signal.addEventListener("abort", () => {
      cancelled.push(itemId);
      resolve({ scope: ["one"], choice: ["late"] });
    }));
  }
  const { response } = await runMockTurn(t, "cancel", null, handler);
  assert.equal(JSON.parse(response).id, 8);
  assert.deepEqual(cancelled, ["q-pending", "old", "q-unresolved"]);
  await assert.rejects(runMockTurn(t, "disconnect", null, handler), /回合完成前退出/);
  assert.equal(cancelled.at(-1), "q-pending");
});
