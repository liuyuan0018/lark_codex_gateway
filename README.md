<div align="center">
  <img src="assets/logo.png" width="96" alt="Feishu Codex Gateway logo" />
  <h1>Feishu Codex Gateway</h1>
  <p><strong>Codex Agent integration and management for Feishu conversations.</strong></p>
  <p>
    Provides message routing, Agent task lifecycle management, reply governance, and end-to-end observability.
  </p>

  <p>
    <a href="README.md"><strong>English</strong></a> ·
    <a href="README.zh-CN.md">简体中文</a>
  </p>

  <p>
    <a href="https://github.com/liuyuan0018/lark_codex_gateway/actions/workflows/secret-scan.yml"><img src="https://github.com/liuyuan0018/lark_codex_gateway/actions/workflows/secret-scan.yml/badge.svg" alt="Secret scan" /></a>
    <img src="https://img.shields.io/badge/Node.js-%E2%89%A518-339933?logo=nodedotjs&logoColor=white" alt="Node.js 18 or newer" />
    <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows-555" alt="macOS and Windows" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  </p>
</div>

> [!IMPORTANT]
> This gateway is local-first. It stores message content, business IDs, Codex task IDs, and downloaded attachments on the host machine. Keep its configuration and runtime directory private.

## Purpose and scope

This Plugin establishes a managed connection between Feishu conversations and Codex Agents. Standardized routing and task lifecycle management allow existing Agents, Skills, and tools to serve multiple Feishu conversations. The Plugin does not replace `lark-cli`, duplicate general Feishu API capabilities, or contain domain-specific diagnostic logic.

## Responsibility boundaries

| Component | Responsibility |
| --- | --- |
| `lark-cli` | Authenticates user and Bot identities and provides atomic Feishu operations: receive and read messages, download resources, send or recall messages, and call Feishu OpenAPI. |
| Gateway Plugin | Maps chats and topics to Codex tasks, manages task reuse and queues, prepares message context, controls replies, and records every stage by `eventId`. |
| Codex Agent | Interprets intent, determines whether a response is required, investigates the request, and executes the requested work. |
| Project Skills and tools | Provide domain-specific workflows and execution capabilities. Domain behavior is defined here rather than in the gateway. |

The gateway delegates Feishu operations to `lark-cli`. Its send and recall tools are controlled gateway entry points that add route restrictions, approval, idempotency, and observability to the underlying `lark-cli` operations.

## Core responsibilities

| Capability | What it does |
| --- | --- |
| 🧭 Deterministic routing | Maps each ordinary group message thread and each topic to a persistent Codex task by default. |
| ⚡ Session-level concurrency | Preserves order inside one Codex task while different tasks run in parallel. |
| 🖼️ Attachment handoff | Uses `lark-cli` to download Feishu resources, then gives their local paths to the Agent. |
| 🧠 Context control | Sends only the current message to reused tasks unless the user explicitly asks for earlier chat history. |
| ✋ Reply approval | Holds selected topic replies for dashboard approval; operators can approve or reject them. |
| 🤫 Intentional silence | Records `[NO_REPLY]` as a successful Agent decision instead of looking like a dropped message. External-app build/runtime failure cards are always actionable and must not be silenced. |
| 🔍 End-to-end observability | Uses the Feishu `eventId` as the problem ID across receive, queue, Codex, approval, send, and failure stages. |
| 🛡️ Duplicate and conflict protection | Coalesces the same `messageId` across Bot events and user polling, retries transient Codex active-writer conflicts with bounded backoff, and recreates invalid persisted session references. |
| ↩️ Managed Bot operations | Applies gateway policy and observability when `lark-cli` sends or recalls Bot messages. |

## Architecture and message flow

```mermaid
flowchart LR
    F["Feishu conversations"] <--> L["lark-cli<br/>Feishu identities and API operations"]
    L --> G["Gateway<br/>routing, Agent tasks, queues, context"]
    G --> A["Codex Agent<br/>analysis and execution"]
    A --> K["Project Skills and tools"]
    A --> R{"Reply decision"}
    R -->|"[NO_REPLY]"| O["Record no reply"]
    R -->|"Reply"| P["Gateway policy<br/>approval and destination checks"]
    P --> L
    G --> D["Dashboard<br/>eventId timeline"]
    O --> D
    P --> D
```

### Share one bot across services

The default mode is standalone. To share a bot, enable `{"mode":"master","pairing":true}` in the master's private `relayFile`. Run `node scripts/gateway/relay/pair.mjs <master-IP>` on the worker, compare the codes and approve on the master's local dashboard. Only the master subscribes to Feishu. Each service validates actors, sessions and actions and uses its own Feishu API access. See [pairing, manual configuration and delivery guarantees](scripts/gateway/relay/README.md).

