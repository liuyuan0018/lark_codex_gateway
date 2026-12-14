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
  let interrupts = 0;
  lines.on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === "turn/start") {
      const started = { id, result: { turn: { id: turnId, status: "inProgress" } } };
      const scenario = params.input[0].text;
      if (scenario === "exit") {
        send(started);
        lines.close();
        process.stdin.destroy();
        return;
      }
      if (scenario === "stop") {
        send(started);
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

function runMockTurn(t, prompt, onProgress) {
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
  const { interrupt } = events[0];
  assert.deepEqual(events, [
    { type: "started", threadId: "thread", turnId: "turn", model: "test-model", effort: "high", interrupt },
    { type: "commentary", text: "public update" },
    { type: "plan", plan: [{ step: "check", status: "inProgress" }] },
    { type: "usage", tokenUsage: {
      last: { totalTokens: 9 }, total: { inputTokens: 40, cachedInputTokens: 12 }, modelContextWindow: 100,
    } },
    { type: "ended" },
  ]);
  assert.equal(await interrupt(), false);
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
});

test("a lost process ends progress and invalidates its interrupt callback", async (t) => {
  const events = [];
  await assert.rejects(runMockTurn(t, "exit", (event) => events.push(event)), /回合完成前退出/);
  assert.deepEqual(events.map(({ type }) => type), ["started", "ended"]);
  assert.equal(await events[0].interrupt(), false);
});
