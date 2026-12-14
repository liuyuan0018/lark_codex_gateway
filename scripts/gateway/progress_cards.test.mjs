import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { replyIdempotencyKey } from "./outbound_idempotency.mjs";
import {
  CARD_ACTION, canShowProgress, createProgressCards, progressCardRequest,
} from "./progress_cards.mjs";

const event = {
  source: "message", chat_type: "group", ingress: "bot_event", sender_type: "user",
  chat_id: "oc_group", message_id: "om_original", event_id: "ev_one", sender_id: "ou_owner",
  group_thread_key: "om_root",
};
const chatIds = new Set([event.chat_id]);
const cardId = "om_card";
const title = card => card.header.title.content;
const button = card => card.body.elements.find(element => element.tag === "button");

function click(card) {
  return {
    header: { event_type: CARD_ACTION },
    event: {
      host: "im_message",
      operator: { open_id: event.sender_id },
      context: { open_chat_id: event.chat_id, open_message_id: cardId },
      action: { tag: "button", value: button(card).behaviors[0].value },
    },
  };
}

function fixture(send = async () => ({ message_id: cardId })) {
  const calls = [];
  const errors = [];
  const saved = new Map();
  const cards = createProgressCards({
    intervalMs: 10,
    async send(request) {
      calls.push(request);
      return send(request);
    },
    async persist(id, record) {
      if (record) saved.set(id, record);
      else saved.delete(id);
    },
    onError: stage => errors.push(stage),
  });
  return { calls, errors, saved, ...cards };
}

test("groups default on while direct chats and restricted groups require explicit IDs", () => {
  const options = { chatIds: new Set(), replyEnabled: true, needsApproval: () => false, mentionsBot: () => true };
  const direct = { ...event, chat_type: "p2p" };
  assert.ok(canShowProgress([event], options));
  assert.equal(canShowProgress([event], { ...options, allGroups: false }), false);
  assert.ok(canShowProgress([event], { ...options, allGroups: false, chatIds }));
  assert.equal(canShowProgress([direct], options), false);
  assert.ok(canShowProgress([direct], { ...options, chatIds }));
});

test("recovery updates unlisted group cards only when enabled", async () => {
  const f = fixture();
  const record = { chatId: "oc_new", chatType: "group", startedAt: Date.now() };
  const saved = { om_group: record, om_dm: { ...record, chatType: "p2p" } };
  await f.recover(saved, new Set(), false);
  assert.equal(f.calls.length, 0);
  await f.recover(saved, new Set());
  assert.deepEqual(f.calls.map(request => request.messageId), ["om_group"]);
});

test("cards require an enabled chat, direct bot request and a single authorized sender", () => {
  const options = { chatIds, replyEnabled: true, needsApproval: () => false, mentionsBot: () => true };
  assert.ok(canShowProgress([event, event], options));
  for (const change of [{ chat_id: "oc_else" }, { sender_id: "ou_other" }, { sender_type: "app" },
    { source: "doc_comment" }, { ingress: "user_poll" }, { ingress: "manual_retry" }]) {
    assert.equal(canShowProgress([event, { ...event, ...change }], options), false);
  }
  for (const change of [{ replyEnabled: false }, { needsApproval: () => true }, { mentionsBot: () => false }]) {
    assert.equal(canShowProgress([event], { ...options, ...change }), false);
  }
});

test("card POST and PATCH reuse bot identity and preserve group thread and separate reply uuid", () => {
  const card = { schema: "2.0", config: { update_multi: true } };
  const create = progressCardRequest({ event, card });
  const data = JSON.parse(create.input);
  assert.equal(data.reply_in_thread, true);
  assert.equal(data.msg_type, "interactive");
  assert.notEqual(data.uuid, replyIdempotencyKey(event, 0));
  assert.deepEqual(progressCardRequest({ event, card }), create);
  assert.deepEqual(create.args.slice(1, 5), ["POST", "/open-apis/im/v1/messages/om_original/reply", "--as", "bot"]);
  const patch = progressCardRequest({ messageId: cardId, card });
  assert.deepEqual(patch.args.slice(1, 5), ["PATCH", "/open-apis/im/v1/messages/om_card", "--as", "bot"]);
  assert.deepEqual(JSON.parse(patch.input), { content: JSON.stringify(card) });
  assert.throws(() => progressCardRequest({ messageId: "om_../reply", card }));
});

test("a fast turn never creates a card, even when delivery takes longer", async () => {
  const f = fixture();
  const task = f.begin(event);
  task.onProgress({ type: "started" });
  task.onProgress({ type: "ended" });
  task.delivering();
  await delay(22);
  await task.finish("completed");
  assert.equal(f.calls.length, 0);
});