## Routing rules

| Route | Inbound identity | Requires `@Bot` | Codex task | Reply behavior |
| --- | --- | --- | --- | --- |
| Ordinary group in `allowedChatIds` | Bot event | Yes to start a discussion | One task per message thread | Replied in the message thread |
| Fixed route in `chatRoutes` | Bot event | Yes for each direct group request or to start a thread | Existing task from configuration | Thread replies by default, optionally reply in the group |
| Topic chat, or opted-in regular chat, in `topicChatRoutes` | Authorized-user polling of user and external-app messages | No | One task per topic/root message by default; `sessionScope: "chat"` shares one task for the whole chat | Approval by default; configurable per route |
| Document comment | Feishu event | Event-dependent | Top-level `threadId` | Sent immediately |

An unknown ordinary group is accepted only when its Bot event explicitly mentions the current Bot. The gateway then adds that `chat_id` to the active private configuration. Unknown groups are never added to user-identity polling.

After the Bot replies, the gateway remembers that group message thread for follow-ups. If Feishu only delivers group messages that mention the Bot, follow-ups also need a mention. Groups explicitly configured to share a Codex task still share it and receive replies in the corresponding message thread.

## Requirements

- macOS or Windows
- Node.js 18 or newer
- Codex CLI and the Codex desktop app
- `lark-cli`, configured for a Feishu/Lark application
- A Feishu Bot that is already a member of every chat it needs to reply to

## Quick start

### 1. Install the Codex Plugin

```bash
codex plugin marketplace add liuyuan0018/lark_codex_gateway --ref main
codex plugin add lark-codex-gateway@lark-codex-gateway
```

Restart the Codex desktop app after adding the marketplace. Use a new Codex task so the installed Skills and gateway tools are loaded.

### 2. Configure Feishu identities

Configure the application and authorize the user on this machine. `lark-cli` owns both identities: the user identity reads configured topic chats and the Bot identity sends replies. The gateway does not store their credentials.

```bash
lark-cli config init --new
lark-cli auth login --domain all
```

Do not copy token files from another computer.

### 3. Create the private gateway configuration

Copy [`config.example.json`](config.example.json) to the platform-specific private location and replace every placeholder:

| Platform | Configuration path |
| --- | --- |
| macOS | `~/Library/Application Support/lark-codex-gateway/config.json` |
| Windows | `%APPDATA%\lark-codex-gateway\config.json` |
| Linux | `${XDG_CONFIG_HOME:-~/.config}/lark-codex-gateway/config.json` |
| Development checkout | `config.local.json` |

You may also set `LARK_CODEX_GATEWAY_CONFIG` to an explicit path. On macOS, restrict the file after creating it:

```bash
chmod 600 "$HOME/Library/Application Support/lark-codex-gateway/config.json"
```

The bundled MCP configuration uses `user://lark-codex-gateway/config.json`, which resolves to the platform-specific private path above. MCP initialization and tool calls never start the gateway. To apply changes to a running gateway, run `restart`. Reload the Codex Plugin when changing `LARK_CODEX_GATEWAY_CONFIG` or switching to a different configuration path.

### 4. Start the gateway manually

From the plugin root, run `node scripts/service.mjs start` to receive Feishu events. Use `node scripts/service.mjs status` to check the service and `node scripts/service.mjs stop` to stop it.

