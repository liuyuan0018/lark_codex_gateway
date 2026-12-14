import assert from "node:assert/strict";
import test from "node:test";

import { buildProgressCard } from "./progress_card_view.mjs";

const running = {
  status: "running",
  elapsedMs: 156732,
  model: "gpt-6.3-astra",
  effort: "ultra",
  commentary: "正在核对服务端数据。",
  plan: [
    { status: "completed", step: "读取配置" },
    { status: "inProgress", step: "请求数据" },
    { status: "pending", step: "整理结果" },
  ],
  tokenUsage: {
    modelContextWindow: 258400,
    last: { totalTokens: 95700, inputTokens: 500, cachedInputTokens: 30 },
    total: { totalTokens: 990000, inputTokens: 900000, cachedInputTokens: 801000 },
  },
  stopToken: "single-turn",
};

test("running card uses public progress, per-turn context and cumulative cache usage", () => {
  const card = buildProgressCard(running);
  assert.equal(card.schema, "2.0");
  assert.equal(card.config.update_multi, true);
  assert.equal(card.config.width_mode, "compact");
  assert.equal(card.header.template, "blue");
  assert.equal(card.header.text_tag_list[0].text.content, "2分36秒");
  const [commentary, steps, stats, button] = card.body.elements;
  assert.equal(commentary.text.content, running.commentary);
  assert.deepEqual(steps.columns[0].elements.map((row) => row.text.content),
    ["✓  读取配置", "▶  请求数据", "○  整理结果"]);
  assert.match(stats.text.content, /gpt-6.3-astra · Ultra/);
  assert.match(stats.text.content, /上下文占用 37% · 缓存命中 89%/);
  assert.equal(button.tag, "button");
  assert.deepEqual(button.behaviors, [
    { type: "callback", value: { action: "stop_codex_turn", token: running.stopToken } },
  ]);
});

test("only an active turn with a stop token exposes a callback", () => {
  for (const stopToken of [undefined, null, "", "  "]) {
    const card = buildProgressCard({ ...running, stopToken });
    assert.ok(!card.body.elements.some((element) => element.tag === "button"));
  }
  for (const [status, label] of Object.entries({
    preparing: "准备中", stopping: "正在停止", stopped: "已停止", delivering: "正在发送回复",
    completed: "已完成", interrupted: "任务中断", failed: "处理失败", delivery_failed: "回复发送失败",
  })) {
    const card = buildProgressCard({ ...running, status, response: "最终答案" });
    assert.ok(card.header.title.content.includes(label));
    assert.doesNotMatch(JSON.stringify(card), /single-turn|button|请求数据|核对服务端|最终答案/);
    if (status === "stopped") assert.match(JSON.stringify(card), /不会撤销/);
  }
});

test("invalid or absent measurements never appear as a real percentage", () => {
  for (const tokenUsage of [
    undefined, {}, { modelContextWindow: 0, last: { totalTokens: 11 } },
    { total: { inputTokens: 0, cachedInputTokens: 0 } },
    { modelContextWindow: 100, last: { totalTokens: 101 }, total: { inputTokens: 1, cachedInputTokens: -1 } },
  ]) {
    const card = buildProgressCard({ status: "preparing", elapsedMs: 3400, tokenUsage });
    assert.ok(card.body.elements.length);
    assert.doesNotMatch(JSON.stringify(card), /%|NaN|undefined|Infinity/);
    assert.equal(JSON.stringify(card).match(/3秒/g).length, 1);
  }
  const card = buildProgressCard({
    status: "running", elapsedMs: 3601000, tokenUsage: { total: { inputTokens: 20, cachedInputTokens: 0 } },
  });
  assert.match(JSON.stringify(card), /1小时0分1秒/);
  assert.match(JSON.stringify(card), /缓存命中 0%/);
});

test("long plans keep the current step visible without duplicating the commentary", () => {
  const plan = Array.from({ length: 8 }, (_, index) => ({
    status: index < 5 ? "completed" : index === 5 ? "inProgress" : "pending",
    step: `步骤${index}`,
  }));
  const card = buildProgressCard({ ...running, plan, commentary: "步骤5" });
  assert.deepEqual(JSON.stringify(card).match(/步骤\d/g), ["步骤4", "步骤5", "步骤6"]);
  const done = plan.map((entry) => ({ ...entry, status: "completed" }));
  assert.deepEqual(JSON.stringify(buildProgressCard({ ...running, plan: done })).match(/步骤\d/g),
    ["步骤5", "步骤6", "步骤7"]);
});

test("only bounded plain text from public fields reaches the card", () => {
  const card = buildProgressCard({
    ...running,
    prompt: "私人提示", command: "curl private", reasoning: "私有思考",
    commentary: '<at id="all">全体</at>正在读取[数据](https://private/page)\n```sh\ncurl private\n```' + "🌍".repeat(50000),
    plan: [
      { status: "inProgress", step: "Bearer my-secret" },
      { status: "pending", step: "API_KEY=my-secret" },
      { status: "completed", step: "运行 `game-cli invoke --params secret`" },
      { status: "unknown", step: "不可见" },
    ],
  });
  const json = JSON.stringify(card);
  assert.doesNotMatch(json, /私人提示|私有思考|private|https|全体|<at|game-cli|secret|不可见|markdown|lark_md/);
  assert.equal(card.body.elements[0].text.tag, "plain_text");
  assert.match(card.body.elements[0].text.content, /^正在读取数据.*…$/u);
  assert.equal(Array.from(card.body.elements[0].text.content).length, 104);
  assert.ok(Buffer.byteLength(json) < 4096);
});
