import assert from "node:assert/strict";
import test from "node:test";

import { buildSessionCard } from "./session_card_view.mjs";

// Example session with a reusable LAN review snapshot and a pending Codex question.
const key = "demo-card";
const threadId = "01234567-89ab-cdef-0123-456789abcdef";
const diffUrl = "http://10.0.0.7:57248/diff/cl/123/pending/?left=base&right=abc&path=demo.xlsx";
const example = {
  key, threadId, diffUrl, status: "running", activity: "正在查阅文件", time: "14:15",
  title: "小地图图标", summary: "地图、列表和详情已同步。",
  messages: Array.from({ length: 8 }, (_, i) => ({
    author: i % 2 ? "Codex" : "阿星", text: "讨论 " + i, time: "14:0" + i,
  })),
};
const question = {
  key: "demo-question", question: "要先看哪一项？", isOther: true, isBlocking: true,
  options: [{ label: "改动范围", description: "列出涉及的页面" }, { label: "验证结果" }],
};

function children(node) {
  return [node, ...(node.columns || []).flatMap(children), ...(node.elements || []).flatMap(children)];
}

test("full-width layout keeps the latest attributed message visible, older ones folded, and one reply action", () => {
  const card = buildSessionCard(example);
  assert.equal(card.schema, "2.0");
  assert.equal(card.config.width_mode, "fill");
  assert.equal(card.config.update_multi, true);
  assert.equal(card.config.enable_forward, false);
  const [head, status, summary] = card.body.elements;
  assert.equal(head.columns[0].elements[0].text.content, example.title);
  assert.equal(status.columns[0].elements[0].text.content, "●  运行中 · 正在查阅文件");
  assert.equal(status.columns[1].elements[0].text.content, "14:15");
  assert.equal(summary.text.content, example.summary);
  assert.equal(card.body.elements.at(-1).text.content, "Codex Session ID　" + threadId);
  const folded = card.body.elements.find((el) => el.tag === "collapsible_panel");
  assert.equal(folded.expanded, false);
  assert.match(folded.header.title.content, /7 条/);
  for (const [i, message] of example.messages.entries()) {
    const fields = i < 7 ? folded.elements : card.body.elements;
    const expected = "<font color='grey'>" + message.author + "　" + message.time + "</font>　" + message.text;
    assert.ok(fields.some(el => el.content === expected));
    if (i < 7) assert.equal(folded.elements[6 - i].content, expected);
  }
  const [reply] = card.body.elements.filter((el) => el.tag === "form");
  assert.equal(reply.name, "discussion_" + key);
  const [row] = reply.elements;
  assert.equal(row.tag, "column_set");
  const [input, button] = row.columns.map(col => col.elements[0]);
  assert.equal(input.input_type, "text");
  assert.equal(input.rows, undefined);
  assert.equal(input.name, "reply_text");
  assert.equal(input.required, true);
  assert.equal(input.max_length, 300);
  assert.equal(button.name, "reply_" + key);
  assert.equal(button.form_action_type, "submit");
  assert.deepEqual(children(card.body).filter((el) => el.tag === "button"), [button]);
});

test("a long final answer remains intact behind a single-line preview", () => {
  const answer = "Summary\n" + "x".repeat(5992);
  const card = buildSessionCard({ key, status: "completed", messages: [{ author: "Codex", text: answer }] });
  const panel = card.body.elements.find(el => el.tag === "collapsible_panel");
  assert.equal(panel.expanded, false);
  const preview = card.body.elements[card.body.elements.indexOf(panel) - 1];
  assert.equal(preview.content, "<font color='grey'>Codex</font>　Summary");
  assert.equal(panel.header.title.content, "继续阅读");
  assert.equal(panel.elements[0].content, answer.slice(8));
});

test("newest first, compact prose and inline code preserve the journal and same-minute ordering", () => {
  const messages = ["first", "second", "**结果**\n\n    `a_b()`\n\n" + "尾".repeat(130)]
    .map(text => ({ author: "A", time: "12:34", text }));
  const card = buildSessionCard({ key, messages });
  const [latest, rest, history] = card.body.elements.slice(2);
  assert.ok(latest.content.endsWith("**结果**"));
  assert.equal(rest.elements[0].content, "    `a_b()`\n" + "尾".repeat(130));
  assert.ok(history.elements[0].content.endsWith("second"));
  assert.ok(history.elements[1].content.endsWith("first"));
  assert.equal(messages[0].text, "first");
  assert.match(messages[2].text, /\n\n/);
});