Open [http://127.0.0.1:47931](http://127.0.0.1:47931) and confirm that the gateway is connected and polling is running.

To install a later release:

```bash
codex plugin marketplace upgrade lark-codex-gateway
codex plugin add lark-codex-gateway@lark-codex-gateway
```

Restart the Codex desktop app and use a new task after updating.

## Configuration

Start with [`config.example.json`](config.example.json). The most important fields are:

| Field | Purpose |
| --- | --- |
| `codexWorkdir` | Project directory used by Codex. Must exist on the current machine. |
| `codexModel` | Model passed to Codex App Server. |
| `codexCliCommand` | Defaults to `auto`. Before each Windows Codex child process starts, prefer a running desktop executable, then probe installed versions with `--version` and select the highest runnable version. If no versioned candidate works, check the legacy fixed executable, then the npm entry point. Previously configured desktop paths are rediscovered too; other custom commands are preserved. Rediscover and retry once only on spawn `ENOENT`, never replay an already started request. Startup logs include the selected path and version. |
| `codexReasoningEffort` | Reasoning effort used for new and resumed turns. |
| `allowedChatIds` | Ordinary chats that may enter through explicit Bot events. |
| `commandSenderIds` | Users whose explicit `@Bot` requests must receive a Codex response. |
| `progressCardsForAllGroups` | Defaults to `true` for all authorized groups. Grants no chat access. |
| `compactCardChatIds` | Use compact cards in these groups without changing thread routing. More contains history, session ID and reply input. |
| `progressCardChatIds` | Additional chat IDs. Defaults to an empty list. Direct chats require an explicit ID. |
| `sessionCardsEnabled` | Defaults to `true`. Set to `false` to keep a separate progress card for each request. |
| `chatRoutes` | Fixed ordinary-chat bindings to existing Codex task UUIDs. Set `replyInThread: false` to send standalone group messages without quotes or subtopics. The shared card shows progress or the result. Expand More for history, session ID and a reply field that submits on Enter. |
| `topicChatRoutes` | Threaded polling configuration, including optional regular-chat opt-in, project Skill, initialization prompt, reply approval policy, and `sessionScope` (`thread` by default or `chat` to share one Codex task across the whole chat). Each route can override `codexModel` and `codexReasoningEffort` independently for new and resumed turns. |
| `pollUserMessages` | Enables user-identity polling for `topicChatRoutes` only. It accepts user and external-app messages while excluding this gateway Bot's own messages. |
| `pollIntervalMs` | Delay between topic-chat polls; defaults to `5000`. |
| `groupContextMessages` | Maximum earlier messages attached when the current message explicitly requests history. |
| `enableDocComments` | Enables document-comment handling; disabled by default. |

### Task progress cards

In groups, the gateway replies to the last bot mention in a batch with a new card for the same discussion and session. After saving the new message ID it makes the previous card read-only. Compact group cards (`compactCardChatIds` or `replyInThread: false`) always keep earlier results read-only. For other groups, set `recallReplacedSessionCards` to `true` in private configuration to recall that card instead, with a read-only fallback if recall fails. In-card replies, unmentioned follow-ups and direct chats update in place. It shows the session ID, the current activity or plan step, and the latest message with its author and time. The card fills the available width and keeps the reply field and button on one line. During single-sender turns the card also shows the active step name and latest filtered public progress update. Neither is saved to the discussion, and both disappear when the turn ends. The latest reply is fully expanded at the card root with up to five native tables. Up to seven earlier messages appear newest first in a collapsed panel, with tables shown as labelled text. Chat text supports bold and inline code. Integrations can pass a participants array of role and name pairs alongside the title. These labels do not notify anyone. The gateway uses native Codex events and combines routine updates every two seconds. Questions and final states update immediately. No extra model calls are needed.

To limit cards to selected chats, set `progressCardsForAllGroups` to `false`, add chat IDs to `progressCardChatIds` and restart the gateway. Direct chats always require an explicit ID. Allow the bot to send and update shared cards and enable the `card.action.trigger` long-connection callback in Feishu Developer Console. The gateway uses its existing subscription.

- A direct bot message or an explicit group mention starts a card. Accepted follow-ups can reuse it. The gateway skips batches spanning discussions, routes requiring reply approval, polling, document comments and chats with replies disabled.
- The latest requester can reply on the card. During a turn the gateway uses `turn/steer`. When idle it resumes the same session. A stale binding cannot create a replacement session. Requests from chat use the same card for the final answer. A separate reply is sent only if no session card is available, delivery fails, or the answer exceeds card capacity.
- Questions appear one at a time and expire after five minutes each. Secret questions stay off the card. By default only the current requester can stop a task. Set `groupCardAdmin` with `openId` and display `name` in private configuration to allow that account to reply, answer and stop tasks on authorized group session cards. The gateway checks the operator ID and preserves the original requester and session binding. Direct chats are unaffected. Mixed-sender batches omit questions and stop controls.

Keep `state.json` private. Its `sessionCards` entries include route and sender identifiers, up to eight recent messages, and callback IDs for deduplication. Bindings expire after 14 days. On restart the gateway removes invalid bindings, marks unfinished turns interrupted and retries failed card updates without replaying tasks. Health reports `sessionCardsEnabled` and `sessionCardCount`.

### Topic route example

```json
{
  "chatId": "oc_replace_with_topic_chat_id",
  "threadTitlePrefix": "Support topic",
  "replyApprovalRequired": true,
  "allowRegularChat": false,
  "sessionScope": "thread",
  "skillName": "incident-triage",
  "initializationPrompt": "Act as the support assistant for this chat. Handle one topic per Codex task."
}
```

The configured project Skill must exist at `<codexWorkdir>/.agents/skills/<skillName>/SKILL.md`. A new `thread`-scoped task receives that Skill, the short initialization prompt, and a one-time snapshot of its topic. A `chat`-scoped route creates one shared task for the chat and injects the Skill and initialization prompt once; later messages reuse the task without creating per-message tasks.

## Dashboard and operations

The loopback dashboard shows:

- gateway, polling, and Codex queue health;
- active Codex tasks and current Feishu event IDs;
- inbound, internal, outbound, ignored, and failed records;
- downloaded attachment counts and sizes;
- pending replies with **Approve** and **Reject** actions;
- one-click copying of the Feishu `eventId` problem ID.

The MCP server exposes gateway-management tools for status, event search, proactive Bot messages, and Bot-message recall. Sending and recall still run through `lark-cli`; the gateway adds `allowedChatIds` / route enforcement and observable results. Use the existing `lark-cli` Skills directly for general Feishu operations that do not require gateway routing or reply management.

A Feishu chat message is processed only once even if it arrives through both the Bot event stream and user polling; each `eventId` remains available for tracing. When a Codex task temporarily has an active writer, the gateway retries inside the same session queue and does not send a failure notice before the bounded retry budget is exhausted. IM replies and proactive messages that receive an explicit HTTP 429 response reuse the original idempotency key for bounded backoff retries without running Codex again. A dashboard manual retry clears the saved record for that `messageId` once, creates a fresh outbound idempotency scope, and re-enters the normal inbound pipeline.

While a Codex turn is running, later messages from the same ordinary group message thread can be coalesced into the next turn. Topic chats follow their configured session scope, and direct chats batch per chat. The batch preserves message order and per-message observability/reactions, and sends one combined reply against the newest message. Batches are capped at 20 messages and the configured input-character budget; overflow remains queued for a following turn. Document comments are processed individually.

For each accepted chat message, the Bot first adds an `OK` reaction to show that the gateway received and queued it. The reaction switches to `Typing` when the message obtains its Codex session execution slot. The status reaction is removed when Codex completes, or switches to `ERROR` when processing fails. Duplicate and filtered messages, as well as document comments, do not use these status reactions.

### Service commands

```bash
node scripts/service.mjs start
node scripts/service.mjs status
node scripts/service.mjs restart
node scripts/service.mjs stop
```

Codex MCP clients reuse the running gateway. Apply configuration changes with `restart`. Lifecycle commands are serialized per dashboard port. Restart stops incoming traffic, drains accepted work and outgoing replies, and starts the replacement after the old process exits and releases the port.

For foreground diagnostics:

```bash
node scripts/run-gateway.mjs
```

## Message context and attachments

- Reused Codex tasks receive only the current Feishu message by default.
- A direct Feishu reply includes the one message it replies to.
- Earlier group or topic history is included only when the current message explicitly asks for it, such as “use the logs above” or `#带上下文`.
- New topic tasks receive a one-time initial snapshot, limited to 32 resources and 250 MiB.
- Topic assignments retain the original topic message and sender. Every turn also receives a stable `cases/<setupId>/` directory for a durable `case-state.md` and collected evidence, so long investigations can resume without rediscovering targets and log ranges.
- A message can provide up to eight images, each limited to 20 MiB.
- Downloaded files remain inside the private gateway state directory.

## Provider environment

Before Codex starts, the gateway reads the active `model_provider` and its `env_key` from `~/.codex/config.toml`. If the variable is missing from the gateway process, Windows reads it from the user environment and macOS reads it from `launchctl`. Only the Codex child process receives the value.

Provider keys are never written to gateway configuration, event records, or logs.

## Runtime data and migration

| Platform | Runtime directory |
| --- | --- |
| macOS | `~/Library/Application Support/lark-codex-gateway/` |
| Windows | `%LOCALAPPDATA%\lark-codex-gateway\` |
| Linux | `${XDG_STATE_HOME:-~/.local/state}/lark-codex-gateway/` |

The directory contains local state, traffic history, logs, downloaded attachments, and per-topic case evidence. Do not commit or share it.

For a normal machine migration:

1. Stop the old gateway.
2. Install and authorize `lark-cli` on the new machine.
3. Copy only the private configuration, then update machine-specific paths and Codex task UUIDs.
4. Do not copy `state.json` unless the referenced Codex tasks also exist on the new host.
5. Start the new gateway and keep only one host active for the same Feishu application.

## Security

- The dashboard binds to `127.0.0.1` by default and has no authentication. Never expose it directly to a LAN or the Internet.
- Keep Feishu credentials in `lark-cli`; never put them in this repository.
- Keep private prompts, chat IDs, user IDs, task IDs, message traffic, and downloaded resources out of public issues.
- Run a secret scanner against the complete Git history before publishing a fork.
- If a credential was committed, rotate or revoke it before rewriting Git history.

See [SECURITY.md](SECURITY.md) for reporting guidance.

## Development

Run syntax checks and the local test suite:

```bash
npm --prefix scripts/gateway run check
```

The repository's GitHub workflow scans every push and pull request with Gitleaks.

## License

[MIT](LICENSE)