test("coalesces updates, skips unchanged views, and closes the original message", async () => {
  const f = fixture();
  const task = f.begin(event);
  task.onProgress({ type: "started", interrupt: async () => true });
  task.onProgress({ type: "commentary", text: "old" });
  task.onProgress({ type: "commentary", text: "latest" });
  await delay(25);
  assert.equal(f.calls.length, 1);
  assert.match(JSON.stringify(f.calls[0].card), /latest/);
  assert.doesNotMatch(JSON.stringify([...f.saved]), /latest|stop_codex_turn/);
  task.onProgress({ type: "commentary", text: "latest" });
  await delay(20);
  assert.equal(f.calls.length, 1);
  task.onProgress({ type: "plan", plan: [{ step: "test", status: "inProgress" }] });
  await delay(20);
  assert.equal(f.calls[1].messageId, cardId);
  task.onProgress({ type: "ended" });
  task.delivering();
  await task.finish("completed");
  assert.equal(f.calls[2].messageId, cardId);
  assert.match(title(f.calls[2].card), /已完成/);
  assert.ok(!button(f.calls[2].card));
  assert.equal(f.saved.size, 0);
});

test("stop validates sender, chat, card and per-turn token and only interrupts once", async () => {
  const f = fixture();
  const task = f.begin(event);
  let stops = 0;
  task.onProgress({ type: "started", interrupt: async () => ++stops === 1 });
  await delay(22);
  const message = f.calls[0].card;
  for (const override of [{ operator: { open_id: "ou_other" } }, { context: { open_chat_id: "oc_other", open_message_id: cardId } },
    { context: { open_chat_id: event.chat_id, open_message_id: "om_other" } }, { host: "im_top_notice" },
    { action: { tag: "button", value: { action: "stop_codex_turn", token: "wrong" } } }]) {
    const raw = click(message);
    Object.assign(raw.event, override);
    assert.equal(await f.handleAction(raw), false);
  }
  assert.equal(stops, 0);
  assert.deepEqual(await Promise.all([f.handleAction(click(message)), f.handleAction(click(message))]), [true, false]);
  await delay(22);
  assert.match(title(f.calls.at(-1).card), /正在停止/);
  task.onProgress({ type: "ended" });
  await task.finish("stopped");
  assert.match(title(f.calls.at(-1).card), /已停止/);
  assert.equal(await f.handleAction(click(message)), false);
  assert.equal(stops, 1);
});

test("a rejected interrupt permits retry and invalidates the old callback", async () => {
  const f = fixture();
  const task = f.begin(event);
  let n = 0;
  task.onProgress({ type: "started", interrupt: async () => {
    if (!n++) throw new Error("RPC failed");
    return true;
  } });
  await delay(20);
  const old = click(f.calls[0].card);
  assert.equal(await f.handleAction(old), false);
  await delay(20);
  assert.equal(await f.handleAction(old), false);
  assert.equal(await f.handleAction(click(f.calls.at(-1).card)), true);
  task.onProgress({ type: "ended" });
  await task.finish("completed");
  assert.match(title(f.calls.at(-1).card), /已完成/);
});

test("completion during creation closes that same card and discards delayed progress", async () => {
  let release;
  const f = fixture(({ messageId }) => messageId ? {} : new Promise(resolve => { release = resolve; }));
  const task = f.begin(event);
  await delay(22);
  task.onProgress({ type: "started" });
  const done = task.finish("delivery_failed");
  release({ message_id: cardId });
  await done;
  await delay(22);
  assert.equal(f.calls.length, 2);
  assert.match(title(f.calls[1].card), /回复发送失败/);
  assert.equal(f.saved.size, 0);
});

test("a failed POST is isolated, and a failed final PATCH can recover after restart", async () => {
  const failed = fixture(async () => { throw new Error("offline"); });
  const first = failed.begin(event);
  await delay(20);
  await first.finish("completed");
  assert.deepEqual(failed.errors, ["create"]);
  const f = fixture(async ({ messageId }) => {
    if (messageId) throw new Error("offline");
    return { message_id: cardId };
  });
  const task = f.begin(event);
  await delay(20);
  await task.finish("failed");
  assert.equal(f.saved.get(cardId).status, "failed");
  const next = fixture();
  await next.recover({
    ...Object.fromEntries(f.saved),
    om_running: { chatId: event.chat_id, startedAt: Date.now() },
    om_removed: { chatId: "oc_removed", startedAt: Date.now() },
  }, chatIds);
  assert.deepEqual(next.calls.map(request => request.messageId), [cardId, "om_running"]);
  assert.match(title(next.calls[0].card), /处理失败/);
  assert.match(title(next.calls[1].card), /中断/);
});
