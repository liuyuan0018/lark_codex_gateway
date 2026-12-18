import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { createKeyedQueue } from "./keyed_queue.mjs";
import { createSessionCards } from "./session_cards.mjs";

const route = {
  chat_id: "oc_group", chat_type: "group", group_thread_key: "om_root",
  codex_thread_id: "thread-one", codex_route_type: "group_thread_assignment",
  sender_id: "ou_alice", sender_name: "小王",
};
const source = { ...route, content: "看一下入口", message_id: "om_source", event_id: "ev_source" };
const typed = (button, text, field = "reply_text") => ({
  name: button.name, form_value: { [field]: text },
});
const starter = { type: "started", threadId: route.codex_thread_id, turnId: "turn-one" };
const question = {
  ...starter, itemId: "question", isBlocking: true,
  questions: [{ id: "first", question: "先看哪一项？", options: [{ label: "范围" }, { label: "验证" }] }],
};

// Real renderer and per-session serialization, only the RPC and Feishu transports are fakes.
function fixture({ records = {}, resume, questionMs = 1500, enqueue, groupCardAdmin, recall, compactCardChatIds } = {}) {
  const queue = createKeyedQueue();
  const emitted = new EventEmitter();
  const f = {
    records, calls: [], errors: [], steers: [], resumed: [], queued: [], stops: 0,
    allowed: true, now: Date.UTC(2026, 11, 15, 6), nextId: Object.keys(records).length,
  };
  const cards = createSessionCards({
    groupCardAdmin, recall, compactCardChatIds,
    records: () => records, now: () => f.now, allowed: () => f.allowed,
    intervalMs: 0, questionMs, onError: stage => f.errors.push(stage),
    async save() {
      if (f.failSave) throw new Error("private save error");
      if (f.saveGate) await f.saveGate;
      f.snapshot = structuredClone(records);
    },
    async send({ messageId, card, event }) {
      if (f.failSend) throw new Error("private send error");
      const id = messageId || "om_card" + ++f.nextId;
      f.calls.push({ messageId, id, card, parent: event?.message_id });
      emitted.emit("patch");
      return { message_id: id };
    },
    enqueue(key, task) {
      f.queued.push(key);
      return (enqueue || queue.enqueue)(key, task);
    },
    async resume(event, run) {
      f.resumed.push(event);
      if (resume) return resume(event, run);
      run.onProgress({ ...starter, threadId: event.codex_thread_id, turnId: "idle-" + f.resumed.length });
      run.onProgress({ type: "ended" });
      return "接着处理了";
    },
  });
  let serial = 0;
  return Object.assign(f, cards, {
    async start(owner = route, events = [source], controls = {}, extras) {
      const run = cards.begin(events, owner, extras);
      run.onProgress({ ...starter, threadId: owner.codex_thread_id,
        steer: async text => { f.steers.push(text); return true; },
        interrupt: async () => { f.stops++; return true; }, ...controls });
      await settle();
      return run;
    },
    click(action, actor = route, id = "om_card1") {
      return {
        header: { event_type: "card.action.trigger", event_id: "click-" + ++serial },
        event: { host: "im_message", operator: { open_id: actor.sender_id },
          context: { open_message_id: id, open_chat_id: actor.chat_id }, action: { tag: "button", ...action } },
      };
    },
    button(label) {
      const flatten = node => [node, ...(node.elements ?? node.columns ?? []).flatMap(flatten)];
      const nodes = flatten(f.calls.at(-1).card.body);
      return nodes.find(node => node.tag === "button" && node.text.content === label);
    },
    text: () => JSON.stringify(f.calls.at(-1).card),
    nextPatch: () => once(emitted, "patch", { signal: AbortSignal.timeout(3000) }),
  });
}