test("all clients open the same pinned private LAN URL, unsafe or loopback hosts are omitted", () => {
  for (const host of ["10.1.2.3", "172.16.0.5", "172.31.0.4", "192.168.0.10"]) {
    const link = diffUrl.replace("10.0.0.7", host);
    const head = buildSessionCard({ ...example, diffUrl: link }).body.elements[0];
    const [open] = head.columns[1].elements[0].behaviors;
    assert.equal(open.type, "open_url");
    for (const field of ["default_url", "pc_url", "ios_url", "android_url"]) assert.equal(open[field], link);
  }
  for (const bad of ["localhost", "127.0.0.1", "0.0.0.0", "2130706433", "[::1]", "10.0.0.7.invalid",
    "10.0.0.7@127.0.0.1", "demo@192.168.0.1", "172.32.0.1", "172.15.0.1", "192.169.0.1"]) {
    const card = buildSessionCard({ ...example, diffUrl: diffUrl.replace("10.0.0.7", bad) });
    assert.doesNotMatch(JSON.stringify(card), /open_url|查看改动/);
  }
  for (const invalid of [null, "", "javascript:alert(0)", "http://10.0.0.1/unrelated", "https://["]) {
    assert.doesNotMatch(JSON.stringify(buildSessionCard({ key, diffUrl: invalid })), /open_url/);
  }
});

test("status and stop action come only from this running turn, without leaking plan text or usage", () => {
  const view = {
    ...example, stopToken: "turn-secret", model: "private-model", tokenUsage: { token: 12345 },
    prompt: "private prompt", reasoning: "private reason", commentary: "private commentary",
    plan: ["completed", "inProgress", "pending"].map((status) => ({ status, step: "private command" })),
  };
  const running = buildSessionCard(view);
  assert.match(JSON.stringify(running), /第 2\/3 步/);
  assert.doesNotMatch(JSON.stringify(running), /private|12345\}|tokenUsage|正在查阅文件/);
  const stop = running.body.elements.find((el) => el.tag === "button");
  assert.equal(stop.size, "small");
  assert.deepEqual(stop.behaviors, [{ type: "callback", value: { action: "stop_codex_turn", token: "turn-secret" } }]);
  for (const status of ["idle", "preparing", "stopping", "stopped", "completed", "failed", "interrupted",
    "delivering", "delivery_failed", "toString"]) {
    const card = buildSessionCard({ ...view, status });
    assert.doesNotMatch(JSON.stringify(card), /turn-secret|stop_codex_turn|查阅文件|第 2\/3 步/);
    assert.ok(card.body.elements.some((el) => el.name === "discussion_" + key));
  }
});

test("Codex questions have separate named submits, an optional custom answer and no confirmation dialog", () => {
  const card = buildSessionCard({ ...example, question });
  assert.match(JSON.stringify(card), /等你回答/);
  const [ask, reply] = card.body.elements.filter((el) => el.tag === "form");
  assert.equal(ask.name, "question_" + question.key);
  assert.equal(reply.name, "discussion_" + key);
  const buttons = ask.elements.filter((el) => el.tag === "button");
  assert.deepEqual(buttons.map((el) => el.name), ["0", "1", "text"].map((id) => "ask_" + question.key + "_" + id));
  assert.equal(ask.elements.find((el) => el.name === "answer_text").required, false);
  assert.match(JSON.stringify(ask), /列出涉及的页面/);
  for (const button of buttons) {
    assert.equal(button.form_action_type, "submit");
    assert.equal(button.behaviors, undefined);
    assert.equal(button.confirm, undefined);
  }
  const choiceOnly = buildSessionCard({ ...example, question: { ...question, isOther: false, isBlocking: false } });
  assert.doesNotMatch(JSON.stringify(choiceOnly), /answer_text|等你回答/);
  const open = buildSessionCard({ ...example, question: { ...question, options: [] } });
  assert.equal(children(open.body).find((el) => el.name === "answer_text").required, true);
  assert.throws(() => buildSessionCard({ ...example, question: { ...question, options: [{ label: "x".repeat(101) }] } }));
});

