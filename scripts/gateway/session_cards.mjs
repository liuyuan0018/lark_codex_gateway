import { randomBytes, randomUUID } from "node:crypto";
import { createKeyedQueue } from "./keyed_queue.mjs";
import { preview } from "./progress_card_view.mjs";
import { buildSessionCard } from "./session_card_view.mjs";

const makeKey = () => randomBytes(10).toString("hex");
const ttl = 14 * 86400000;
const messageId = /^om_[A-Za-z0-9]+$/;
const clock = ms => new Date(ms).toTimeString().slice(0, 5);
const activityStates = new Set(["running", "stopping", "delivering", "preparing"]);
function scope(e) {
  const topic = e.chat_type === "p2p" || e.chat_wide_card ? "" : e.group_thread_key || e.lark_thread_id ||
    e.native_thread_id || e.current_message?.thread_id || e.root_message_id || e.message_id || "";
  return JSON.stringify([e.chat_id, topic, e.codex_thread_id]);
}
export { scope as sessionCardScope };

// Only short user-facing updates belong on the live card. Keep them out of the transcript.
function publicDetail(value, limit) {
  if (typeof value !== "string" || /(?:[a-z]:[\\/]|[\\/][\w.-]+[\\/]|[\w.-]{32,}|(?:密钥|密码|令牌|凭据|口令)|\b(?:sk-|ou_|oc_|om_)|(?:^|\s)(?:git|rg|curl|powershell|pwsh|p4|npm|python)\s)/i.test(value)) return "";
  return preview(value, limit);
}

function append(record, text, senderId, name, at, limit = 1200) {
  if (typeof text !== "string" || !text.trim()) return;
  record.messages.push({ text: Array.from(text.trim().slice(0, limit * 2)).slice(0, limit).join(""),
    senderId, author: name || "", time: clock(at) });
  record.messages = record.messages.slice(-8);
}