test("More input checks card key, requester, length and event deduplication", async () => {
  const f = fixture();
  const run = await f.start({ ...route, chat_wide_card: true });
  const input = { tag: "input", value: { reply: f.records.om_card1.key }, input_value: "继续" };
  assert.equal(await f.handleAction(f.click({ ...input, value: { reply: "old" } })), false);
  assert.equal(await f.handleAction(f.click(input, { ...route, sender_id: "ou_other" })), false);
  assert.equal(await f.handleAction(f.click({ ...input, input_value: "字".repeat(301) })), false);
  const click = f.click(input);
  assert.equal(await f.handleAction(click), true);
  assert.equal(await f.handleAction(click), false);
  assert.deepEqual(f.steers, ["继续"]);
  await run.finish("completed", "完成");
});

test("group card admin uses their own identity without replacing the requester", async () => {
  const groupCardAdmin = { openId: "ou_admin", name: "管理员" };
  const admin = { ...route, sender_id: groupCardAdmin.openId };
  const f = fixture({ groupCardAdmin });
  const run = await f.start();
  const reply = typed(f.button("回复"), "继续");
  assert.equal(await f.handleAction(f.click(reply, { ...admin, chat_id: "oc_wrong" })), false);
  assert.equal(await f.handleAction(f.click(reply, admin)), true);
  assert.match(f.steers[0], /ou_admin.*"管理员"\n继续/);
  const answer = run.onUserInput(question, new AbortController().signal);
  await settle();
  assert.equal(await f.handleAction(f.click({name:f.button("范围").name}, admin)), true);
  await answer;
  assert.equal(f.records.om_card1.messages.at(-1).senderId, admin.sender_id);
  const value = f.button("停止任务").behaviors[0].value;
  assert.equal(await f.handleAction(f.click({value}, admin)), true);
  await run.finish("stopped");
  const click = f.click(reply, admin);
  assert.equal(await f.handleAction(click), true);
  assert.equal(await f.handleAction(click), false);
  assert.equal(f.resumed[0].sender_id, admin.sender_id);
  assert.equal(f.records.om_card1.route.sender_id, route.sender_id);
  assert.equal(await f.handleAction(f.click(reply)), true);
  const g = fixture({ groupCardAdmin });
  await g.start({ ...route, chat_type: "p2p" });
  assert.equal(await g.handleAction(g.click(typed(g.button("回复"), "继续"), admin)), false);
});

test("a reply during the final card write queues a new turn instead of steering a closed turn", async () => {
  const f = fixture();
  const run = await f.start();
  const patch = f.nextPatch();
  let release;
  f.saveGate = new Promise(resolve => { release = resolve; });
  const finished = run.finish("completed", "第一轮");
  await patch;
  const reply = f.handleAction(f.click(typed(f.button("回复"), "继续")));
  release();
  await finished;
  assert.equal(await reply, true);
  assert.equal(f.resumed.length, 1);
  assert.deepEqual(f.steers, []);
});

test("optional role labels share the title and remain literal across patches", async () => {
  const f = fixture();
  const run = await f.start(route, [source], {}, {
    title: "Example", participants: [{ role: "QA", name: "Lee", private: "omit-me" }],
  });
  await run.finish("completed", "done");
  for (const { card } of f.calls) {
    assert.equal(card.body.elements[0].text.content, "Example　QA Lee");
    assert.doesNotMatch(JSON.stringify(card), /omit-me/);
  }
});

test("a long chat answer stays complete on the same card without a text reply", async () => {
  const f = fixture();
  const run = await f.start();
  const answer = "结果".repeat(2600) + "结尾";
  assert.deepEqual(await run.deliver(answer, () => assert.fail("duplicate")), ["om_card1"]);
  assert.equal(f.calls.at(-1).messageId, "om_card1");
  const blocks = f.calls.at(-1).card.body.elements;
  assert.ok(blocks.some(el => el.text?.content.endsWith(answer)));
  assert.ok(!blocks.some(el => el.header?.title.content === "继续阅读"));
});

test("failed and oversized card deliveries fall back once and recovery shows only a notice", async () => {
  for (const fail of [true, false]) {
    const f = fixture();
    const run = await f.start();
    let calls = 0;
    f.failSend = fail;
    const answer = "原文".repeat(fail ? 1 : 3500);
    const ids = await run.deliver(answer, async () => { calls++; return ["om_text"]; });
    assert.deepEqual(ids, ["om_text"]);
    assert.equal(calls, 1);
    f.failSend = false;
    await f.recover();
    assert.match(f.text(), /完整回复已单独发送/);
    assert.doesNotMatch(f.text(), /原文/);
  }
});

