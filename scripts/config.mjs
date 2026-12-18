import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const THREAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHAT_ID_PATTERN = /^oc_[A-Za-z0-9]+$/;
const OPEN_ID_PATTERN = /^ou_[A-Za-z0-9]+$/;
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CODEX_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const USER_CONFIG_REFERENCE = "user://lark-codex-gateway/config.json";
const CODEX_REASONING_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

function expandHome(value) {
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith(`~${path.sep}`) || value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function userConfigDirectory() {
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "lark-codex-gateway");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "lark-codex-gateway");
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "lark-codex-gateway");
}

function resolveConfigReference(value) {
  const reference = value.trim();
  if (reference === USER_CONFIG_REFERENCE) {
    return path.join(userConfigDirectory(), "config.json");
  }
  return path.resolve(expandHome(reference));
}

export function defaultStateDirectory() {
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "lark-codex-gateway");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "lark-codex-gateway");
  }
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "lark-codex-gateway");
}

function stringArray(value, name) {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error(`${name} 必须是非空字符串数组`);
  }
  return value.map((item) => item.trim());
}

function positiveInteger(value, name, fallback) {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} 必须是正整数`);
  }
  return value;
}

export function normalizeRouteModel(value, field) {
  if (value === undefined) return undefined;
  const model = typeof value === "string" ? value.trim() : "";
  if (!CODEX_MODEL_PATTERN.test(model)) {
    throw new Error(`${field} 不是有效的 Codex 模型 ID`);
  }
  return model;
}

export function codexSettingsForRoute(config, route) {
  return {
    model: route?.codexModel ?? config.codexModel,
    effort: route?.codexReasoningEffort || config.codexReasoningEffort,
  };
}

function normalizeConfig(raw, configPath) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`网关配置必须是 JSON 对象：${configPath}`);
  }
  if (raw.relayFile !== undefined && (typeof raw.relayFile !== "string" || !raw.relayFile.trim())) {
    throw Error("relayFile must point to a private relay configuration file");
  }
  const enableDocComments = raw.enableDocComments === true;
  const threadId = typeof raw.threadId === "string" ? raw.threadId.trim() : "";
  if (threadId && !THREAD_ID_PATTERN.test(threadId)) {
    throw new Error(`threadId 必须是 Codex 任务 UUID：${configPath}`);
  }
  if (enableDocComments && !threadId) {
    throw new Error(`启用文档评论时必须配置当前机器上的 Codex 任务 threadId：${configPath}`);
  }
  const codexWorkdirValue = typeof raw.codexWorkdir === "string" ? raw.codexWorkdir.trim() : "";
  if (!codexWorkdirValue) {
    throw new Error(`codexWorkdir 不能为空：${configPath}`);
  }
  const codexModel = typeof raw.codexModel === "string" && raw.codexModel.trim()
    ? raw.codexModel.trim()
    : "gpt-5.6-sol";
  if (!CODEX_MODEL_PATTERN.test(codexModel)) {
    throw new Error(`codexModel 不是有效的 Codex 模型 ID：${configPath}`);
  }
  const codexReasoningEffort = typeof raw.codexReasoningEffort === "string" && raw.codexReasoningEffort.trim()
    ? raw.codexReasoningEffort.trim().toLowerCase()
    : "high";
  if (!CODEX_REASONING_EFFORTS.has(codexReasoningEffort)) {
    throw new Error(
      `codexReasoningEffort 必须是 ${[...CODEX_REASONING_EFFORTS].join("、")} 之一：${configPath}`,
    );
  }
  const chatRoutes = Array.isArray(raw.chatRoutes) ? raw.chatRoutes : [];
  const fixedRouteChatIds = chatRoutes.map((route, index) => {
    const chatId = typeof route?.chatId === "string" ? route.chatId.trim() : "";
    const routeThreadId = typeof route?.threadId === "string" ? route.threadId.trim() : "";
    const threadTitle = typeof route?.threadTitle === "string" ? route.threadTitle.trim() : "";
    if (!CHAT_ID_PATTERN.test(chatId)) {
      throw new Error(`chatRoutes[${index}].chatId 不是有效的飞书 chat_id`);
    }
    if (!THREAD_ID_PATTERN.test(routeThreadId)) {
      throw new Error(`chatRoutes[${index}].threadId 必须是 Codex 任务 UUID`);
    }
    if (threadTitle.length > 120) {
      throw new Error(`chatRoutes[${index}].threadTitle 不能超过 120 个字符`);
    }
    if (route.replyInThread !== undefined && typeof route.replyInThread !== "boolean") {
      throw new Error(`chatRoutes[${index}].replyInThread 必须是布尔值`);
    }
    return chatId;
  });
  if (new Set(fixedRouteChatIds).size !== fixedRouteChatIds.length) {
    throw new Error("chatRoutes 包含重复的 chatId");
  }
  const topicChatRoutes = Array.isArray(raw.topicChatRoutes) ? raw.topicChatRoutes : [];
  const topicRouteChatIds = topicChatRoutes.map((route, index) => {
    const chatId = typeof route?.chatId === "string" ? route.chatId.trim() : "";
    const skillName = typeof route?.skillName === "string" ? route.skillName.trim() : "";
    const routeReasoningEffort = typeof route?.codexReasoningEffort === "string"
      ? route.codexReasoningEffort.trim().toLowerCase()
      : "";
    if (!CHAT_ID_PATTERN.test(chatId)) {
      throw new Error(`topicChatRoutes[${index}].chatId 不是有效的飞书 chat_id`);
    }
    if (skillName && (!SKILL_NAME_PATTERN.test(skillName) || skillName.length > 64)) {
      throw new Error(`topicChatRoutes[${index}].skillName 必须是最长 64 字符的小写连字符 Skill 名称`);
    }
    if (
      route?.replyApprovalRequired !== undefined &&
      typeof route.replyApprovalRequired !== "boolean"
    ) {
      throw new Error(`topicChatRoutes[${index}].replyApprovalRequired 必须是布尔值`);
    }
    if (route?.allowRegularChat !== undefined && typeof route.allowRegularChat !== "boolean") {
      throw new Error(`topicChatRoutes[${index}].allowRegularChat 必须是布尔值`);
    }
    if (route?.sessionScope !== undefined && route.sessionScope !== "thread" && route.sessionScope !== "chat") {
      throw new Error(`topicChatRoutes[${index}].sessionScope 只支持 thread 或 chat`);
    }
    if (route?.codexReasoningEffort !== undefined && !CODEX_REASONING_EFFORTS.has(routeReasoningEffort)) {
      throw new Error(
        `topicChatRoutes[${index}].codexReasoningEffort 必须是 ${[...CODEX_REASONING_EFFORTS].join("、")} 之一`,
      );
    }
    if (routeReasoningEffort) {
      route.codexReasoningEffort = routeReasoningEffort;
    }
    if (route.codexModel !== undefined) {
      route.codexModel = normalizeRouteModel(route.codexModel, `topicChatRoutes[${index}].codexModel`);
    }
    return chatId;
  });
  if (new Set(topicRouteChatIds).size !== topicRouteChatIds.length) {
    throw new Error("topicChatRoutes 包含重复的 chatId");
  }
  const chatModelOverrides = Array.isArray(raw.chatModelOverrides) ? raw.chatModelOverrides : [];
  const overrideIds = chatModelOverrides.map((route, index) => {
    const chatId = typeof route?.chatId === "string" ? route.chatId.trim() : "";
    if (!CHAT_ID_PATTERN.test(chatId)) throw new Error(`chatModelOverrides[${index}].chatId 无效`);
    if (route.codexModel !== undefined) route.codexModel = normalizeRouteModel(route.codexModel, `chatModelOverrides[${index}].codexModel`);
    if (route.codexReasoningEffort !== undefined) {
      const effort = typeof route.codexReasoningEffort === "string" ? route.codexReasoningEffort.trim().toLowerCase() : "";
      if (!CODEX_REASONING_EFFORTS.has(effort)) throw new Error(`chatModelOverrides[${index}].codexReasoningEffort 无效`);
      route.codexReasoningEffort = effort;
    }
    return chatId;
  });
  if (new Set(overrideIds).size !== overrideIds.length) throw new Error("chatModelOverrides 包含重复的 chatId");
  const topicRouteChatIdSet = new Set(topicRouteChatIds);
  const overlappingChatId = fixedRouteChatIds.find((chatId) => topicRouteChatIdSet.has(chatId));
  if (overlappingChatId) {
    throw new Error(`同一个群不能同时配置在 chatRoutes 和 topicChatRoutes：${overlappingChatId}`);
  }
  const configuredAllowedChatIds = stringArray(raw.allowedChatIds, "allowedChatIds");
  const allowedChatIds = configuredAllowedChatIds ?? topicRouteChatIds;
  for (const chatId of allowedChatIds) {
    if (!CHAT_ID_PATTERN.test(chatId)) {
      throw new Error(`allowedChatIds 包含无效的飞书 chat_id：${chatId}`);
    }
  }
  const anySenderChatIds = stringArray(raw.anySenderChatIds, "anySenderChatIds") ?? [];
  for (const chatId of anySenderChatIds) {
    if (!CHAT_ID_PATTERN.test(chatId)) throw new Error(`anySenderChatIds contains invalid chat_id: ${chatId}`);
  }
  if (raw.progressCardsForAllGroups !== undefined && typeof raw.progressCardsForAllGroups !== "boolean") {
    throw new Error("progressCardsForAllGroups must be a boolean");
  }
  if (raw.sessionCardsEnabled !== undefined && typeof raw.sessionCardsEnabled !== "boolean") {
    throw new Error("sessionCardsEnabled must be a boolean");
  }
  const progressCardChatIds = stringArray(raw.progressCardChatIds, "progressCardChatIds") ?? [];
  for (const chatId of progressCardChatIds) {
    if (!CHAT_ID_PATTERN.test(chatId)) throw new Error("progressCardChatIds 包含无效的飞书 chat_id");
  }
  const compactCardChatIds = stringArray(raw.compactCardChatIds, "compactCardChatIds") ?? [];
  for (const chatId of compactCardChatIds) {
    if (!CHAT_ID_PATTERN.test(chatId)) throw new Error("compactCardChatIds 包含无效的飞书 chat_id");
  }
  const acceptedMessageTypes = stringArray(raw.acceptedMessageTypes, "acceptedMessageTypes") ?? ["text", "post"];
  const allowedSenderIds = stringArray(raw.allowedSenderIds, "allowedSenderIds") ?? [];
  for (const senderId of allowedSenderIds) {
    if (!OPEN_ID_PATTERN.test(senderId)) {
      throw new Error(`allowedSenderIds 包含无效的飞书 open_id：${senderId}`);
    }
  }
  const rawChatMentionSenders = raw.chatMentionSenderIds ?? {};
  if (typeof rawChatMentionSenders !== "object" || Array.isArray(rawChatMentionSenders)) {
    throw new Error("chatMentionSenderIds must map chat IDs to sender ID arrays");
  }
  const chatMentionSenderIds = {};
  for (const [chatId, value] of Object.entries(rawChatMentionSenders)) {
    if (!CHAT_ID_PATTERN.test(chatId)) throw new Error("chatMentionSenderIds contains an invalid chat ID");
    const senderIds = stringArray(value, "chatMentionSenderIds");
    if (!senderIds || senderIds.some((id) => !OPEN_ID_PATTERN.test(id))) {
      throw new Error("chatMentionSenderIds contains an invalid sender ID array");
    }
    chatMentionSenderIds[chatId] = senderIds;
  }
  const commandSenderIds = stringArray(raw.commandSenderIds, "commandSenderIds") ?? [];
  const admin = raw.groupCardAdmin;
  if (admin !== undefined && (typeof admin?.openId !== "string" || !OPEN_ID_PATTERN.test(admin.openId) ||
      typeof admin.name !== "string" || !admin.name.trim() || admin.name.length > 72)) {
    throw Error("groupCardAdmin requires a valid openId and name");
  }
  for (const senderId of commandSenderIds) {
    if (!OPEN_ID_PATTERN.test(senderId)) {
      throw new Error(`commandSenderIds 包含无效的飞书 open_id：${senderId}`);
    }
  }
  const dashboardPort = positiveInteger(raw.dashboardPort, "dashboardPort", 47931);
  if (dashboardPort > 65535) {
    throw new Error("dashboardPort 必须小于等于 65535");
  }
  const stateDirValue = typeof raw.stateDir === "string" ? raw.stateDir.trim() : "";
  const pollUserMessages = raw.pollUserMessages === true;
  if (pollUserMessages && topicRouteChatIds.length === 0) {
    throw new Error("启用 pollUserMessages 时必须至少配置一个 topicChatRoutes 群");
  }
  const config = {
    threadId,
    ...(raw.relayFile !== undefined ? {relayFile: resolveConfigReference(raw.relayFile)} : {}),
    codexWorkdir: path.resolve(expandHome(codexWorkdirValue)),
    codexModel,
    codexFullAccess: raw.codexFullAccess === true,
    codexCliCommand: typeof raw.codexCliCommand === "string" ? raw.codexCliCommand.trim() : "",
    codexReasoningEffort,
    stateDir: stateDirValue ? path.resolve(expandHome(stateDirValue)) : defaultStateDirectory(),
    dashboardHost: typeof raw.dashboardHost === "string" && raw.dashboardHost.trim()
      ? raw.dashboardHost.trim()
      : "127.0.0.1",
    dashboardPort,
    chatRoutes,
    topicChatRoutes,
    chatModelOverrides,
    allowedChatIds: [...new Set(allowedChatIds)],
    progressCardsForAllGroups: raw.progressCardsForAllGroups !== false,
    sessionCardsEnabled: raw.sessionCardsEnabled !== false,
    recallReplacedSessionCards: raw.recallReplacedSessionCards === true,
    progressCardChatIds: [...new Set(progressCardChatIds)],
    compactCardChatIds: [...new Set(compactCardChatIds)],
    commandSenderIds: [...new Set(commandSenderIds)],
    ...(admin ? { groupCardAdmin: { openId: admin.openId, name: admin.name.trim() } } : {}),
    allowedSenderIds: [...new Set(allowedSenderIds)],
    anySenderChatIds: [...new Set(anySenderChatIds)],
    chatMentionSenderIds,
    requireBotMention: raw.requireBotMention === true,
    allowUnconfiguredChats: raw.allowUnconfiguredChats === true,
    acceptedMessageTypes: [...new Set(acceptedMessageTypes)],
    acceptGroupMessages: raw.acceptGroupMessages !== false,
    enableDocComments,
    replyEnabled: raw.replyEnabled !== false,
    pollUserMessages,
    pollIntervalMs: positiveInteger(raw.pollIntervalMs, "pollIntervalMs", 5000),
    groupContextMessages: positiveInteger(raw.groupContextMessages, "groupContextMessages", 20),
    maxContextChars: positiveInteger(raw.maxContextChars, "maxContextChars", 20000),
    maxInputChars: positiveInteger(raw.maxInputChars, "maxInputChars", 30000),
    codexTimeoutMs: positiveInteger(raw.codexTimeoutMs, "codexTimeoutMs", 30 * 60 * 1000),
    reconnectDelayMs: positiveInteger(raw.reconnectDelayMs, "reconnectDelayMs", 5000),
    readyTimeoutMs: positiveInteger(raw.readyTimeoutMs, "readyTimeoutMs", 30000),
  };
  return config;
}

function fingerprintConfig(config) {
  return createHash("sha256")
    .update(JSON.stringify(config))
    .digest("hex")
    .slice(0, 16);
}

export async function addAllowedChatId(configPath, chatId) {
  if (!CHAT_ID_PATTERN.test(chatId)) {
    throw new Error("chatId 必须是有效的飞书群聊 ID（oc_...）");
  }
  let raw;
  try {
    raw = JSON.parse(await readFile(configPath, "utf8"));
  } catch (error) {
    throw new Error(`读取网关配置失败：${configPath}：${error.message}`, { cause: error });
  }
  const current = normalizeConfig(raw, configPath);
  if (current.allowedChatIds.includes(chatId)) {
    return { added: false, config: current, fingerprint: fingerprintConfig(current) };
  }
  raw.allowedChatIds = [...current.allowedChatIds, chatId];
  const updated = normalizeConfig(raw, configPath);
  const temporaryPath = `${configPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(raw, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(temporaryPath, configPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw new Error(`写入网关配置失败：${configPath}：${error.message}`, { cause: error });
  }
  return { added: true, config: updated, fingerprint: fingerprintConfig(updated) };
}

export async function replaceChatRouteThreadId(configPath, chatId, previousThreadId, replacementThreadId) {
  if (!configPath || !CHAT_ID_PATTERN.test(chatId) || !THREAD_ID_PATTERN.test(previousThreadId) || !THREAD_ID_PATTERN.test(replacementThreadId)) {
    throw new Error("替换固定群路由任务时参数无效");
  }
  let raw;
  try {
    raw = JSON.parse(await readFile(configPath, "utf8"));
  } catch (error) {
    throw new Error(`读取网关配置失败：${configPath}：${error.message}`, { cause: error });
  }
  if (!Array.isArray(raw.chatRoutes)) {
    throw new Error(`网关配置中不存在固定群路由：${chatId}`);
  }
  const route = raw.chatRoutes.find((item) => item?.chatId === chatId);
  if (!route || route.threadId !== previousThreadId) {
    throw new Error(`固定群路由任务引用已发生变化：${chatId}`);
  }
  route.threadId = replacementThreadId;
  const temporaryPath = `${configPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(raw, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(temporaryPath, configPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw new Error(`写入网关配置失败：${configPath}：${error.message}`, { cause: error });
  }
  return raw;
}

export function resolveGatewayConfigPath(pluginRoot) {
  const candidates = [];
  if (process.env.LARK_CODEX_GATEWAY_CONFIG) {
    candidates.push(resolveConfigReference(process.env.LARK_CODEX_GATEWAY_CONFIG));
  }
  candidates.push(path.join(pluginRoot, "config.local.json"));
  candidates.push(path.join(userConfigDirectory(), "config.json"));
  candidates.push(path.join(pluginRoot, "config.json"));
  const configPath = candidates.find((candidate) => existsSync(candidate));
  if (!configPath) {
    throw new Error(
      `找不到私有配置。复制 config.example.json 到 ${path.join(userConfigDirectory(), "config.json")}，` +
      "或设置 LARK_CODEX_GATEWAY_CONFIG。",
    );
  }
  return configPath;
}

export async function loadGatewayConfig(pluginRoot, resolvedConfigPath = "") {
  const configPath = resolvedConfigPath
    ? resolveConfigReference(resolvedConfigPath)
    : resolveGatewayConfigPath(pluginRoot);
  let raw;
  try {
    raw = JSON.parse(await readFile(configPath, "utf8"));
  } catch (error) {
    throw new Error(`读取网关配置失败：${configPath}：${error.message}`, { cause: error });
  }
  const config = normalizeConfig(raw, configPath);
  const fingerprint = fingerprintConfig(config);
  return { config, configPath, fingerprint };
}

export function gatewayEnvironment(config, fingerprint, configPath = "") {
  return {
    GATEWAY_RELAY_FILE: config.relayFile || "",
    CODEX_THREAD_ID: config.threadId,
    CODEX_WORKDIR: config.codexWorkdir,
    ...(config.codexCliCommand ? { CODEX_CLI_COMMAND: config.codexCliCommand } : {}),
    GATEWAY_CODEX_FULL_ACCESS: config.codexFullAccess ? "1" : "0",
    CODEX_MODEL: config.codexModel,
    CODEX_REASONING_EFFORT: config.codexReasoningEffort,
    GATEWAY_STATE_DIR: config.stateDir,
    GATEWAY_DASHBOARD_HOST: config.dashboardHost,
    GATEWAY_DASHBOARD_PORT: String(config.dashboardPort),
    GATEWAY_CONFIG_FINGERPRINT: fingerprint,
    GATEWAY_CONFIG_PATH: configPath,
    GATEWAY_REPLY_ENABLED: config.replyEnabled ? "1" : "0",
    GATEWAY_POLL_USER_MESSAGES: config.pollUserMessages ? "1" : "0",
    GATEWAY_POLL_INTERVAL_MS: String(config.pollIntervalMs),
    GATEWAY_GROUP_CONTEXT_MESSAGES: String(config.groupContextMessages),
    GATEWAY_MAX_CONTEXT_CHARS: String(config.maxContextChars),
    GATEWAY_MAX_INPUT_CHARS: String(config.maxInputChars),
    CODEX_TIMEOUT_MS: String(config.codexTimeoutMs),
    GATEWAY_RECONNECT_DELAY_MS: String(config.reconnectDelayMs),
    LARK_READY_TIMEOUT_MS: String(config.readyTimeoutMs),
    LARK_CHAT_ROUTES: JSON.stringify(config.chatRoutes),
    LARK_TOPIC_CHAT_ROUTES: JSON.stringify(config.topicChatRoutes),
    LARK_CHAT_MODEL_OVERRIDES: JSON.stringify(config.chatModelOverrides),
    LARK_ALLOWED_CHAT_IDS: config.allowedChatIds.join(","),
    LARK_PROGRESS_CARDS_FOR_ALL_GROUPS: config.progressCardsForAllGroups === false ? "0" : "1",
    LARK_SESSION_CARDS_ENABLED: config.sessionCardsEnabled === false ? "0" : "1",
    LARK_RECALL_REPLACED_SESSION_CARDS: config.recallReplacedSessionCards ? "1" : "0",
    LARK_COMPACT_CARD_CHAT_IDS: (config.compactCardChatIds ?? []).join(","),
    LARK_PROGRESS_CARD_CHAT_IDS: (config.progressCardChatIds ?? []).join(","),
    LARK_ALLOWED_SENDER_IDS: config.allowedSenderIds.join(","),
    LARK_ANY_SENDER_CHAT_IDS: config.anySenderChatIds.join(","),
    LARK_CHAT_MENTION_SENDER_IDS: JSON.stringify(config.chatMentionSenderIds ?? {}),
    LARK_REQUIRE_BOT_MENTION: config.requireBotMention ? "1" : "0",
    LARK_COMMAND_SENDER_IDS: config.commandSenderIds.join(","),
    LARK_GROUP_CARD_ADMIN: JSON.stringify(config.groupCardAdmin ?? null),
    LARK_ALLOW_UNCONFIGURED_CHATS: config.allowUnconfiguredChats ? "1" : "0",
    LARK_ACCEPTED_MESSAGE_TYPES: config.acceptedMessageTypes.join(","),
    LARK_ACCEPT_GROUP_MESSAGES: config.acceptGroupMessages ? "1" : "0",
    LARK_ENABLE_DOC_COMMENTS: config.enableDocComments ? "1" : "0",
  };
}
