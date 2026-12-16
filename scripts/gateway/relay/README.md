# 共享一个飞书机器人

同一应用只保留主网关的一条飞书事件订阅。主网关继续用原有的 `event +subscribe` 收原始事件，业务服务主动连接主网关。各实例使用独立的 stateDir 和看板端口。没有配对文件和 `relayFile` 时默认独立运行。显式 `relayFile` 优先。

## 用 IP 配对

1. 两端更新到支持配对的版本，在仓库根目录执行 `npm ci --prefix scripts/gateway/relay --ignore-scripts`。保留各自的飞书 API 和业务配置，关闭 `pollUserMessages`。停掉子网关原有的飞书订阅。
2. 主网关的私有配置里用 `relayFile` 指向私有 JSON 文件，最小内容为 `{"mode":"master","pairing":true}`。已有主网关保留原规则，增加 `pairing`，重启生效。默认监听 `0.0.0.0:47932`，已有 `host` 需允许局域网连接。仅对可信机器开放这个端口。已有明文回环客户端需同步切到 WSS。可沿用 `tls` 证书，否则首次启动用 OpenSSL 自动生成两年有效的证书，Windows 支持标准路径的 Git 自带 OpenSSL。
3. 子网关无需配置 `relayFile`。运行 `node scripts/gateway/relay/pair.mjs <主网关IP>`。只连接指定地址的 47932 端口。主机本地打开 [观察台](http://127.0.0.1:47931/)，如有自定义端口请替换。两端独立显示本次 TLS 连接的八位配对码。一致时在子网关按回车，主机核对来源和范围，点击「一致，允许配对」。申请两分钟过期。管理操作仅限主机本地。
4. 配对成功后按原方式启动子网关。自动读取私有 stateDir 下的 `relay-worker.json`，校验固定证书并重连。消息范围来自已有 chatRoutes 和 topicChatRoutes，卡片范围还包含 progressCardChatIds 和 allowedChatIds。卡片桥可用 `node scripts/gateway/relay/pair.mjs <主网关IP> --board <私有文件路径> <聊天ID>`，只申请指定聊天的卡片。配对不传递飞书密钥或主网关配置。

主网关私有目录的 `relay-identity.json` 含私钥，`relay-paired.json` 保存授权范围和凭证摘要。子网关文件含独立凭证，均应限制访问。观察台可撤销配对，立即断开并清除该实例的绑定及未确认队列。更换证书、主机地址或扩大授权范围时，先停子网关、处理完队列、撤销旧配对，再移走旧子网关文件并重新配对。撤销后子网关不会自动直连飞书。恢复独立模式前必须确认主网关已停用该机器人。

## 手工配置

1. 在每台参与机器的仓库根目录执行 `npm ci --prefix scripts/gateway/relay --ignore-scripts`。默认独立运行不加载这个依赖。
2. 在私有配置目录为每个 worker 生成独立凭证，例如用 `node -p "require('node:crypto').randomBytes(32).toString('hex')"`。保管好凭证和主网关状态目录，不要放到静态站点、版本库或会话中。
3. 在各自原有网关配置中添加 `"relayFile": "/absolute/path/to/relay.master.local.json"` 或指向 worker 文件的绝对路径。关闭 `pollUserMessages`。保留原有的聊天授权、发件人限制和 Codex 会话路由。两侧使用同一应用身份调用 API。
4. 先停止旧订阅，再启动主网关与子网关。子网关先启动也会重连。独立模式切换回来前，先停用该机器人的主网关。每次修改私有文件后重启对应进程。

主网关示例，替换占位符与示例 ID。给只处理卡片的服务只配 `cardsIn`，不要把整个群交给它。

```json
{
  "mode": "master",
  "host": "127.0.0.1",
  "port": 47932,
  "workers": [
    {"id": "board", "token": "<board-token>", "cardsIn": ["oc_example"]},
    {
      "id": "review",
      "token": "<review-token>",
      "cardsIn": ["oc_example", "oc_review"],
      "threads": [{"chatId": "oc_example", "threadId": "omt_example"}],
      "commands": [{"chatId": "oc_example", "command": "/review"}],
      "chats": ["oc_review"]
    }
  ]
}
```

子网关示例

```json
{
  "mode": "worker",
  "id": "board",
  "token": "<board-token>",
  "url": "ws://127.0.0.1:47932/v1/events"
}
```

跨机器连接必须用 TLS。在主网关设置指定内网地址的 `host` 和 `"tls":{"cert":"/path/cert.pem","key":"/path/key.pem"}`。子网关改用证书对应域名的 `wss://host:47932/v1/events`，私有 CA 用 `"ca":"/path/ca.pem"`。仅允许信任的工作机访问端口。

## 由子网关登记业务路由

主网关只需为每个可信 worker 配置一次身份与授权范围。下例允许子网关在两个群中登记业务路由，主网关不必逐条维护话题和指令。

```json
{"id":"review","token":"<review-token>","allowRoutesIn":["oc_example","oc_review"],"cardsIn":["oc_example","oc_review"]}
```

在子网关的私有 worker 文件中添加以下字段。启用 `registerChatRoutes` 会把该实例已有的 `chatRoutes` 和 `topicChatRoutes` 的整个聊天登记给主网关。在共用群中只接特定话题或命令时，保留默认关闭，并使用 `routes` 明确选择。

```json
{
  "registerChatRoutes": false,
  "routes": {
    "chats": ["oc_review"],
    "threads": [{"chatId":"oc_example","threadId":"omt_example"}],
    "commands": [{"chatId":"oc_example","command":"/review"}]
  }
}
```

改完只需重启对应子网关。SDK 可提供 `getRoutes()` 并调用 `register()` 即时更新。每次发送完整的路由清单，`"routes":{}` 释放动态消息路由，省略 routes 且未启用自动登记则保留原登记。断线和重启保留归属，旧队列不会转投新实例。子网关首次成功注册前，未绑定的普通消息仍走主网关默认处理。主网关静态规则优先。重复占用或越权会拒绝本次整组变更并断开该连接，已有归属不变。卡片绑定独立保留。

`allowRoutesIn` 和 `cardsIn` 分别控制消息和卡片，默认均为空。只有完全信任该子网关接管任意聊天时才将对应字段设为字符串 `"*"`。仅处理卡片的服务只需 cardsIn。

## 路由与交付

- 主网关自己的卡片优先本地处理。其余卡片按已注册的消息 ID 和聊天 ID 交付，不使用聊天默认路由。每个子网关只登记自身卡片。只允许受信服务注册指定聊天内的卡片，同一张卡一旦登记不能被其他子网关认领。子网关仍负责检查绑定、操作者、授权与过期表单。
- 消息依次匹配指定话题（thread_id 或 root_id）、指定聊天中的斜杠指令和整群。未匹配消息与文档评论留在主网关。静态规则负责选择服务，子网关仍执行本地消息准入规则。来自其他服务的卡片需使用同一应用身份才能更新。
- 子网关每 15 秒响应 WebSocket 心跳，断线后重新登记。接收端按事件 ID 去重，处理后确认。未确认事件可能重复投递，业务层须保证幂等。主网关可用时才补送。主网关停机期间没收到的飞书事件无法由本地队列恢复。
- 主网关在私有 stateDir 下的 `relay-state.json` 保存绑定、未确认事件与最近 4096 个确认键。队列上限 2000 条，单条小于 64 KiB，已绑定事件保留 24 小时。配置范围内先于卡片注册到达的点击最多等 60 秒。超限或写盘失败会报错，不转给其他会话。状态文件包含聊天正文，应限制文件访问。稳定使用原 worker ID，撤销权限时同时撤销其配置，避免将旧 ID 分配给新服务。
- 看板运行状态包含 `relayMode`，主网关另提供 `relay.online`、`relay.workers` 和 `relay.pending`。切换时检查订阅、注册数量、消息归属和队列回落，再用非执行性消息验证回复。

## 业务服务接入

Node 服务可调用 `worker.mjs` 的 `connectWorker(config, {cards, receive, status})`。cards 返回 `[{chatId, messageId}]`，绑定变化时调用返回对象的 register()。receive(raw, key) 完成后发 ACK，异常会断开等待重试。调用方等待 done 后退避重连，停机时调用 close()。通用 Codex 子网关已包含这些逻辑。

其他语言可启动 `node scripts/gateway/relay/card-bridge.mjs /private/worker.json`，仅给它配置卡片范围。使用 UTF-8 NDJSON 管道，关闭 stdin 会断开。父进程负责重启与退避。

| 方向 | 帧 |
| --- | --- |
| 发给桥接进程 | `{"type":"register","cards":[{"chatId":"oc_example","messageId":"om_example"}]}` |
| 来自桥接进程 | `{"type":"status","online":true}` |
| 来自桥接进程 | `{"type":"event","key":"opaque","event":{"type":"card.action.trigger","message_id":"om_example"}}`，示例省略操作者与表单 |
| 业务受理或识别重复后发送 | `{"type":"ack","key":"opaque"}`，原样返回 key |

## 验证

在仓库根目录执行 `npm --prefix scripts/gateway run check` 和 `npm --prefix scripts/gateway run test:relay`。测试使用临时目录、回环连接和模拟飞书及 Codex 进程。

## English quick reference

Run `npm ci --prefix scripts/gateway/relay --ignore-scripts`. Point each gateway's private `relayFile` at one of the examples above and disable `pollUserMessages`. Use one random token per trusted worker, a distinct state directory per instance, and WSS with a verified certificate outside loopback. Stop existing subscriptions before starting the master. Workers open outbound connections and retain their own sender and session policies.

Grant a worker `allowRoutesIn` for messages and `cardsIn` for cards. Each accepts a list of chat IDs or an explicit `"*"` for a fully trusted worker. Workers can register their own `routes` with chats, threads and commands. Set `registerChatRoutes` to true to claim all chats from the worker's existing chatRoutes and topicChatRoutes. Send an empty routes object to release dynamic message routes. Disconnects retain ownership. Conflicting claims are rejected atomically.

Card IDs are pinned to a worker within its allowed chats. Messages use topic, scoped command, then chat rules. Unmatched messages and document comments stay local. The master keeps unacknowledged events for up to 24 hours, up to 2000 events below 64 KiB each. Protect the state directory because the queue contains message text. Handlers must tolerate duplicate delivery. Events missed by the upstream subscription cannot be recovered by this queue.