test("live progress shows public updates and the active step only for this turn", async () => {
  const f = fixture();
  const run = await f.start();
  const patch = f.nextPatch();
  run.onProgress({ type: "commentary", text: "已核对 789 个配置，正在确认首次改动。" });
  run.onProgress({ type: "plan", plan: [
    { status: "completed", step: "之前的步骤" },
    { status: "inProgress", step: "对比两个版本" },
  ] });
  await patch;
  assert.match(f.text(), /第 2\/2 步.*对比两个版本.*789/);
  assert.doesNotMatch(f.text(), /之前的步骤/);
  assert.doesNotMatch(JSON.stringify(f.records), /对比两个版本|789 个配置/);
  for (const text of ["token=private", "读取 C:\\private\\log", "git log private"]) {
    const next = f.nextPatch();
    run.onProgress({ type: "activity", text: "动作" + text.length });
    run.onProgress({ type: "commentary", text });
    run.onProgress({ type: "plan", plan: [{ status: "inProgress", step: text }] });
    await next;
    assert.doesNotMatch(f.text(), /private|对比两个版本|789 个配置/);
  }
  run.onProgress({ type: "commentary", text: "临时说明" });
  await run.finish("completed", "完成");
  assert.doesNotMatch(f.text(), /临时说明/);
});

test("one card shows both speakers, updates in place, and isolates audiences and sessions", async () => {
  const f = fixture();
  const other = { ...route, sender_id: "ou_bob", sender_name: "小李", content: "顺便看列表" };
  const run = await f.start(other, [source, other]);
  const id = "om_card1";
  assert.ok(f.has(route) && f.owns(id));
  assert.match(f.text(), /小李.*顺便看列表.*小王.*看一下入口/);
  assert.match(f.text(), /Codex Session ID.*thread-one/);
  assert.equal(f.button("停止任务"), undefined);
  assert.equal(await run.onUserInput(question, new AbortController().signal), null);
  const next = f.nextPatch();
  run.onProgress({ type: "commentary", text: "private commentary" });
  run.onProgress({ type: "plan", plan: [{ status: "completed" }, { status: "inProgress", step: "private step" }] });
  await next;
  assert.match(f.text(), /第 2\/2 步/);
  assert.doesNotMatch(f.text(), /private/);
  run.onProgress({ type: "ended" });
  run.delivering();
  await run.finish("completed", "修好了");
  assert.match(f.text(), /本轮已完成.*修好了/);
  assert.equal(f.button("停止任务"), undefined);
  const another = await f.start(other, [{ ...other, content: "继续" }], { turnId: "turn-two" });
  assert.match(f.text(), /小李.*继续.*修好了/);
  assert.equal(await f.handleAction(f.click(typed(f.button("回复"), "不是当前发起人"))), false);
  assert.ok(f.calls.slice(1).every(call => call.messageId === id));
  await another.finish("completed");
  for (const change of [{ group_thread_key: "om_other" }, { chat_id: "oc_else" }, { codex_thread_id: "other" }]) {
    const owner = { ...route, ...change };
    assert.equal(f.has(owner), false);
    await (await f.start(owner, [{ ...source, ...owner, content: "新话题" }])).finish("completed");
    assert.doesNotMatch(f.text(), /修好了/);
  }
  assert.equal(Object.keys(f.records).length, 4);
});

