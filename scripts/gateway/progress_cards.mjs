import { randomUUID } from "node:crypto";
import { replyIdempotencyKey } from "./outbound_idempotency.mjs";
import { buildProgressCard } from "./progress_card_view.mjs";

export const CARD_ACTION = "card.action.trigger";
const CARD_ID = /^om_[A-Za-z0-9]+$/;
const TERMINAL = new Set(["completed", "failed", "stopped", "delivery_failed", "interrupted"]);

// One card represents one accepted batch. A batch with multiple senders has no
// single owner who can safely stop the whole turn.
export function canShowProgress(events, { chatIds, allGroups = true, replyEnabled, needsApproval, mentionsBot }) {
  const owner = events[0];
  return Boolean(replyEnabled && owner?.chat_id &&
    ((allGroups && owner.chat_type === "group") || chatIds.has(owner.chat_id)) &&
    events.every(event => event.source === "message" && event.ingress === "bot_event" &&
      event.chat_id === owner.chat_id && event.sender_id === owner.sender_id &&
      event.sender_type === "user" && /^ou_[A-Za-z0-9]+$/.test(event.sender_id) &&
      !needsApproval(event) && (event.chat_type === "p2p" || mentionsBot(event))));
}

export function progressCardRequest({ event, messageId, card }) {
  const create = !messageId;
  const id = create ? event.message_id : messageId;
  if (!CARD_ID.test(id)) throw new Error("Invalid card message id");
  const body = { content: JSON.stringify(card) };
  if (create) {
    body.msg_type = "interactive";
    body.uuid = replyIdempotencyKey(event, "progress-card");
    if (event.chat_wide_card && event.chat_type === "group") {
      if (!/^oc_[a-zA-Z0-9_-]+$/.test(event.chat_id)) throw new Error("Invalid group id");
      body.receive_id = event.chat_id;
      return {
        args: ["api", "POST", "/open-apis/im/v1/messages", "--params", '{"receive_id_type":"chat_id"}',
          "--as", "bot", "--data", "-", "--format", "json"],
        input: JSON.stringify(body),
      };
    }
    if (event.group_thread_key) body.reply_in_thread = true;
  }
  return {
    args: ["api", create ? "POST" : "PATCH",
      "/open-apis/im/v1/messages/" + id + (create ? "/reply" : ""),
      "--as", "bot", "--data", "-", "--format", "json"],
    input: JSON.stringify(body),
  };
}

export function createProgressCards({
  send, persist, onError, intervalMs = 3000, now = Date.now,
}) {
  const active = new Map();

  async function save(messageId, record) {
    try {
      await persist(messageId, record);
    } catch (error) {
      onError("persist", error);
    }
  }

  async function closeCard(messageId, record, view) {
    try {
      await send({ messageId, card: buildProgressCard(view) });
      await save(messageId, null);
    } catch (error) {
      onError("close", error);
      // Preserve the actual outcome for a later refresh, never replay the task.
      await save(messageId, { ...record, status: view.status, elapsedMs: view.elapsedMs });
    }
  }

  async function recover(saved, chatIds, allGroups = true) {
    for (const [messageId, record] of Object.entries(saved)) {
      if (!CARD_ID.test(messageId) || !record?.chatId ||
          (!(allGroups && record.chatType === "group") && !chatIds.has(record.chatId)) ||
          !Number.isFinite(record?.startedAt) || now() - record.startedAt > 14 * 86400000) {
        await save(messageId, null);
        continue;
      }
      await closeCard(messageId, record, {
        status: TERMINAL.has(record.status) ? record.status : "interrupted",
        elapsedMs: record.elapsedMs,
      });
    }
  }

  async function handleAction(raw) {
    if (raw?.header?.event_type !== CARD_ACTION) return false;
    const { action, operator, context, host } = raw.event || {};
    const item = active.get(context?.open_message_id);
    if (!item || (host && host !== "im_message") || action?.tag !== "button" ||
        action.value?.action !== "stop_codex_turn" ||
        context.open_chat_id !== item.chatId || operator?.open_id !== item.senderId) return false;
    return item.stop(action.value.token);
  }

  function begin(event, settings) {
    const record = { chatId: event.chat_id, chatType: event.chat_type, startedAt: now() };
    let view = { status: "preparing", ...settings };
    let interrupt;
    let messageId;
    let lastSent;
    let closed = false;
    let ended = false;
    let pending;
    let dueAt = record.startedAt + intervalMs;
    let timer;

    const elapsedMs = () => Math.max(0, now() - record.startedAt);

    // Keep at most one CLI request in flight. While it runs, overwrite the
    // pending view instead of queueing one update for every token event.
    function schedule() {
      if (closed || ended || timer || pending || view === lastSent) return;
      timer = setTimeout(() => {
        timer = null;
        const snapshot = view;
        dueAt = now() + intervalMs;
        pending = publish(snapshot).catch(error => {
          if (!messageId) closed = true;
          onError(messageId ? "update" : "create", error);
        }).finally(() => {
          lastSent = snapshot;
          pending = null;
          schedule();
        });
      }, Math.max(0, dueAt - now()));
    }

    async function publish(snapshot) {
      const card = buildProgressCard({ ...snapshot, elapsedMs: elapsedMs() });
      const result = await send({ event, messageId, card });
      if (!messageId) {
        if (!CARD_ID.test(result?.message_id)) throw new Error("Missing progress card message id");
        messageId = result.message_id;
        if (!closed) active.set(messageId, { senderId: event.sender_id, chatId: event.chat_id, stop });
        await save(messageId, record);
      }
    }

    function update(changes) {
      if (closed) return;
      if (Object.keys(changes).every(key => JSON.stringify(changes[key]) === JSON.stringify(view[key]))) return;
      view = { ...view, ...changes };
      schedule();
    }

    async function stop(token) {
      if (closed || !interrupt || !token || view.status !== "running" || token !== view.stopToken) return false;
      const request = interrupt;
      update({ status: "stopping", stopToken: null });
      try {
        if (await request()) return true;
      } catch (error) {
        onError("interrupt", error);
      }
      if (interrupt === request) update({ status: "running", stopToken: randomUUID() });
      return false;
    }

    function onProgress(change) {
      if (closed) return;
      switch (change.type) {
        case "started":
          ended = false;
          interrupt = change.interrupt;
          update({ status: "running", model: change.model, effort: change.effort,
            stopToken: interrupt ? randomUUID() : null, plan: [], commentary: "", tokenUsage: null });
          break;
        case "ended":
          interrupt = null;
          // The result is not delivered until the gateway sends its normal reply.
          clearTimeout(timer);
          timer = null;
          ended = true;
          break;
        case "commentary":
          if (view.status === "running") update({ commentary: change.text });
          break;
        case "plan":
          if (view.status === "running") update({ plan: change.plan });
          break;
        case "usage":
          if (view.status === "running") update({ tokenUsage: change.tokenUsage });
          break;
      }
    }

    function delivering() {
      ended = false;
      if (messageId || pending) update({ status: "delivering", stopToken: null });
    }

    async function finish(status) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      interrupt = null;
      if (messageId) active.delete(messageId);
      const duration = elapsedMs();
      // If creation is still pending its response supplies the ID to close.
      await pending;
      if (messageId) await closeCard(messageId, record, {
        ...view, status, elapsedMs: duration, stopToken: null,
      });
    }

    schedule();
    return { onProgress, delivering, finish };
  }

  return { begin, handleAction, recover };
}
