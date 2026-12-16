// Pure Feishu Card 2.0 projection. No model calls, clocks or network access.
const states = {
  idle: ["空闲", "grey"],
  preparing: ["准备中", "blue"],
  running: ["运行中", "blue"],
  stopping: ["正在停止", "orange"],
  stopped: ["已停止", "grey"],
  completed: ["本轮已完成", "green"],
  failed: ["本轮失败", "red"],
  interrupted: ["本轮已中断", "grey"],
  delivering: ["正在发送回复", "blue"],
  delivery_failed: ["回复发送失败", "red"],
};

const plain = (content) => ({ tag: "plain_text", content });
const line = (content, style) => ({ tag: "div", text: { ...plain(content), ...style } });
const caption = (content) => line(content, { text_size: "notation", text_color: "grey" });
const clock = (value) => typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : "";

// Bound untrusted text before rendering it in a card.
function text(value, limit, singleLine = false) {
  if (typeof value !== "string") return "";
  const clean = value.slice(0, limit * 2 + 2)
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
    .trim();
  const chars = Array.from(singleLine ? clean.replace(/\s+/gu, " ") : clean);
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : chars.join("");
}

function key(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) {
    throw new TypeError("Invalid session card key");
  }
  return value;
}

function columns(left, right, width) {
  return {
    tag: "column_set", flex_mode: "none", horizontal_spacing: "8px",
    columns: [
      { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: [left] },
      { tag: "column", width, vertical_align: "center", elements: [right] },
    ],
  };
}

// Sharing URLs come from local-diff, never from chat text. Only literal LAN addresses
// are verifiable here. Keep the pinned snapshot query intact on every platform.
function titleRow(title, diffUrl, participants) {
  const labels = (Array.isArray(participants) ? participants.slice(0, 12) : []).map(person =>
    [text(person?.role, 24, true), text(person?.name, 48, true)].filter(Boolean).join(" "));
  const heading = line([title, ...new Set(labels)].filter(Boolean).join("　"));
  if (typeof diffUrl !== "string" || diffUrl.length > 2048 || /[\s\\]/.test(diffUrl)) return heading;
  let url;
  try { url = new URL(diffUrl); } catch { return heading; }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      !/^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(url.hostname) ||
      !/^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) || !url.pathname.startsWith("/diff/")) return heading;
  const action = {
    type: "open_url", default_url: url.href, pc_url: url.href, ios_url: url.href, android_url: url.href,
  };
  return columns(heading, {
    tag: "interactive_container", width: "fill", background_style: "green-50",
    corner_radius: "8px", padding: "6px 8px", behaviors: [action],
    elements: [line("查看改动 ↗", { text_align: "center", text_color: "green" })],
  }, "98px");
}

function statusRow({ status, time, question, plan, activity }) {
  let [label, color] = Object.hasOwn(states, status) ? states[status] : states.interrupted;
  if (question && question.isBlocking !== false) {
    [label, color] = ["等你回答", "orange"];
  } else if (status === "running") {
    const current = Array.isArray(plan) ? plan.findIndex((step) => step?.status === "inProgress") : -1;
    const detail = current >= 0 ? "第 " + (current + 1) + "/" + plan.length + " 步" : text(activity, 24, true);
    if (detail) label += " · " + detail;
  }
  const state = line("●  " + label, { text_color: color, text_size: "notation" });
  const timestamp = clock(time);
  return timestamp ? columns(state, line(timestamp, {
    text_size: "notation", text_color: "grey", text_align: "right",
  }), "46px") : state;
}

function authorLine({ author, senderId, time }, peers) {
  const namesakes = peers.filter((other) => other.author === author && other.senderId !== senderId);
  const shortId = senderId.slice(3).slice(-6);
  let marker = "";
  if (shortId && (!author || namesakes.length || author.toLowerCase() === "codex")) {
    const collides = namesakes.some((other) => other.senderId.slice(3).slice(-6) === shortId);
    const first = peers.findIndex((other) => other.senderId === senderId);
    marker = "· " + shortId + (collides ? "#" + (first + 1) : "");
  }
  const suffix = [marker, time].filter(Boolean).join("　");
  if (author || !senderId) return caption([author || "发言人", suffix].filter(Boolean).join("　"));
  // Only an allowlisted open ID and a validated clock enter this markup. A person
  // chip resolves the local display name without sending an @ notification.
  return {
    tag: "markdown", text_size: "notation",
    content: "<person id='" + senderId + "' show_name=true show_avatar=false></person>　" + suffix,
  };
}