test("move to the latest mention only after recording the replacement, keep history and reject old actions", async () => {
  const recalled = [];
  const f = fixture({ recall: async ({messageId}) => {
    assert.equal(f.snapshot.om_card2.id, "om_card2");
    recalled.push(messageId);
  }});
  await (await f.start(route, [source], {}, {mention:source})).finish("completed", "旧答案");
  const stale = f.click(typed(f.button("回复"), "旧操作"));
  const mention = {...source, message_id:"om_new", event_id:"ev_new", content:"新问题"};
  const follow = {...source, message_id:"om_follow", content:"补充"};
  const run = await f.start(route, [mention, follow], {}, {mention});
  await run.finish("completed", "新答案");
  assert.deepEqual(f.calls.filter(c=>!c.messageId).map(c=>c.parent), ["om_source","om_new"]);
  assert.deepEqual(recalled, ["om_card1"]);
  assert.match(f.text(), /新答案.*旧答案/);
  assert.equal(await f.handleAction(stale), false);
  assert.equal(await f.handleAction(f.click(typed(f.button("回复"), "继续"),route,"om_card2")), true);
  await (await f.start(route,[follow])).finish("completed");
  assert.deepEqual(Object.keys(f.records), ["om_card2"]);
  assert.equal(f.calls.filter(c=>!c.messageId).length, 2);
});

test("standalone group cards keep earlier results read-only even when thread recalls are enabled", async () => {
  const recalled = [];
  const f = fixture({ recall: async ({ messageId }) => recalled.push(messageId) });
  const group = { ...route, chat_wide_card: true, group_thread_key: "" };
  await (await f.start(group, [source], {}, { mention: source })).finish("completed", "旧答案");
  const stale = f.click({ tag: "input", value: { reply: f.records.om_card1.key }, input_value: "继续" });
  const mention = { ...source, message_id: "om_next", event_id: "ev_next", content: "新问题" };
  await (await f.start(group, [mention], {}, { mention })).finish("completed", "新答案");
  assert.deepEqual(recalled, []);
  const old = f.calls.filter(c => c.id === "om_card1").at(-1);
  assert.equal(old.messageId, "om_card1");
  assert.match(JSON.stringify(old.card), /旧答案/);
  assert.doesNotMatch(JSON.stringify(old.card), /"input"|新答案|请在最新/);
  assert.equal(await f.handleAction(stale), false);
  assert.deepEqual(Object.keys(f.records), ["om_card2"]);
  assert.match(f.text(), /新答案/);
  assert.match(f.text(), /"input"/);
});

test("compact threads keep separate histories and leave replaced results read-only", async () => {
  const recalled = [];
  const f = fixture({ compactCardChatIds: new Set([route.chat_id]), recall: async x => recalled.push(x) });
  await (await f.start(route, [source], {}, { mention: source })).finish("completed", "第一条");
  const other = { ...route, group_thread_key: "om_other" };
  await (await f.start(other, [{ ...source, ...other, content: "另一个讨论" }])).finish("completed", "第二条");
  assert.doesNotMatch(f.text(), /第一条/);
  const mention = { ...source, message_id: "om_next", event_id: "ev_next" };
  await (await f.start(route, [mention], {}, { mention })).finish("completed", "第三条");
  assert.deepEqual(recalled, []);
  assert.deepEqual(Object.keys(f.records), ["om_card2", "om_card3"]);
  assert.doesNotMatch(JSON.stringify(f.calls.filter(c => c.id === "om_card1").at(-1).card), /"input"/);
  assert.match(f.text(), /第一条/);
  assert.doesNotMatch(f.text(), /第二条/);
});

test("failed replacement keeps the original, failed recall removes its input only", async () => {
  const f = fixture({ recall: async () => { throw Error("expired"); } });
  await (await f.start()).finish("completed", "旧答案");
  const mention = {...source, message_id:"om_new", event_id:"ev_new"};
  f.failSend = true;
  await (await f.start(route,[mention],{}, {mention})).finish("completed");
  assert.ok(f.owns("om_card1") && !f.records.om_card1.retired);
  assert.ok(!f.errors.includes("recall"));
  f.failSend = false;
  await (await f.start(route,[mention],{}, {mention})).finish("completed");
  assert.ok(f.errors.includes("recall"));
  const old = JSON.stringify(f.calls.filter(c=>c.id==="om_card1").at(-1).card);
  assert.match(old, /旧答案/);
  assert.doesNotMatch(old, /reply_text/);
  assert.equal(f.owns("om_card1"),false);
});