test("only validated open IDs enter person markup, distinct senders with the same name remain distinguishable", () => {
  const injection = "<at id='all'>x</at> [click](https://external)";
  const messages = [
    { author: "小叶", senderId: "ou_user111111", text: "hello" },
    { author: "小叶", senderId: "ou_user222222", text: "hi" },
    { senderId: "ou_user333333", text: injection, time: "12:35" },
    { senderId: "ou_bad' show_avatar=true", text: "body", time: injection },
    { author: injection, text: injection },
  ];
  const card = buildSessionCard({ key, title: injection, messages });
  const elements = children(card.body);
  const rich = elements.filter((el) => el.tag === "markdown");
  const people = rich.filter(el => el.content.includes("<person"));
  assert.equal(people.length, 1);
  for (const el of rich) assert.doesNotMatch(el.content, /<at|https:/);
  assert.match(people[0].content, /<person id='ou_user333333' show_name=true show_avatar=false>/);
  assert.match(people[0].content, /333333　12:35/);
  for (const suffix of ["111111", "222222"]) assert.ok(rich.some(el => el.content.includes("小叶　· " + suffix + "</font>")));
  assert.equal(elements.filter(el => el.text?.tag === "plain_text").reduce((n, el) => n + el.text.content.split(injection).length - 1, 0), 4);
});

test("Codex links stay clickable in previews, folded answers and history", () => {
  const link = "[服务端异常筛选网页](http://10.0.0.7:18761/atom/a_b/?day=14&count=3#server)";
  const old = "[历史](https://example.org/path)";
  const messages = [
    { author: "Codex", text: old },
    { author: "Codex", text: "已更新" + link + "，默认显示 **14 日**。\n" + "字".repeat(115) + old },
  ];
  const card = buildSessionCard({ key, status: "completed", messages });
  const rich = children(card.body).filter(el => el.tag === "markdown").map(el => el.content);
  assert.ok(rich[0].includes(link) && rich[0].includes("**14 日**"));
  assert.equal(rich.filter(s => s.includes(old)).length, 2);
  messages[1].text = "字".repeat(115) + link;
  const split = children(buildSessionCard({ key, messages }).body);
  assert.ok(split.some(el => el.tag === "markdown" && el.content.includes(link)));
});

test("member links, credentials, markup and unsafe schemes never become active links", () => {
  for (const [senderId, text] of [
    ["ou_member", "[外链](https://example.org)"],
    ["", "[外链](https://user:pass@example.org)"],
    ["", "[外链](javascript:alert(1))"],
    ["", "<at id=all></at>[外链](http://example.org)"],
    ["", "[外链](http://wrong:port/)"],
  ]) {
    const card = buildSessionCard({ key, messages: [{ author: "Codex", senderId, text }] });
    for (const el of children(card.body).filter(el => el.tag === "markdown")) {
      assert.doesNotMatch(el.content, /\]\(|<at/);
    }
  }
});

test("same-name senders sharing an ID suffix stay distinct within a conversation", () => {
  const messages = ["ou_a123456", "ou_b123456", "ou_a123456"].map((senderId) => ({
    senderId, author: "小叶", text: "请再核对一下。",
  }));
  const labels = children(buildSessionCard({ key, messages }).body)
    .map(el => el.content).filter(label => label?.includes("小叶"));
  assert.equal(labels.length, 3);
  assert.notEqual(labels[0], labels[1]);
  assert.equal(labels[0], labels[2]);
});

test("bounded messages fit the actual serialized UTF-8 budget without dropping controls or splitting emoji", () => {
  const long = "🔍".repeat(50000);
  const card = buildSessionCard({
    ...example, question, stopToken: "turn", summary: long,
    messages: Array.from({ length: 200 }, () => ({ author: long, text: long })),
  });
  const json = JSON.stringify(card);
  assert.ok(Buffer.byteLength(json) <= 30000);
  assert.doesNotMatch(json, /\\ud[89ab][a-f0-9]{2}/i);
  assert.match(json, /…/);
  assert.match(json, /stop_codex_turn/);
  assert.equal(card.body.elements.filter((el) => el.tag === "form").length, 2);
  assert.throws(() => buildSessionCard({ ...example, stopToken: "x".repeat(31000) }), /30 KB/);
});