// The controller stores a bounded transcript, never a pending RPC, token or raw event.
// A chat/topic is an audience boundary even when two routes point to the same thread.
export function createSessionCards({ records, save, send, allowed, resume, enqueue, groupCardAdmin, recall,
  compactCardChatIds = new Set(), onError, now = Date.now, intervalMs = 2000, questionMs = 300000 }) {
  const live = new Map();
  const writes = createKeyedQueue();
  const valid = r => r?.route?.codex_thread_id && Number.isFinite(r.startedAt) && r.startedAt + ttl > now();
  const lookup = route => Object.values(records()).find(r => !r.retired && valid(r) && scope(r.route) === scope(route));
  const persist = () => save().catch(() => { onError("persist"); return false; });

  const compact = route => route.chat_wide_card === true ||
    (route.chat_type === "group" && compactCardChatIds.has(route.chat_id));

  async function retire(previous) {
    if (recall && !compact(previous.route)) {
      try {
        await recall({ messageId: previous.id });
        delete records()[previous.id];
        await persist();
        return;
      } catch {
        onError("recall");
      }
    }
    await publish(previous, {});
  }

  async function publish(r, view, event, previous) {
    const creating = !r.id;
    try {
      const result = await send({ event, messageId: r.id, card: buildSessionCard({
        ...r, ...view, compact: compact(r.route), threadId: r.route.codex_thread_id,
      }) });
      if (creating) {
        if (!messageId.test(result?.message_id)) throw new Error("Missing receipt");
        r.id = result.message_id;
        records()[r.id] = r;
        if (previous && previous.id !== r.id && records()[previous.id] === previous) {
          previous.retired = true;
          previous.dirty = true;
        }
      }
      r.dirty = false;
      if (r.retired) delete records()[r.id];
      return true;
    } catch {
      r.dirty = true;
      onError(creating ? "create" : "update");
      return false;
    } finally {
      if (r.id) {
        const saved = await persist();
        // Keep the old card until the new receipt is on disk.
        if (creating && previous?.retired && saved !== false) await retire(previous);
      }
    }
  }

  async function recover() {
    const repairs = [];
    for (const [id, r] of Object.entries(records())) {
      if (!valid(r) || id !== r.id || !messageId.test(id) || !Array.isArray(r.messages) ||
          !Array.isArray(r.seen) || !allowed(r.route)) {
        delete records()[id];
        continue;
      }
      if (activityStates.has(r.status)) {
        r.status = "interrupted";
        r.time = clock(now());
        r.dirty = true;
      }
      if (r.dirty) repairs.push(writes.enqueue(scope(r.route), () => publish(r, {})));
    }
    await persist();
    await Promise.allSettled(repairs);
  }

  function begin(events, route, extras = {}) {
    const mention = extras.mention;
    const source = mention || events.at(-1);
    const singleOwner = events.every(e => e.sender_id === source.sender_id);
    let r, previous, turn, question, timer, revision = 0, nextAt = 0;
    let view = {}, ended = false, closed = false;
    const pendingSteers = new Set();
    function flush() {
      clearTimeout(timer);
      timer = null;
      nextAt = now() + intervalMs;
      const version = ++revision;
      return writes.enqueue(scope(r.route), async () => {
        if (version !== revision) return false;
        return publish(r, view, source, previous);
      });
    }
    function update(fields) {
      if (!turn || ended || closed) return;
      if (Object.keys(fields).every(k => JSON.stringify(fields[k]) === JSON.stringify(view[k]))) return;
      Object.assign(view, fields);
      if (question) return;
      r.time = clock(now());
      timer ??= setTimeout(flush, Math.max(0, nextAt - now()));
    }
    function onProgress(change) {
      if (closed) return;
      if (change.type === "started") {
        if (turn || !change.threadId || !change.turnId) return;
        const bound = { ...route, codex_thread_id: change.threadId };
        const existing = lookup(bound);
        const anchor = existing?.anchorId || (existing?.route.mentioned && existing.route.message_id);
        if (existing && mention?.message_id && mention.message_id !== anchor) previous = existing;
        r = existing && !previous ? existing : { key: makeKey(), startedAt: now(),
          messages: previous?.messages.slice() || [], seen: [] };
        if (mention?.message_id || anchor) r.anchorId = mention?.message_id || anchor;
        Object.assign(r, { route: bound, status: "running", time: clock(now()),
          title: extras.title || route.codex_thread_title || "Codex 会话",
          summary: extras.summary, diffUrl: extras.diffUrl,
          participants: Array.isArray(extras.participants) ? extras.participants.slice(0, 12).map(person => ({
            role: preview(person?.role, 24), name: preview(person?.name, 48),
          })) : r.participants });
        for (const e of events) {
          const timestamp = Number(e.message?.create_time || e.create_time);
          append(r, e.content, e.sender_id, e.sender_name, timestamp > 0 && timestamp <= now() ? timestamp : now());
        }
        turn = change;
        view = { stopToken: singleOwner && turn.interrupt ? randomUUID() : null };
        live.set(scope(bound), { action, record: r, initialThread: route.codex_thread_id });
        void flush();
      } else if (change.type === "ended") {
        ended = true;
        clearTimeout(timer);
        question?.settle(null);
      } else if (change.type === "activity") {
        update({ activity: change.text });
      } else if (change.type === "commentary" && singleOwner) {
        update({ progressNote: publicDetail(change.text, 180) });
      } else if (change.type === "plan") {
        const current = change.plan.find(step => step.status === "inProgress");
        update({ plan: change.plan.map(({status}) => ({status})),
          currentStep: singleOwner ? publicDetail(current?.step, 72) : "" });
      }
    }

    async function prompt(q, blocking, signal) {
      if (signal.aborted || ended || closed) return null;
      const key = makeKey();
      let settle;
      const answer = new Promise(resolve => { settle = resolve; });
      const cancel = () => settle(null);
      const deadline = setTimeout(cancel, questionMs);
      signal.addEventListener("abort", cancel, { once: true });
      question = { key, q, settle };
      view.question = { ...q, key, isBlocking: blocking };
      r.time = clock(now());
      try {
        if (!await flush()) return null;
        const result = await answer;
        if (!result || signal.aborted || ended || closed) return null;
        const { value, actor } = result;
        append(r, q.question, "", "Codex", now());
        append(r, value, actor.sender_id, actor.sender_name, now());
        return value;
      } finally {
        clearTimeout(deadline);
        signal.removeEventListener("abort", cancel);
        question = null;
        delete view.question;
        if (!ended && !closed) {
          r.time = clock(now());
          void flush();
        }
      }
    }

    async function onUserInput(params, signal) {
      if (!singleOwner || !turn || question || ended || closed || turn.threadId !== params.threadId ||
          turn.turnId !== params.turnId || !params.questions?.length || params.questions.some(q => q.isSecret)) return null;
      const answers = Object.create(null);
      for (const q of params.questions) {
        const value = await prompt(q, params.isBlocking !== false, signal);
        if (!value) return null;
        answers[q.id] = [value];
      }
      return answers;
    }

    async function action(a, text, actor) {
      if (closed || ended || r.status !== "running") return false;
      if (a.value?.action === "stop_codex_turn") {
        if (!view.stopToken || a.value.token !== view.stopToken || !turn.interrupt) return false;
        r.status = "stopping";
        view.stopToken = null;
        void flush();
        const stopped = await turn.interrupt().catch(() => false);
        if (!stopped && !ended && !closed) {
          r.status = "running";
          view.stopToken = randomUUID();
          void flush();
        }
        return stopped;
      }
      if (a.name?.startsWith("ask_")) {
        if (!question || question.used || !a.name.startsWith("ask_" + question.key + "_")) return false;
        const index = a.name.slice(5 + question.key.length);
        const options = question.q.options || [];
        let value;
        if (index === "text" && (question.q.isOther || !options.length)) {
          value = formText(a, "answer_text");
        } else if (/^(0|[1-9]\d*)$/.test(index)) {
          value = options[Number(index)]?.label;
        }
        if (!value) return false;
        question.used = true;
        question.settle({ value, actor });
        return true;
      }
      if (!text || !turn.steer) return false;
      const input = actor.sender_id === r.route.sender_id ? text :
        "群会话卡追加消息，发送人 " + actor.sender_id + "，显示名 " + JSON.stringify(actor.sender_name) + "\n" + text;
      const work = turn.steer(input).then(ok => {
        if (ok) {
          append(r, text, actor.sender_id, actor.sender_name, now());
          if (!closed && !ended) void flush();
        }
        return ok;
      });
      pendingSteers.add(work);
      try { return await work; } finally { pendingSteers.delete(work); }
    }

    async function finish(status, response) {
      if (!turn || closed) return;
      closed = true;
      clearTimeout(timer);
      question?.settle(null);
      await Promise.allSettled(pendingSteers);
      if (response) append(r, response, "", "Codex", now(), 6000);
      r.status = status;
      r.time = clock(now());
      view = {};
      // Queue replies behind this turn as soon as the final state becomes visible.
      live.delete(scope(r.route));
      const sent = await flush();
      return sent ? r.id : null;
    }

    async function deliver(response, fallback) {
      if (!turn) return fallback();
      const notice = "完整回复已单独发送。";
      if (Array.from(response).length > 6000) {
        const ids = await fallback();
        await finish("completed", notice);
        return ids;
      }
      const id = await finish("completed", response);
      if (id) return [id];
      const ids = await fallback();
      // A recovered card must not repeat the separately delivered answer.
      if (r.id && r.dirty) {
        r.messages.at(-1).text = notice;
        await flush();
      }
      return ids;
    }
    function delivering() {
      if (r && !closed) r.status = "delivering";
    }
    return { onProgress, onUserInput, delivering, finish, deliver };
  }

  function replyText(value) {
    return typeof value === "string" && value.trim() && Array.from(value).length <= 300 ? value.trim() : "";
  }

  function formText(action, field) {
    return replyText(action.form_value?.[field]);
  }

  async function handleAction(raw) {
    const { action, context, operator, host } = raw?.event || {};
    const id = context?.open_message_id;
    const eventId = raw?.header?.event_id;
    if (raw?.header?.event_type !== "card.action.trigger" || !messageId.test(id) ||
        typeof eventId !== "string" || !eventId || eventId.length > 256 || !["button", "input"].includes(action?.tag) ||
        (host && host !== "im_message")) return false;
    const r = records()[id];
    if (!valid(r) || r.retired || r.id !== id || context.open_chat_id !== r.route.chat_id ||
        !/^ou_[\w-]+$/.test(operator?.open_id) || (action.name != null && typeof action.name !== "string") ||
        r.seen.includes(eventId)) return false;
    const original = r.route;
    const owner = operator.open_id === original.sender_id;
    if (!owner && (original.chat_type !== "group" || operator.open_id !== groupCardAdmin?.openId)) return false;
    // Keep the card bound to the requester, but attribute input to the actual operator.
    const actor = owner ? original : { ...original, sender_id: operator.open_id, sender_name: groupCardAdmin.name };
    const current = live.get(scope(original));
    const permitted = () => allowed(original, current?.initialThread) && (owner || allowed(actor, current?.initialThread));
    if (!permitted()) return false;
    let text = action.name === "reply_" + r.key ? formText(action, "reply_text") : "";
    if (action.tag === "input") {
      if (!compact(original) || action.value?.reply !== r.key) return false;
      text = replyText(action.input_value);
      if (!text) return false;
    }
    if (!text && !action.name?.startsWith("ask_") && action.value?.action !== "stop_codex_turn") return false;
    r.seen = [...r.seen.slice(-127), eventId];
    if (await persist() === false || records()[id] !== r || r.route.sender_id !== original.sender_id ||
        scope(r.route) !== scope(original) || !permitted()) return false;
    if (current) {
      if (current.record !== r || live.get(scope(r.route)) !== current) return false;
      return current.action(action.tag === "input" ? {} : action, text, actor);
    }
    if (!text || activityStates.has(r.status)) return false;
    return enqueue(original.codex_thread_id, async () => {
      if (records()[id] !== r || !valid(r) || scope(r.route) !== scope(original) ||
          r.route.sender_id !== original.sender_id || !permitted() || live.has(scope(original))) return false;
      const event = { ...actor, event_id: eventId, content: text, from_session_card: true };
      const run = begin([event], original, r);
      try {
        const reply = await resume(event, run);
        await run.finish("completed", reply);
        return true;
      } catch (error) {
        if (live.has(scope(original))) {
          await run.finish(error.code === "TURN_INTERRUPTED" ? "stopped" : "failed");
        } else {
          r.status = "failed";
          r.time = clock(now());
          await writes.enqueue(scope(original), () => publish(r, {}));
        }
        onError("resume");
        return false;
      }
    });
  }
  return { begin, handleAction, recover, has: route => Boolean(lookup(route)),
    owns: id => messageId.test(id) && Object.hasOwn(records(), id) };
}