test("direct chat replies with a native thread ID still update the original card", async () => {
  const f = fixture();
  const dm = { ...route, chat_type: "p2p", chat_id: "oc_dm", group_thread_key: "" };
  await (await f.start(dm, [{ ...source, ...dm }])).finish("completed", "第一轮");
  const follow = { ...dm, native_thread_id: "omt_followup" };
  await (await f.start(follow, [{ ...source, ...follow, content: "继续" }])).finish("completed");
  assert.equal(Object.keys(f.records).length, 1);
  assert.match(f.text(), /继续.*第一轮/);
});

test("a running reply steers once, a terminal reply resumes the same session even after restart", async () => {
  const f = fixture();
  const run = await f.start();
  const reply = f.button("回复");
  const click = f.click(typed(reply, "  一起改  "));
  assert.deepEqual(await Promise.all([f.handleAction(click), f.handleAction(click)]), [true, false]);
  assert.deepEqual(f.steers, ["一起改"]);
  assert.deepEqual(f.queued, []);
  run.onProgress({ type: "ended" });
  await run.finish("completed", "已处理");
  const idle = f.click(typed(reply, "再试一次"));
  const restarted = fixture({ records: f.snapshot });
  await restarted.recover();
  assert.equal(await restarted.handleAction(click), false);
  assert.equal(await restarted.handleAction(idle), true);
  assert.equal(await restarted.handleAction(idle), false);
  assert.deepEqual(restarted.queued, [route.codex_thread_id]);
  assert.deepEqual(restarted.resumed, [{ ...route, event_id: idle.header.event_id,
    content: "再试一次", from_session_card: true }]);
  assert.ok(restarted.calls.every(call => call.messageId === "om_card1"));
  assert.deepEqual(restarted.records.om_card1.messages.map(m => m.text),
    ["看一下入口", "一起改", "已处理", "再试一次", "接着处理了"]);
});

test("late steer acknowledgement is recorded before the final response, failed steer is never replayed", async () => {
  const f = fixture();
  let acknowledge;
  const pending = new Promise(resolve => { acknowledge = resolve; });
  const run = await f.start(route, [source], { steer: async text => text === "收到" && pending });
  const reply = f.button("回复");
  assert.equal(await f.handleAction(f.click(typed(reply, "拒绝"))), false);
  const click = f.handleAction(f.click(typed(reply, "收到")));
  await settle();
  run.onProgress({ type: "ended" });
  const finished = run.finish("completed", "已回复");
  acknowledge(true);
  assert.equal(await click, true);
  await finished;
  assert.match(f.text(), /已回复.*收到/);
  assert.doesNotMatch(f.text(), /拒绝/);
  assert.deepEqual(f.resumed, []);
});

test("answers match only current question and use server option labels, never ordinary chat", async () => {
  const f = fixture();
  const run = await f.start();
  const controller = new AbortController();
  const outcome = run.onUserInput({ ...question, questions: [...question.questions,
    { id: "second", question: "还有什么？" }] }, controller.signal);
  await settle();
  assert.match(f.text(), /等你回答.*先看哪一项/);
  assert.doesNotMatch(JSON.stringify(f.snapshot), /先看哪一项/);
  const pick = f.button("验证");
  assert.equal(await f.handleAction(f.click({ name: pick.name + "9" })), false);
  assert.equal(await f.handleAction(f.click(typed(pick, "篡改", "answer_text"))), true);
  await settle();
  assert.match(f.text(), /还有什么/);
  assert.equal(await f.handleAction(f.click({ name: pick.name })), false);
  const free = f.button("回答");
  assert.equal(await f.handleAction(f.click(typed(free, "  ", "answer_text"))), false);
  assert.equal(await f.handleAction(f.click(typed(free, "列表", "answer_text"))), true);
  assert.deepEqual({ ...await outcome }, { first: ["验证"], second: ["列表"] });
  await settle();
  assert.equal(f.button("回答"), undefined);
  assert.deepEqual(f.steers, []);
  assert.deepEqual(f.resumed, []);
  assert.doesNotMatch(f.text(), /篡改/);
  await run.finish("completed");
});