// Use the same tokens for preview boundaries and rendering.
const inline = /(?<!`)`([^`\n]+)`(?!`)|\*\*([^*\n]+)\*\*|(?<!!)\[([^\[\]\n`]+)\]\((https?:\/\/[^\s()<>\\"'`]+)\)/giu;
function literal(value) {
  return value.replace(/[&<>`*~_\[\]\\|!#@]/gu, c => "&#" + c.codePointAt(0) + ";");
}

function chatLine(body, author = "", allowLinks = false) {
  const plainLine = () => line(author ? author + "　" + body : body);
  if (/[<>]|```/u.test(body) || (!allowLinks && /https?:\/\/|\]\(/iu.test(body))) return plainLine();
  let content = author ? "<font color='grey'>" + literal(author) + "</font>　" : "";
  let start = 0;
  for (const match of body.matchAll(inline)) {
    content += literal(body.slice(start, match.index));
    if (match[4]) {
      let url;
      try { url = new URL(match[4]); } catch { return plainLine(); }
      if (url.username || url.password || !match[3].trim()) return plainLine();
      content += "[" + literal(match[3]) + "](" + url.href + ")";
    } else {
      content += match[1] ? "`" + match[1].replaceAll("&", "&amp;") + "`" : "**" + literal(match[2]) + "**";
    }
    start = match.index + match[0].length;
  }
  content += literal(body.slice(start));
  return Buffer.byteLength(content) > 6000 ? plainLine() : { tag: "markdown", content };
}

function fold(title, elements) {
  return {
    tag: "collapsible_panel", expanded: false, vertical_spacing: "2px",
    header: {
      title: plain(title), width: "fill", vertical_align: "center",
      icon: { tag: "standard_icon", token: "down-small-ccm_outlined", color: "grey" },
      icon_position: "right", icon_expanded_angle: 180,
    },
    elements,
  };
}

function splitReply(body) {
  const prefix = Array.from(body).slice(0, 120).join("");
  if (prefix === body && body.split("\n").length <= 3) return [body];
  let end = prefix.indexOf("\n");
  if (end < 0) {
    const stop = prefix.lastIndexOf("。");
    end = stop >= 60 ? stop + 1 : prefix.length;
  }
  for (const match of body.matchAll(inline)) {
    if (match.index < end && end < match.index + match[0].length) {
      end = match.index || match[0].length;
      break;
    }
  }
  return [body.slice(0, end), body.slice(end).replace(/^\n/, "")];
}

function discussion(messages, limit, completed) {
  const recent = [];
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0 && recent.length < 8; i--) {
      const entry = messages[i];
      // Shrink earlier discussion first. Never silently shorten the final answer.
      const allowLinks = !entry?.senderId && entry?.author === "Codex";
      const finalAnswer = completed && i === messages.length - 1 && allowLinks;
      const body = text(entry?.text, finalAnswer ? 6000 : recent.length < 3 ? limit : Math.min(limit, 300));
      if (!body) continue;
      const compact = body.includes("```") ? body : body.replace(/\n[ \t]*\n(?:[ \t]*\n)*/g, "\n");
      const senderId = typeof entry.senderId === "string" && /^ou_[a-zA-Z0-9_-]{1,64}$/.test(entry.senderId)
        ? entry.senderId : "";
      recent.unshift({ author: text(entry.author, 72, true), senderId, time: clock(entry.time), body: compact, allowLinks });
    }
  }
  if (!recent.length) return [];
  function row(message, body = message.body) {
    const author = authorLine(message, recent);
    return author.tag === "markdown" ? [author, chatLine(body)] : [chatLine(body, author.text.content, message.allowLinks)];
  }
  const latest = recent.at(-1);
  const [preview, rest] = splitReply(latest.body);
  const elements = row(latest, preview);
  if (rest) elements.push(fold("继续阅读", [chatLine(rest, "", latest.allowLinks)]));
  // Reverse only the display copy. Delivery, deduplication and sender labels use journal order.
  const older = recent.slice(0, -1).reverse();
  if (older.length) elements.push(fold("更早的 " + older.length + " 条消息", older.flatMap(message => row(message))));
  return elements;
}

function input(name, placeholder, required, multiline = true) {
  return {
    tag: "input", name, placeholder: plain(placeholder), input_type: multiline ? "multiline_text" : "text",
    width: "fill", ...(multiline ? { rows: 2 } : {}), max_length: 300, required,
  };
}

function submit(name, label, type = "default") {
  return { tag: "button", name, text: plain(label), type, form_action_type: "submit" };
}

function questionForm(question) {
  const id = key(question.key);
  const prefix = "ask_" + id + "_";
  const prompt = text(question.question, 600);
  const options = question.options ?? [];
  if (!prompt || !Array.isArray(options) || options.length > 12) {
    throw new RangeError("Unsupported session card question");
  }
  const elements = [line(prompt, { text_size: "heading-3" })];
  // Keep option positions exact. Never drop or truncate a decision label.
  for (const [index, option] of options.entries()) {
    const label = text(option?.label, 101, true);
    if (!label || label.length > 100) throw new RangeError("Invalid session card option label");
    elements.push({ ...submit(prefix + index, label), width: "fill" });
    const detail = text(option.description, 180);
    if (detail) elements.push(caption(detail));
  }
  if (question.isOther || !options.length) {
    // A required field would block the indexed submit buttons in this same form.
    elements.push(input("answer_text", options.length ? "其他回复…" : "写下你的回答…", !options.length),
      submit(prefix + "text", "回答", "primary"));
  }
  return { tag: "form", name: "question_" + id, direction: "vertical", vertical_spacing: "8px", elements };
}

export function buildSessionCard(view) {
  const id = key(view.key);
  const title = text(view.title, 72, true) || "Codex 会话";
  const summary = text(view.summary, 240);
  const top = [titleRow(title, view.diffUrl, view.participants), statusRow(view)];
  if (view.status === "running" && !view.question) {
    const step = text(view.currentStep, 72, true);
    const note = text(view.progressNote, 180, true);
    if (step) top.push(line("当前步骤 · " + step));
    if (note && note !== step) top.push(line(note));
  }
  if (summary) top.push(line(summary));
  const bottom = [];
  if (view.question) bottom.push(questionForm(view.question));
  bottom.push({
    tag: "form", name: "discussion_" + id, direction: "vertical",
    elements: [columns(
      input("reply_text", "说说你的想法…", true, false),
      submit("reply_" + id, "回复", "primary_filled"), "64px",
    )],
  });
  if (view.status === "running" && typeof view.stopToken === "string" && view.stopToken.trim()) {
    bottom.push({
      tag: "button", type: "danger", size: "small", text: plain("停止任务"),
      hover_tips: plain("仅发起人可停止"),
      behaviors: [{ type: "callback", value: { action: "stop_codex_turn", token: view.stopToken } }],
    });
  }
  if (view.threadId) bottom.push(caption("Codex Session ID　" + view.threadId));

  // Bound the UTF-8 JSON, including escaped text and multi-byte characters.
  for (const limit of [1200, 450, 120]) {
    const card = {
      schema: "2.0",
      config: { width_mode: "fill", update_multi: true, enable_forward: false, summary: { content: title } },
      body: {
        direction: "vertical", vertical_spacing: "4px", padding: "8px 12px 8px 12px",
        elements: [...top, ...discussion(view.messages, limit, view.status === "completed"), ...bottom],
      },
    };
    if (Buffer.byteLength(JSON.stringify(card)) <= 30000) return card;
  }
  throw new RangeError("Session card exceeds 30 KB");
}
