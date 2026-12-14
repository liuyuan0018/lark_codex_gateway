const MESSAGE_ID = /^om_[A-Za-z0-9]+$/;
const THREAD_ID = /^(?:om|omt)_[A-Za-z0-9]+$/;

export function findGroupThread(event, assignments = {}) {
  const nativeThreadId = THREAD_ID.test(event.native_thread_id || "") ? event.native_thread_id : "";
  if (!nativeThreadId) {
    return { key: event.message_id, continued: false };
  }
  const rootId = MESSAGE_ID.test(event.root_message_id || "") ? event.root_message_id : "";
  const root = assignments[rootId];
  if (root && (!root.nativeThreadId || root.nativeThreadId === nativeThreadId)) {
    return { key: rootId, continued: root.replied === true };
  }
  const savedKey = Object.keys(assignments).find((key) => assignments[key].nativeThreadId === nativeThreadId);
  const key = savedKey || (root ? "" : rootId) || nativeThreadId;
  return { key, continued: assignments[key]?.replied === true };
}

export function loadGroupThreadAssignments(saved, chatIdPattern, codexThreadIdPattern) {
  const chats = {};
  for (const [chatId, entries] of Object.entries(saved || {})) {
    if (!chatIdPattern.test(chatId) || !entries || typeof entries !== "object") {
      continue;
    }
    const assignments = {};
    for (const [key, entry] of Object.entries(entries)) {
      if (!THREAD_ID.test(key) || !entry || typeof entry !== "object") {
        continue;
      }
      assignments[key] = {
        threadId: codexThreadIdPattern.test(entry.threadId || "") ? entry.threadId : "",
        threadTitle: typeof entry.threadTitle === "string" ? entry.threadTitle : "",
        createdAt: typeof entry.createdAt === "string" ? entry.createdAt : "",
        nativeThreadId: THREAD_ID.test(entry.nativeThreadId || "") ? entry.nativeThreadId : "",
        replied: entry.replied === true,
      };
    }
    if (Object.keys(assignments).length > 0) {
      chats[chatId] = assignments;
    }
  }
  return chats;
}

function parseBody(content) {
  try {
    return typeof content === "string" ? JSON.parse(content) : content;
  } catch {
    return null;
  }
}

function renderPost(body) {
  const post = [body, ...Object.values(body)].find((locale) => Array.isArray(locale?.content));
  if (!post) {
    return "";
  }
  return [post.title, ...post.content.filter(Array.isArray).map((line) =>
    line.map((part) => {
      if (part?.tag === "at") {
        return part.user_name ? `@${part.user_name}` : part.user_id;
      }
      if (part?.href) {
        return part.text ? `[${part.text}](${part.href})` : part.href;
      }
      return part?.text || part?.image_key || part?.file_key || part?.emoji_type || "";
    }).join(""),
  )].filter(Boolean).join("\n");
}

export function renderRawMessageContent(message, mentions) {
  const body = parseBody(message.content);
  if (!body || typeof body !== "object") {
    return message.content || "";
  }
  let content = message.message_type === "text" && typeof body.text === "string"
    ? body.text
    : message.message_type === "post" && !Array.isArray(body)
      ? renderPost(body)
      : "";
  if (!content && message.message_type !== "text") {
    content = typeof message.content === "string" ? message.content : JSON.stringify(body);
  }
  const names = new Map((Array.isArray(mentions) ? mentions : [])
    .filter((mention) => typeof mention?.key === "string" && typeof mention.name === "string" && mention.name)
    .map(({ key, name }) => [key, `@${name}`]));
  return content.replace(/@_(?:user_\d+|all)\b/g, (key) => names.get(key) ?? key);
}

export function groupThreadReplyArgs(messageId, text, uuid) {
  return [
    "api", "POST", `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
    "--as", "bot", "--data", JSON.stringify({
      msg_type: "text",
      content: JSON.stringify({ text }),
      reply_in_thread: true,
      uuid,
    }),
    "--format", "json",
  ];
}