test("cancelled, secret, stale and timed-out questions cannot turn into messages", async () => {
  const f = fixture();
  const run = await f.start();
  const controller = new AbortController();
  for (const change of [{ threadId: "else" }, { turnId: "else" }, { questions: [{ isSecret: true }] }]) {
    assert.equal(await run.onUserInput({ ...question, ...change }, controller.signal), null);
  }
  const result = run.onUserInput({ ...question, isBlocking: false }, controller.signal);
  await settle();
  const pick = f.button("范围");
  run.onProgress({ type: "activity", text: "正在查阅文件" });
  controller.abort();
  assert.equal(await result, null);
  await settle();
  assert.equal(f.button("范围"), undefined);
  assert.match(f.text(), /正在查阅文件/);
  assert.equal(await f.handleAction(f.click({ name: pick.name })), false);
  const pending = run.onUserInput(question, new AbortController().signal);
  await settle();
  run.onProgress({ type: "ended" });
  await run.finish("interrupted");
  assert.equal(await pending, null);
  assert.equal(await f.handleAction(f.click({ name: pick.name })), false);
  assert.deepEqual(f.resumed, []);
  const g = fixture({ questionMs: 1 });
  const timed = await g.start();
  assert.equal(await timed.onUserInput(question, new AbortController().signal), null);
  await settle();
  assert.equal(g.button("范围"), undefined);
  await timed.finish("completed");
});

test("stop is scoped to this turn and initiator, with a new token after failed interrupt", async () => {
  const f = fixture();
  const run = await f.start(route, [source], { interrupt: async () => ++f.stops > 1 });
  const value = f.button("停止任务").behaviors[0].value;
  assert.ok(!JSON.stringify(f.snapshot).includes(value.token));
  assert.equal(await f.handleAction(f.click({ value }, { ...route, sender_id: "ou_other" })), false);
  assert.equal(await f.handleAction(f.click({ value: { ...value, token: "wrong" } })), false);
  assert.equal(await f.handleAction(f.click({ value })), false);
  await settle();
  const next = f.button("停止任务").behaviors[0].value;
  assert.notEqual(next.token, value.token);
  assert.equal(await f.handleAction(f.click({ value })), false);
  assert.deepEqual(await Promise.all([f.handleAction(f.click({ value: next })),
    f.handleAction(f.click({ value: next }))]), [true, false]);
  assert.equal(f.stops, 2);
  await run.finish("stopped");
  assert.equal(f.button("停止任务"), undefined);
  const later = await f.start(route, [source], { turnId: "later" });
  assert.equal(await f.handleAction(f.click({ value: next })), false);
  assert.equal(f.stops, 2);
  await later.finish("completed");
});

test("two distinct idle replies serialize on the same session and reuse the same card", async () => {
  const f = fixture();
  await (await f.start()).finish("completed");
  const reply = f.button("回复");
  const responses = await Promise.all(["第一条", "第二条"].map(text => f.handleAction(f.click(typed(reply, text)))));
  assert.deepEqual(responses, [true, true]);
  assert.deepEqual(f.queued, [route.codex_thread_id, route.codex_thread_id]);
  assert.deepEqual(f.resumed.map(e => e.content), ["第一条", "第二条"]);
  assert.equal(f.calls.filter(c => !c.messageId).length, 1);
});

test("bad actors, forged form names, invalid text and revoked access fail closed", async () => {
  const f = fixture();
  const run = await f.start();
  const reply = f.button("回复");
  const valid = typed(reply, "hello");
  const wrongHost = f.click(valid);
  wrongHost.event.host = "im_top_notice";
  const missingEvent = f.click(valid);
  delete missingEvent.header.event_id;
  const noOperator = f.click(valid);
  delete noOperator.event.operator;
  for (const click of [null, wrongHost, missingEvent, noOperator,
    f.click(valid, { ...route, sender_id: "ou_other" }),
    f.click(valid, { ...route, chat_id: "oc_else" }),
    f.click(valid, route, "om_other"),
    f.click({ ...valid, tag: "input" }),
    f.click({ ...valid, name: "reply_other" }),
    f.click({ ...valid, name: 999 }),
    ...[null, " ", [], "😄".repeat(301)].map(text => f.click(typed(reply, text))),
  ]) assert.equal(await f.handleAction(click), false);
  f.allowed = false;
  assert.equal(await f.handleAction(f.click(valid)), false);
  assert.deepEqual(f.steers, []);
  assert.deepEqual(f.resumed, []);
  f.allowed = true;
  const markup = "<at id=all></at>";
  assert.equal(await f.handleAction(f.click(typed(reply, markup))), true);
  await run.finish("completed");
  const body = f.calls.at(-1).card.body.elements;
  assert.ok(body.some(node => node.text?.tag === "plain_text" && node.text.content.endsWith(markup)));
});

