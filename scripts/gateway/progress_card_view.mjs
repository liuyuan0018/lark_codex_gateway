const states = {
  preparing: ["准备中", "blue", "time_outlined"],
  running: ["工作中", "blue", "time_outlined"],
  stopping: ["正在停止", "orange", "time_outlined"],
  stopped: ["已停止", "grey", "close_outlined"],
  completed: ["已完成", "green", "done_outlined"],
  failed: ["处理失败", "red", "warning_outlined"],
  interrupted: ["任务中断", "orange", "warning_outlined"],
  delivering: ["正在发送回复", "blue", "chat_outlined"],
  delivery_failed: ["回复发送失败", "red", "warning_outlined"],
};

function plain(content) {
  return { tag: "plain_text", content };
}

function line(content, style = {}) {
  return { tag: "div", text: { ...plain(content), ...style } };
}

function elapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return (hours ? `${hours}小时` : "") +
    (hours || minutes ? `${minutes}分` : "") + `${seconds % 60}秒`;
}

// 群内进度只显示短句，隐藏代码、链接和明显含凭证的内容。
export function preview(value, limit) {
  if (typeof value !== "string") return "";
  const text = value.slice(0, 1200)
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`([^`\n]*)(?:`|$)/g, (_, code) => /^[\w.-]+$/.test(code) ? code : " ")
    .replace(/\[([^\]\n]+)\]\([^)]*\)/g, "$1")
    .replace(/(?:[a-z][\w+.-]*:\/\/|www\.)[^\s，。；！？]+/gi, " ")
    .replace(/<at\b[^>]*>.*?<\/at>|<[^>]*>/gi, " ")
    .replace(/[`*]|[\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ").trim();
  if (/(?:bearer\s+|(?:token|api[_-]?key|secret|password|authorization)\s*[:=])|\[NO_REPLY\]|\s--[a-z]/i.test(text)) {
    return "";
  }
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : text;
}

function progressSteps(plan) {
  if (!Array.isArray(plan)) return [];
  const steps = plan.filter((entry) => ["completed", "inProgress", "pending"].includes(entry?.status))
    .map(({ status, step }) => ({ status, text: preview(step, 45) }))
    .filter(({ text }) => text);
  // 较长的计划优先展示正在执行的步骤及相邻步骤。
  const current = steps.findIndex(({ status }) => status === "inProgress");
  const focus = current >= 0 ? current : steps.findIndex(({ status }) => status === "pending");
  const start = Math.max(0, Math.min(focus < 0 ? steps.length : focus - 1, steps.length - 3));
  return steps.slice(start, start + 3);
}

function ratio(label, part, total) {
  if (!Number.isSafeInteger(part) || !Number.isSafeInteger(total) || total <= 0 || part < 0 || part > total) {
    return "";
  }
  return `${label} ${Math.round(100 * part / total)}%`;
}

function details({ model, effort, tokenUsage }) {
  const modelName = preview(model, 48);
  const level = preview(effort, 16).replace(/^./, (letter) => letter.toUpperCase());
  const usage = [
    ratio("上下文占用", tokenUsage?.last?.totalTokens, tokenUsage?.modelContextWindow),
    ratio("缓存命中", tokenUsage?.total?.cachedInputTokens, tokenUsage?.total?.inputTokens),
  ];
  return [[modelName, level], usage].map((row) => row.filter(Boolean).join(" · ")).filter(Boolean).join("\n");
}

export function buildProgressCard(view) {
  const { status, stopToken } = view;
  const [label, template, icon] = Object.hasOwn(states, status) ? states[status] : states.interrupted;
  const title = `Codex · ${label}`;
  const duration = elapsed(view.elapsedMs);
  const elements = [];
  if (status === "stopped") elements.push(line("已执行的操作不会撤销。"));
  if (status === "running") {
    const steps = progressSteps(view.plan);
    const commentary = preview(view.commentary, 104);
    if (commentary && !steps.some(({ text }) => text === commentary)) {
      elements.push(line(commentary, { lines: 3 }));
    }
    if (steps.length) {
      const marks = { completed: "✓", inProgress: "▶", pending: "○" };
      elements.push({
        tag: "column_set", flex_mode: "none",
        columns: [{
          tag: "column", width: "weighted", weight: 1, background_style: "grey-50",
          vertical_spacing: "4px", padding: "8px",
          elements: steps.map(({ status, text }) => line(`${marks[status]}  ${text}`, {
            text_color: status === "inProgress" ? "blue" : "grey", lines: 2,
          })),
        }],
      });
    }
  }
  const metadata = details(view);
  if (metadata) elements.push(line(metadata, { text_size: "notation", text_color: "grey" }));
  if (status === "running" && typeof stopToken === "string" && stopToken.trim()) {
    elements.push({
      tag: "button", type: "danger", size: "small", width: "fill",
      text: plain("停止任务"), hover_tips: plain("仅发起人可停止"),
      behaviors: [{ type: "callback", value: { action: "stop_codex_turn", token: stopToken } }],
    });
  }
  const header = {
    title: plain(title), template, icon: { tag: "standard_icon", token: icon },
  };
  if (!elements.length) {
    elements.push(line(duration ? `耗时 ${duration}` : label));
  } else if (duration) {
    header.text_tag_list = [{ tag: "text_tag", color: "neutral", text: plain(duration) }];
  }
  return {
    schema: "2.0",
    config: { width_mode: "compact", update_multi: true, enable_forward: false, summary: { content: title } },
    header,
    body: { direction: "vertical", padding: "12px", vertical_spacing: "8px", elements },
  };
}