test("a revoked or expired binding is checked again when an idle reply reaches the queue", async () => {
  for (const reason of ["revoked", "expired", "replaced"]) {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const f = fixture({ enqueue: (_, task) => gate.then(task) });
    await (await f.start()).finish("completed");
    const pending = f.handleAction(f.click(typed(f.button("回复"), "停一下")));
    await settle();
    assert.equal(f.queued.length, 1);
    if (reason === "revoked") f.allowed = false;
    if (reason === "expired") f.now += 14 * 86400000;
    if (reason === "replaced") f.records.om_card1 = structuredClone(f.records.om_card1);
    release();
    assert.equal(await pending, false);
    assert.deepEqual(f.resumed, []);
  }
});

test("an idle reply cannot inherit a different sender while its event ID is being saved", async () => {
  const f = fixture();
  await (await f.start()).finish("completed");
  let release;
  f.saveGate = new Promise(resolve => { release = resolve; });
  const pending = f.handleAction(f.click(typed(f.button("回复"), "来自小王")));
  await settle();
  f.saveGate = null;
  const other = { ...route, sender_id: "ou_bob", sender_name: "小李" };
  const next = await f.start(other, [{ ...other, content: "小李的请求" }], { turnId: "turn-two" });
  await next.finish("completed");
  release();
  assert.equal(await pending, false);
  assert.deepEqual(f.resumed, []);
  assert.deepEqual(f.steers, []);
});

test("restart marks open work interrupted once and repairs failed final updates without replay", async () => {
  const f = fixture();
  const run = await f.start();
  const copy = fixture({ records: f.snapshot });
  await copy.recover();
  assert.match(copy.text(), /本轮已中断/);
  assert.equal(copy.button("停止任务"), undefined);
  await copy.recover();
  assert.equal(copy.calls.length, 1);
  assert.deepEqual(copy.resumed, []);
  f.failSend = true;
  await run.finish("completed", "结果保留");
  assert.deepEqual(f.errors, ["update"]);
  assert.equal(f.snapshot.om_card1.dirty, true);
  const recovered = fixture({ records: f.snapshot });
  await recovered.recover();
  assert.match(recovered.text(), /本轮已完成.*结果保留/);
  await recovered.recover();
  assert.equal(recovered.calls.length, 1);
  assert.deepEqual(recovered.resumed, []);
  recovered.now += 14 * 86400000;
  await recovered.recover();
  assert.equal(recovered.has(route), false);
  assert.equal(recovered.owns("om_card1"), false);
});

test("save or resume failure never executes a duplicate request or exposes exceptions", async () => {
  const f = fixture({ resume: async () => { throw new Error("private exception"); } });
  const run = await f.start();
  const reply = f.button("回复");
  f.failSave = true;
  assert.equal(await f.handleAction(f.click(typed(reply, "保存失败"))), false);
  assert.deepEqual(f.steers, []);
  f.failSave = false;
  await run.finish("completed");
  const click = f.click(typed(reply, "恢复失败"));
  assert.equal(await f.handleAction(click), false);
  assert.equal(await f.handleAction(click), false);
  assert.equal(f.resumed.length, 1);
  assert.deepEqual(f.errors, ["persist", "resume"]);
  assert.match(f.text(), /本轮失败/);
  assert.doesNotMatch(f.text(), /private/);
});
