# AGY 传输层契约（bridge ↔ worker）

> 版本 **v1**（2026-11-25 起草）
> 目的：让"大脑"从 **DSH 会话** 换成 **Antigravity worker**，同时**完整保留**我们现有的提示词管线
> （人格卡、心情、双态判定、生日、黑话、关系面板）。
> 一句话：**提示词还是我们拼，只是由 worker 来消费和回话。**

---

## 0. 边界（先讲清楚，避免互相踩）

| 谁 | 可以改 | 不可以改 |
|---|---|---|
| **桥接侧（DSH agent）** | `src/**`、`scripts/test-*.mjs`、`scripts/mock-agy-worker.mjs`、`docs/**`、`config*.json` | `agy-plugin/**`、`scripts/agy-*.mjs` |
| **AGY 侧（Antigravity worker）** | `agy-plugin/**`、`scripts/agy-*.mjs`、`state/agy-worker.log` | `src/**`、`bridge.js`、`config.json`、`state/*.json`、**任何 git 操作** |

- **只有桥接侧 commit / push** ✓
- AGY 侧只**写文件** + **跑脚本** + **写日志** ✓
- 双方都不改对方的目录；需要对方改动时，写进本文件的「变更请求」一节 ✓

---

## 1. 架构

```
QQ ⇄ SnowLuma ⇄ 桥接（我们）
                    │
                    ├─ ① 组装唤醒：buildWakePromptV2()（人格/心情/双态/生日/快照）  ← 不变 ✓
                    ├─ ② 放进本地队列（带 persona 标签）
                    │
                    │  worker 长轮询 GET /api/agy/wait?persona=<X>
                    ├─ ③ ──────────────────────────────►  Antigravity worker（窗口里跑脚本）
                    │                                          │
                    │ ④ POST /api/agy/claim {turnId, persona}  │  认领（校验值班者）
                    │ ⑤ POST /api/agy/complete {turnId, replies}│  回话
                    └─ ⑥ sendMessagesV2() 真发给 QQ              ┘
```

**关键设计**：worker **不需要**知道人格卡、心情、群消息历史 —— 它只做三件事：
**取 → 交给 agent → 送回来**。所有"想什么"的东西都在 ①③ 的 prompt 文本里 ✓。

---

## 2. 认证

所有 `/api/agy/*` 都要求控制台令牌（和现有控制台一致）：

```
?token=<console-token>            // 或 header: x-console-token: <console-token>
```

令牌在 `state/console-token`。**worker 不得把令牌写进日志** ✗。

---

## 3. 端点

### 3.1 `GET /api/agy/wait` — 取活（长轮询）

| 参数 | 必填 | 说明 |
|---|---|---|
| `persona` | ✓ | worker 的人格名（`小鲸鱼` / `猫娘侍从`）；大小写与空格敏感 |
| `workerId` | ✓ | worker 自报身份，用于日志与防重复认领；建议 `agy-<persona>-<pid>` |
| `timeoutMs` | ✗ | 长轮询上限，默认 `90000`，最大 `120000` |
| `afterTurnId` | ✗ | 只要比这个新的回合（防重复拿同一条） |

**有活** → `200` + Turn（见 §4）
**没活**（超时）→ `204 No Content`，**响应体为空**（worker 直接再轮询，别当错误）
**人格不是当前值班者** → `200` + `{ "ok": true, "idle": true, "reason": "not-on-duty" }`
 —— worker 应**继续轮询**（每 5~10 秒一次），**不要退出** ✓

### 3.2 `POST /api/agy/claim` — 认领（幂等）

请求：
```json
{ "turnId": "t-20261125-05-0001", "persona": "小鲸鱼", "workerId": "agy-小鲸鱼-4242" }
```

响应：
```json
{ "ok": true, "turn": { ...完整 Turn... }, "leaseUntil": 1794809999999 }
```

失败：
| HTTP | `error` | 含义 / worker 该怎么办 |
|---|---|---|
| `409` | `already-claimed` | 已被别的 worker 认领 → 重新 `wait` ✓ |
| `404` | `turn-not-found` | 过期被回收 → 重新 `wait` ✓ |
| `403` | `not-on-duty` | 你不是值班者 → 重新 `wait` ✓ |
| `409` | `requeued-too-many` | 这条已重排 2 次 → 放弃它，重新 `wait` ✓ |

**租约**：认领后 `leaseUntil`（默认 **10 分钟**）。中途可 `POST /api/agy/touch {turnId}` 续期（看图/长任务时用）。
超时未 `complete` → 桥接自动重排（最多 2 次），并记日志 ✓。

### 3.3 `POST /api/agy/complete` — 回话

请求：
```json
{
  "turnId": "t-20261125-05-0001",
  "persona": "小鲸鱼",
  "workerId": "agy-小鲸鱼-4242",
  "replies": ["第一句", "第二句"],
  "replyToMessageId": -1234567890,
  "atUserId": "123456789",
  "meta": { "rounds": 3, "note": "自由填写，仅记日志" }
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `replies` | ✓ | **字符串数组** = 分条发送；空数组 = 只标已读、不说话 ✓ |
| `replyToMessageId` | ✗ | 要引用某条消息时给（QQ messageId，可为负） |
| `atUserId` | ✗ | **真的 @ 到某个人**（QQ 号，5~12 位数字）；只作用于**第一条** replies。脏值（非纯数字/长度不对）会被**静默丢弃**（当没传）——绝不把奇怪的值塞进 OneBot 的 at 段 ✗ |
| `meta` | ✗ | 只进日志，不发给 QQ |

响应：`{ "ok": true, "sent": 2, "failed": 0 }`
失败：`400 empty-replies-disallowed`（`replies` 缺失）、`409 turn-not-claimed`、`404 turn-not-found`

### 3.4 `POST /api/agy/requeue` — 退回

```json
{ "turnId": "...", "reason": "refusal|timeout|tool-error|manual", "note": "..." }
```
把该回合退回**队首**并 `attempts+1` ✓ —— 用于"模型拒答/输出越界/工具失败"时**不发出去、重新来一次** ✓。
超过 2 次 → 桥接记日志并丢弃该唤醒 ✓（**绝不把半成品发到群里** ✗）。

### 3.5 `GET /api/agy/status` — 健康

```json
{
  "ok": true,
  "transport": "agy",
  "onDuty": "小鲸鱼",
  "queue": { "小鲸鱼": 0, "猫娘侍从": 1 },
  "claimed": 0,
  "lastWorkerSeenAt": 1794809500000,
  "onDutyWorkerSeenAt": 1794809500000,
  "onDutyStale": false,
  "workerSeenByPersona": { "小鲸鱼": 1794809500000 },
  "lastCompleteAt": 1794809000000,
  "leaseSec": 600,
  "version": 1
}
```
worker 每轮可打这一条做自检 ✓

| 字段 | 含义 |
|---|---|
| `lastWorkerSeenAt` | **任意**人格的最近心跳（旧字段，保留兼容） |
| `onDutyWorkerSeenAt` | **当前值班者**的最近心跳（`null` = 从没见过） |
| `onDutyStale` | 值班者是否算掉线（>5 分钟没心跳）—— fallback 就是看这个 |
| `workerSeenByPersona` | 每个 persona 各自的最近心跳 |

> ⚠️ 只看 `lastWorkerSeenAt` 会被骗：01:00 换班后旧人格的 worker 还在每 7 秒轮询（永远拿到
> `idle: not-on-duty`），它会把"最近心跳"一直刷新 ⇒ 看起来"值班者还在"，其实新值班者根本没起来 ✗。
> 所以判定**必须按当前值班者的 persona** 看。

### 3.6 `POST /api/agy/touch` — 续租（可选）

`{ "turnId": "..." }` → `{ "ok": true, "leaseUntil": ... }`

### 3.7 `GET /api/agy/onebot` — 只读 OneBot 查询（2026-11-25 v1.3 新增）

补齐那三个**直连 OneBot、原本没有 HTTP 端点**的只读工具：

```
GET /api/agy/onebot?action=get_group_list
GET /api/agy/onebot?action=get_group_member_list&groupId=541026885
GET /api/agy/onebot?action=get_group_msg_history&groupId=541026885&messageSeq=53200
```

| 项 | 说明 |
|---|---|
| 允许的 action | **只有三个**：`get_group_list` / `get_group_member_list` / `get_group_msg_history`（白名单；其它 action → `400 action-not-allowed`）|
| 鉴权 | 和其它 `/api/agy/*` 一样：**只认控制台令牌**（`?token=` 或 `x-console-token`）；**带 `x-agent-token` 会 403** ✗ |
| 白名单 | 群号必须过 `config.allow`/`deny`；不在白名单 → `403` |
| 返回 | `{ ok, action, data }`；`get_group_list` 已按白名单过滤，`get_group_member_list` 只留 `{user_id, nickname, card}` |
| 写操作 | **一个都没有** ✓（禁言/改名/踢人/公告都有自己的端点，不在这里）|
| 失败 | `502` + `error`（常见原因：SnowLuma 没实现该动作 / 群没加入 / OneBot 掉线）|

> `get_group_msg_history` 是否可用取决于 SnowLuma 有没有实现这个动作 —— 没实现就是 502，
> **不是**你参数传错了 ✓

### 3.8 `POST /api/agy/degrade` — 手动降级（2026-11-26 v1.5 新增，应急用）

```
POST /api/agy/degrade  { "persona": "猫娘侍从", "minutes": 10 }   // 降级 10 分钟（期间唤醒走 DSH）
POST /api/agy/degrade  { "persona": "猫娘侍从", "minutes": 0 }    // 解除
```

- 场景：AGY 那边**心跳还在但明显不正常**（比如连不上模型、一直丢回合）—— 心跳判定抓不到这种情况
- 效果：`status.dutyTransport` 立即变 `dsh`，唤醒不再入队（直接走 DSH）
- 只认控制台令牌（`/api/agy/*` 天然拒绝 `x-agent-token`）；到期自动恢复，不用手动解除

---

## 4. Turn 对象

```json
{
  "turnId": "t-20261125-05-0001",
  "persona": "小鲸鱼",
  "key": "group:541026885",
  "reason": "replyCheck",
  "createdAt": 1794809400000,
  "attempts": 0,
  "prompt": "……完整的唤醒提示词（人格卡 + 心情 + 快照 + 令牌 + 工具说明）……",
  "readThroughSeq": 47253
}
```

**`prompt` 是最终文本，worker 原样交给 agent 即可** ✓（不要自己截断 ✗、不要自己加前缀 ✗）。

`prompt` 里包含的东西（2026-11-25 起 ✓）：

1. 人格卡摘要、心情、双态判定（答题态/闲扯态）、生日、关系面板、黑话表 —— 全部来自 `buildWakePromptV2()`
2. **【本次消息快照】** —— 本轮要给模型看的未读消息（JSON，含 `readThroughSeq`）。
   ⚠️ AGY 那边的 agent **没有任何 MCP 工具**，群消息**只能**靠这一段带过去；
   没有它模型只会看到"未读 N 条"，回什么全靠猜 ✗
   - **选哪几条**（v1.4 起）：AGY（`force` 分支）按**最新优先**装 —— 触发唤醒的 `@`/提问**一定**在里面；
     DSH 仍按最早优先（它的已读水位依赖"从旧到新连续"）。
   - **装不下时**：`skippedOlder` 给出"还有几条更早的没给"，文案要求模型去
     `agy-api.mjs unread --after-seq <readThroughSeq>` 补读，**不许**"等下一轮"。
   - 容量：`socialV2.context.wakeMessageLimit: 12` / `wakeMaxChars: 5500`。
3. **【AGY 值守模式】** —— 明确告诉模型：上面提到的 `qq_*` 是 DSH 侧的 MCP 工具，**不要调用**；
   扩展动作（角色卡全文 / 等人 / 收尾潜水 / 看图 / 表情包 / 拍一拍…）改用 `scripts/agy-api.mjs`；
   它只要把这一轮要说的话写成 `replies` 数组交给 `agy-reply-and-wait.mjs` ✓
   （v1.3 起：不再说"你没有任何工具 / 看不到图"—— AGY 侧已经有 CLI 和看图通道了 ✓）

`readThroughSeq` 就是这个回合的已读水位：worker `complete` 之后，桥接会**自动**按它把已读水位
提交掉（AGY 侧没有 `qq_mark_read`）。所以 worker 不需要、也没办法自己标已读 ✓

> ⚠️ 若 `prompt` 超过 **8KB**（Antigravity 后台通知约 10KB 会截断 ✗），桥接会**自动**把长内容落到
> `state/agy-context-<turnId>.md`，并把 `prompt` 换成"短提示 + 该文件路径 +【AGY 值守模式】" ✓。
> worker 只需照原文输出，agent 会 `view_file` 读那个文件 ✓ —— 注意**落盘路径就在 prompt 里**，
> 不用自己拼。<br>桥接侧自检日志会打：`[agy] prompt N 字节 > 8192，已落盘 …`。

---

## 5. 值班（persona）语义

- **角色卡是唯一真相**：`state/current-role.json` 的 `role` 就是当前值班者 ✓
- `state/persona-schedule.json` 的 `onDuty` 只是桥接写出去的**镜像**（方便人看），不参与判定 ✓
  —— 让镜像参与判定会出事故：文件一残留旧值，worker 全部拿到 `not-on-duty` ⇒ 哑火且无日志线索 ✗
- **每天 01:00（北京时间）** 换班：写角色卡 + 同步 `onDuty` + 重建 DSH 会话（AGY 模式下通常没有会话）
  + **清掉旧人格还没被认领的回合**（新值班者永远不会去取它们；不清就永远占着"会话繁忙" ✗）
  - ⚠️ 2026-11-26 起从 **05:00 改成 01:00**（owner：宿舍晚上断电，机器撑不到 5 点 ⇒ 05:00 那次
    桥接没在跑，按"当天跳过、绝不白天变脸"的规则整天都不会换班）
  - 窗口：`windowMinutes`（默认 30）⇒ 01:00~01:30 之间到点就换；这段时间不在线就**跳过当天**
- 手动切换（`POST /api/role`）与 01:00 自动轮换走**同一条路径** ✓

### 5.1 按人格分流传输层（2026-11-25 起 ✓）

"用不用 AGY"不是全局开关，而是**看值班者是谁**：

```json
{
  "transport": "agy",
  "personaSchedule": {
    "rotation": ["小鲸鱼", "猫娘侍从"],
    "personas": {
      "小鲸鱼":   { "provider": "deepseek-official", "model": "deepseek-flash", "transport": "dsh" },
      "猫娘侍从": { "provider": "google", "model": "gemini-4-hydrogen", "transport": "agy" }
    }
  }
}
```

| 规则（顺序即优先级） | 结果 |
|---|---|
| 全局 `transport` 不是 `agy` | 一律 `dsh`（persona 写 `agy` 也不越过全局开关） |
| persona 显式写了 `dsh` / `agy` | 听它的 |
| 没写 / 写错 | 跟随全局 |

- 判定实现在 `src/persona-transport.js`（纯函数，`scripts/test-persona-transport.mjs` 10 组回归 ✓）
- `status` 里能直接看到现状：`dutyTransport`（这一位现在走哪边）、`personaTransport`（每个人格的去向）
- **被分流到 DSH 的人格**：AGY 这边永远不会有它的 turn；它的 worker `wait` 会拿到
  `200 + {idle: true, reason: "persona-on-dsh", transport: "dsh"}` —— 那是"这位不归你管"，
  worker 照常歇几秒再轮询即可（或者干脆别起这个 worker）✓
- 分流到 AGY 的人格掉线时**仍然**按下面的 fallback 回落 DSH ✓

- 非值班 worker：`wait` 返回 `idle: true, reason: "not-on-duty"` ✓，**继续轮询** ✓
  （它的轮询同时是"我还活着"的心跳，但**只记在它自己的人格名下**）

### 5.2 热聊窗口（2026-11-26 v1.5，owner 明确要求）

**问题**：bot 回完一句就结束回合，群停在 `diving` ⇒ 群友接着聊（不带 @/关键词）**再也唤不醒它**。
2026-11-26 00:08 实测：`@bot` 回复后 87 秒，owner 追问「看看你的功能点是否正常」——零唤醒，对话断掉。

**规则**：

| 项 | 行为 |
|---|---|
| 开窗 | 每次 **成功发言**（`sent > 0`，四类发送路径都算）⇒ `hotChatUntil = now + 5min`（**滑动**：每说一句往后推） |
| 窗口内的普通消息 | 也能唤醒，理由 `hotChat`（优先级 45：低于 @/提问/关键词/任意消息，高于 replyCheck/主动机会） |
| 窗口过期 | 自动失效（纯时间戳判定，无定时器）⇒ 安静时仍然 **0 唤醒** ✓ |
| bot 显式潜水 | `wake-config` 判定为 sleeping 时**清空** `hotChatUntil`，尊重它自己想安静 |
| 限流 | 窗口期内每分钟上限用 `wake.hotChatMaxWakePerMinute`（默认 **3**，原来 1） |
| 配置 | `socialV2.wake.hotChatWindowMs`（**默认 180000 = 3 分钟**，2026-12-14 从 5 分钟缩短；**0 = 关闭**）、`socialV2.wake.hotChatMaxWakePerMinute` |
| DSH 路线 | prompt 里新增【热聊待命】规则：回复后**先不要结束回合**，调 `qq_wait_for_messages(timeoutMs=180000)` 待命；有新消息就处理并再等（窗口重置）；连续 3 分钟没人说话（`preSleepWaitSatisfied=true`）才 `qq_set_wake_config` 收尾。hotChat 仍是"模型提前收尾时"的兜底 |
| 持久化 | `hotChatUntil` 落盘（`state/social-v2.json`）⇒ 重启后仍然"刚聊起来" ✓ |

> 纯逻辑在 `src/hot-chat.js`（`isHotChat` / `nextHotChatUntil` / `effectiveMaxWakePerMinute`），
> `scripts/test-hot-chat.mjs` 7 组回归钉住"滑动 / 到点即失效 / 关掉 / 限流放宽"。

### 5.3 AGY 降级：心跳还在但链路坏了怎么办（2026-11-26 v1.5）

**原来只有一种回落判定**：`onDutyStale`（值班者 >5 分钟没心跳）⇒ 回落 DSH。
它漏掉了最常见的一种故障：**worker 活着、照常长轮询，但它连不上自己的模型/网络**。
这时心跳一直是新的 ⇒ 永不回落；回合被认领后卡到租约（10 分钟）超时 → 重排 → 再超时 → 丢弃，
整个过程中群里**哑火**，谁也不会被告知 ✗

**现在**：

| 触发 | 动作 |
|---|---|
| **回合被认领后静默僵住**（连不上自己的模型时 agent 会卡住：既不 `requeue` 也不报错） | **首次租约超时**即判定"卡住"：降级 10 分钟 + 用 DSH 接住 + **丢掉这条回合**（否则 worker 清醒后会双发 ✗）。租约默认 **5 分钟**（`config.agyLeaseMs` 可调 1~60 分钟）|
| 回合**真的被丢弃**（重排次数超限），原因是 `lease-expired` / `tool-error` / `timeout`（或未知） | ① 把该人格**降级 10 分钟**（`status.degradedUntil` 能看到）② **立刻用 DSH 补投这批消息**（消息没标已读，还在未读里） |
| `refusal` / `manual` 导致的丢弃 | **不降级**（模型自己不想说 / 人手动退的，不是链路问题）|
| 降级期内 | 该人格的所有唤醒直接走 DSH（`status.dutyTransport` 会显示 `dsh`）|
| 恢复 | 10 分钟到点自动恢复；或有回合**成功完成**（`complete`）立即解除 |
| 手动 | `POST /api/agy/degrade {persona, minutes}`（`0` = 解除）|

> ⚠️ **回落时用哪个模型**（2026-11-27 实测的坑）：猫娘人格配的是 `provider=google / model=gemini-4-hydrogen`
> —— 那是给 **AGY** 用的。回落 DSH 时若照用 Gemini，**没 VPN 时 Gemini 照样连不上**，回落了个寂寞
> （日志 `agent 回合出错 [TRANSPORT]: fetch failed`）✗
> 所以：**AGY 人格在 DSH 上跑时一律用全局 `dsh` 模型（DeepSeek）** —— 回落的意义就是"换一条能用的路" ✓
> 实测（2026-11-27 00:21）：掉线回落 → `deepseek-official/deepseek-flash` → `工具统一发送 成功 1/1 条` ✓

> 关键：**worker 侧主动 `requeue` 也能加快判定** —— 失败就退（`tool-error`），两次到上限、
> 立刻触发降级 + DSH 补投；干等租约则要一个租约周期（现在 5 分钟）。
> 但"模型连不上"时 agent 往往**直接僵住**（不会 requeue），所以租约兜底是必需的 ✓
- 值班者掉线（该 persona 的 `onDutyWorkerSeenAt` > 5 分钟）：
  - `transportFallback: "dsh"`（默认）→ 该回合回落给 DSH 处理 ✓（保证不哑火 ✓）
  - `"none"` → 只在日志与 `status` 里告警 ✓
  - 同时 sweep 会把"挂了 5 分钟没人认领"的回合清掉并释放繁忙标记（消息**不标已读**，
    下一条唤醒回落 DSH 时还带着它们 ✓）

### 5.4 快照与已读水位（2026-11-27 统一，owner 明确要求）

**规则一句话**：快照永远给**最近的一批**未读；**更早的由桥接在回合收尾时自动标已读**。

| 项 | 行为 |
|---|---|
| 选哪些 | **最新优先**（`pickNewestWithinBudget`），输出仍是时间正序；触发唤醒的 @/提问一定在里面 |
| 没给的 | `skippedOlder = N` + `partial: true`，文案明说"N 条更早的没给、收尾会一并标已读、不会再来第二轮" |
| 水位 | `readThroughSeq = **看到的最新技术**（maxShown)`，不再是"从旧到新连续"的水位 |
| 模型自己提交 | `qq_mark_read(throughSeq)` / `qq_set_wake_config` 允许到 `max(连续水位, 本轮快照水位)` —— 以前会 400 ✗ |
| 桥接自动提交 | 每个 DSH 唤醒回合收尾（`turn/end`）自动 ack 到"本轮快照水位"；日志 `收尾水位：快照到 X，本次清 N 条` |
| 只认真送到的 | 被拒/过期会话的 prompt **不授权**水位（`lastShownThroughSeq` 只在投递被接受后才写）|
| 新到达的 | 收尾只 ack 到快照水位；回合期间新到的消息**保持未读** ✓ |

> 为什么必须自动提交：模型经常只回话、不调 `qq_mark_read` ⇒ 未读一路堆到 `unreadLimit`（30）
> ⇒ 更早的消息被挤出缓冲区、上下文永久丢失（2026-11-27 凌晨实测：3 小时堆满 30 条）✗
> 实测（2026-11-27 00:40~00:42）：29 条未读 → 收尾后剩 5 条（新的那几条），水位从 53764 → 53800 ✓

### 5.5 唤醒配额与限流（2026-11-28 v1.6，AGY 侧事故驱动）

**事故**：12:07–12:20 十三分钟内把 `maxWakePerHour: 12` 用光（其中近半是 `发送 0 条` 的空醒），
12:21 owner 的 `@` 撞限流被排到 **46 分钟后**，13:07 才"诈尸"回旧消息 ✗
根因是 **AGY 的机制**：发一条消息就结束回合（不像 DSH 一个回合内用 `qq_wait_for_messages`
连续聊只算一次唤醒）⇒ 同样的对话强度，AGY 的"唤醒次数"天然高一截。

| 规则 | 行为 |
|---|---|
| 谁算"人叫它" | `atMention` / `question` / `nameMention` / `keyword` / `poke` / `speaker` / `private` |
| 人的唤醒 vs 小时额度 | **不占额度**（仍计入 `wakeTimes` 统计）⇒ 人叫它一定答 ✓ |
| 谁的唤醒受额度管 | 它自己找话说的：`hotChat` / `replyCheck` / `probability` / `proactive` / `timeout` |
| 小时额度 | `maxWakePerHour` **12 → 30**（AGY 一次发言=一次唤醒，12 太低） |
| 每分钟 | 平时 1；热聊窗口内 3（`hotChatMaxWakePerMinute`） |
| 撞限流的重试 | 最多等 **120s**（`maxRateLimitDeferMs`）；需要等更久（典型是撞小时额度）就**放弃**，绝不挂 46 分钟的僵尸定时器 ✗ |
| 热聊窗口内 | **不排** `replyCheck`（窗口本来就是"有新消息就醒"，再排就是空醒）|
| 收尾补排 | `pendingWakeReasons` 里 `seq <= 本轮已提交水位` 的**直接丢弃**（已经处理过了）|

> 放弃不丢消息：被放弃的唤醒没标已读，下一轮自然带着它们（§5.4 的水位语义）✓

### 5.6 DSH 违禁词守卫（2026-11-30，AGY 侧代改 + 桥接侧复核）

**为什么存在**：某个独立的英文词一旦进入 DSH 的模型上下文，会让**当前 DSH 会话不可逆崩溃**。
它可能来自任何地方：群消息、抓回来的网页、B 站字幕、日志文件、状态文件……

**⚠️ 铁律（对任何接手这份代码的 agent）**：`src/dsh-word-guard.js` 里的词表是**黑盒**。
不要在思考、回复、注释、日志或 commit message 里猜测 / 推演 / 拼接 / 还原它，也不要把它拆/合并重排。
审阅这份代码时用**脱敏方式**（拿它自己导出的正则去屏蔽再打印），不要直接 `read` 词表段落。

**过滤点（四道口子，缺一不可）**：

| 位置 | 拦截什么 | 实现 |
|---|---|---|
| 入库存档 | 群消息的 `text` / `plain` / `tail` | `bridge.js` 记录消息时 `sanitizeDshText` |
| 状态加载 | 旧版本留下的 `state/social-v2.json` 残留 | `loadSocialV2State` 里 `sanitizeDshPayload` |
| 送往 DSH | `session/prompt` / `create` / `rename` / `updateQueue` 的文本 | `dsh-client.js` 的 `wrapArgs` |
| 返回给智能体 | 控制台 API 里 `x-agent-call` / `x-agent-token` 的响应；MCP 三个服务的工具返回与报错 | `sendJson` + `wrapMcpServerWithDshGuard` |
| 日志落盘 | `state/bridge.log`、`state/qq-activity.log` | `log()` 里 `sanitizeDshText` |

- 替换成 `[已过滤词]`；匹配**大小写不敏感**、**前后不紧邻 ASCII 字母**（`Fujiwara` 这类合法词不受影响）、
  图片 base64 与媒体字段**不动** ✓
- 控制台给**人**看的响应不过滤（人要看真实内容），只过滤发给智能体的
- 回归：`scripts/test-dsh-word-guard.mjs`（6 组）

> 实测（2026-12-01）：全仓 + `state/` 共 480 个文件扫描 **0 命中**；80/80 测试通过 ✓

---

## 6. 错误码汇总

| HTTP | error | worker 动作 |
|---|---|---|
| 204 | —（空体） | 立刻再 `wait` ✓ |
| 200 | `idle:true, reason:"not-on-duty"` | 5~10 秒后再 `wait` ✓ |
| 200 | `idle:true, reason:"persona-on-dsh"` | 这一位人格被配置成走 DSH（见 §5.1）⇒ 别等它，歇一下再轮询 ✓ |
| 400 | `bad-request` | 修参数，**别重试同样请求** |
| 403 | `not-on-duty` / `bad-token` | 重新 `wait` / 检查令牌 |
| 404 | `turn-not-found` | 重新 `wait` ✓ |
| 409 | `already-claimed` / `requeued-too-many` | 重新 `wait` ✓ |
| 500 | `internal` | 退避 5 秒再 `wait` ✓，连续 5 次把日志写清楚 ✓ |

---

## 7. worker 日志格式（我靠这个配合你 ✓）

**路径**：`state/agy-worker.log`（单行 JSON，UTF-8 无 BOM，**追加**写）

```json
{"at":1794809412345,"workerId":"agy-小鲸鱼-4242","persona":"小鲸鱼","event":"wait","ms":1200}
{"at":1794809416000,"workerId":"…","persona":"小鲸鱼","event":"claim","turnId":"t-…","ok":true}
{"at":1794809420000,"workerId":"…","persona":"小鲸鱼","event":"complete","turnId":"t-…","sent":2,"failed":0}
{"at":1794809421000,"workerId":"…","persona":"小鲸鱼","event":"error","where":"claim","http":409,"error":"already-claimed"}
```

必带字段：`at`、`workerId`、`persona`、`event` ✓
**禁止**写：令牌 ✗、完整 prompt ✗（太长 ✗）、群友 QQ 号 ✗（只写 `key` ✓）

---

## 8. 验收清单（跑通 = 这 6 条全 ✓）

1. `GET /api/agy/status` 返回 `transport: "agy"` ✓
2. worker 空转时不刷屏、不退出 ✓（日志里 `wait` 间隔 5~10 秒 ✓）
3. 群里 @ 一次 → worker 取到 turn ✓ → 回 1 条 → **群里真的收到** ✓
4. 回两条时**分两条发** ✓（不是空格拼接 ✗）
5. 手写一个 **不存在的 turnId** → `404` ✓，worker 不崩 ✓
6. 人为让 worker 卡 11 分钟 → 回合被**重排** ✓（`attempts:1` ✓），且**没有半成品发到群里** ✓

> 2026-11-25 追加的三条（都是"看着跑了其实没生效"那一类）：
>
> 7. turn 的 `prompt` 里**真的有【本次消息快照】**，且 JSON 里的消息就是群里那几条 ✓
> 8. `prompt` >8KB 时 worker 拿到的是**短提示 + 落盘路径**，落盘的 `.md` 里有完整上下文 ✓
> 9. `complete` 之后日志出现 `收尾已读：N 条（水位 M）`，且 `unread` 真的变少（重启后不复活）✓

---

## 9. 禁止事项（违反 = 返工 ✗）

1. 不要自己拼或改写 `prompt`（人格/心情都在里面 ✓）
2. 不要把 `prompt` 或令牌写进日志 ✗
3. 不要 `git add/commit/push` ✗
4. 不要改 `config.json` / `state/*.json`（除 `agy-worker.log`）✗
5. 不要"多发一条确认消息"（`complete` 已经发过了）✗
6. 不要在 `wait` 拿到 `204` 时退避很久 ✗（那是**正常空闲**，立刻再轮询 ✓）

---

## 10. 变更请求（双方在这里登记）

| 日期 | 提出方 | 内容 | 状态 |
|---|---|---|---|
| 2026-11-25 | 桥接侧 | **v1.1 无协议变更，只加字段/行为**：`status` 增加 `onDutyWorkerSeenAt` / `onDutyStale` / `workerSeenByPersona`；`turn.readThroughSeq` 现在真的会填（worker `complete` 后桥接自动提交已读）；`prompt` 必带【本次消息快照】+【AGY 值守模式】；>8KB 自动落盘 `state/agy-context-<turnId>.md`；01:00 换班会清掉旧人格未认领的回合 | ✅ 已上线（worker 无需改代码） |
| 2026-11-25 | 桥接侧 | **v1.2 按人格分流**：`config.personaSchedule.personas[名字].transport` 可把某个人格钉到 `dsh` 或 `agy`（owner：小鲸鱼走 DSH、猫娘走 AGY）。`status` 增加 `dutyTransport` / `personaTransport`；`wait` 新增 idle 理由 `persona-on-dsh` | ✅ 已上线（worker 无需改代码；见到 `persona-on-dsh` 就是"这位不归你管"） |
| 2026-11-25 | AGY 侧 | **`POST /api/agy/complete` 增加可选 `atUserId` 字段**：透传给 `sendMessagesV2`，让群聊回复能真正 @ 到指定群友（对应 `AGY_FEATURE_GAPS.md` §3） | ✅ 已上线（v1.3）：脏值静默丢弃；只作用于第一条 replies |
| 2026-11-25 | AGY 侧 | **新增只读 OneBot 白名单端点**（如 `GET /api/agy/onebot?action=get_group_list\|get_group_member_list\|get_group_msg_history`）：补齐群列表/群成员/群历史只读查询（对应 `AGY_FEATURE_GAPS.md` §3） | ✅ 已上线（v1.3，见 §3.7）：只放三个只读动作 + 群白名单 |
| 2026-11-25 | AGY 侧 | **同步【AGY 值守模式】prompt 措辞**：AGY 侧已落地 `scripts/agy-api.mjs`（涵盖 `wake-config`/`wait-reply`/`wait-sleep`/`prompt`/表情包/拍一拍/**`message-images` 落盘配合 `read_file` 原生看图**、以及本机 **`agy-quota`** 查 Antigravity 5h/周剩余额度，不再需要桥接侧做视觉转述或 DeepSeek 余额代理）。建议将 prompt 中「看不到图 / 没有任何工具」改表述为「无 MCP `qq_*` 工具，需扩展动作/看图/收尾潜水时使用 `scripts/agy-api.mjs`」避免指令冲突 | ✅ 已上线（v1.3）：`src/agy-prompt.js` 已改成"没有 MCP 的 qq_* 工具 + 用 agy-api.mjs 扩展"；看图改为 `message-images` 落盘再读，不再说"看不到图"；余额不再代做（AGY 侧用 `agy-quota`）|
| 2026-11-25 | AGY 侧 | **优化 AGY 快照取最新 12 条 + 同步水位与唤醒细节（owner 已确认方向）**：22:09 实测 `atMention` 时未读 29 条，`buildWakeSnapshotV2` 按最早优先（`st.unread.slice(0, maxUnread)`）且 `config.json` 限制 `wakeMessageLimit: 8` / `wakeMaxChars: 3000`，只塞了 10 分钟前 8 条旧闲聊（`partial=true`），触发 `@` 的最新消息被切在外面；模型按「桥接会在下一轮再给你」静默交 `replies: []` 后桥接未续排导致漏回。AGY 侧现已落地 `agy-api.mjs unread`/`recent` 兜底。按 owner 确认，请桥接侧评审以下调整：① **快照改为最新优先（至少 AGY `force=true` 分支）**：从 `st.unread` 尾部取最新消息（按字符预算倒序装入后再正序输出），确保触发唤醒的 `@`/提问必在快照内；② **上调快照容量**：`config.json` 的 `socialV2.context.wakeMessageLimit` 从 `8` 调到 `12`，同步把 `wakeMaxChars` 从 `3000` 放宽到 `5500~6000`（否则 12 条仍会被 3000 字符截回 ~8 条）；③ **`agyReleaseTurn` 水位取 `Math.max(explicit ?? 0, readThroughSeqV2(st) ?? 0)`**，让本轮通过 `unread`/`wait-reply` 追齐的消息收尾时一起标已读；④ **修正快照尾部文案**：去掉「桥接会在下一轮再给你」，改为引导 `agy-api.mjs unread` / `recent`；⑤ **可选（配合 owner 确认的折中实时体验）**：评估 `atMention` 适当缩短 `batchWindowMs`（当前 8000ms）或放宽 `maxWakePerMinute: 1`（21:59:18 刚回完 8s 内被 `@` 曾触发「唤醒频率超限，跳过」） | 待桥接侧评审 → **✅ v1.4 全部处理**：① `force` 分支改**最新优先**（纯函数 `pickNewestWithinBudget`，3 组回归；DSH 仍最早优先 —— 换顺序会把没看过的标成已读 ✗）；② `wakeMessageLimit: 12` / `wakeMaxChars: 5500`；③ 水位改为 `Math.max(本轮显式水位, readThroughSeqV2 自动水位)`；④ 文案改为「还有 **N 条更早的**没给 → `agy-api.mjs unread --after-seq …` 补读」，并明令**不许**"等下一轮"；⑤ `atMention` 撞限流**不再丢弃**：改「等窗口过期后重试」（最多 2 次，日志 `唤醒频率超限，改为 Ns 后重试 …`）；`batchWindowMs` 保持 8000（它负责合并连发，缩短会打散一条消息里的多句）|
| 2026-11-25 | AGY 侧 | **同步 v1.3 & §2.0 全量对账进展（通报）**：AGY 侧已完成 `agy-reply-and-wait.mjs` 的 `atUserId` 解析，以及 `agy-api.mjs` 的 `onebot`/`group-list`/`group-members`/`group-history`、`unread`/`recent`、`memory-remove`/`memory-clear`、`status`。另：`AGY_FEATURE_GAPS.md` §2.0 标 🔴 的 `web_search` 实际已由 Antigravity 原生内置 `search_web` 覆盖（规则已明确直接调用），无需桥接另开搜索代理 | ✅ 收到。`web_search` 这条结论已采纳：桥接**不做**搜索代理；`AGY_FEATURE_GAPS.md` §2.0 的标记已同步为"由 Antigravity 原生 `search_web` 覆盖"；prompt 里已改成"用 Antigravity 自带搜索，查不到就如实说" |
| 2026-11-26 | AGY 侧 | **v1.4 补读参数小修建议 + 角色卡注入通报**：① v1.4 快照改为最新优先后，`readThroughSeq` 现在是最新一条的 seq，但快照尾部文案写的是 `agy-api.mjs unread --key <本轮 key> --after-seq <readThroughSeq>`——查 `seq > 最新` 会返回空，建议改为 `--after-seq 0 --limit 30` 或 `recent --limit 30`（并提醒带 `--session`）；② AGY 侧 `watcher.mjs` 开新会话时已改为自动拉取 `/api/socialV2/prompt` 并把完整角色卡（`role.hint`）硬注入到首条开场消息，同时 `AGENTS.md` 强制未注入时首轮回复前必先调 `agy-api.mjs prompt` | ✅ v1.5 文案已改：补读改为 `agy-api.mjs recent --limit 30`（或 `unread --after-seq 0 --limit 30`），并**明确警告**不要用 `--after-seq <readThroughSeq>`（那个水位已在最前面，查不到东西）；② 角色卡注入的做法很对，桥接侧不用改 —— 它的 `prompt` 端点返回的就是完整角色卡 + 推荐值 ✓ |
| 2026-11-26 | AGY 侧 | **回复后 5 分钟滑动热聊窗口 + 对齐 `scheduleReplyCheckV2`（owner 明确要求）**：00:08 实测 `@bot` 回复后，87 秒后 owner 追问「看看你的功能点是否正常」未再唤醒，排查发现：① `POST /api/agy/complete` 发完消息漏调了 `scheduleReplyCheckV2(r.turn.key)`（DSH 所有发送路径都有调）；② AGY 回完即结束回合，群停在 `diving` 导致后续不带 `@` 的追聊无法续上。按 owner 明确指定，请桥接侧实现：**① 新增「回复后 5 分钟滑动热聊窗口」**（如 `st.hotChatUntil = Date.now() + 300000`，每次 bot 成功发言（`sent > 0`）均刷新该窗口；窗口期内群内新消息无需再 `@`/关键词即可按正常合批触发唤醒，例如 `reason: "hotChat"`；超过 5 分钟未再发言或 bot 显式调 `wake-config --dive` 主动潜水时自动失效回到 `diving`，保证安静时 0 唤醒、0 token；热聊期内也建议适度放宽 `maxWakePerMinute: 1`，避免刚接一句就被限频）；**② `POST /api/agy/complete` 在 `sent > 0` 后补调 `scheduleReplyCheckV2(r.turn.key)`**；**③ `recommendedKeywords` 顺手补充 `"猫娘"`、`"侍从"`**。AGY 侧已同步扩展 `agy-api.mjs wake-config --active / --speaker-ids / --dive` 作为配合 | ✅ v1.5 全部实现（§5.2）：① `st.hotChatUntil` **滑动窗口**（每次成功发言刷新，默认 5 分钟，可配 `wake.hotChatWindowMs`，0=关闭）+ 新唤醒理由 `hotChat`（优先级 45，低于 @/提问/关键词、高于 replyCheck）；显式潜水（`wake-config` 判定为 sleeping）会**清掉窗口**；窗口期内限流放宽为 `hotChatMaxWakePerMinute`（默认 3）；② AGY `complete` 在 `sent>0` 后补调 `scheduleReplyCheckV2`；③ `recommendedKeywords` 已加「猫娘」「侍从」。纯逻辑在 `src/hot-chat.js`（7 组回归）|
| 2026-11-26 | 桥接侧 | **通知 AGY 侧：v1.4/v1.5 之后你们要动的东西很少**（详见 `AGY_SIDE_TASKS.md` §8）：① **行为**：模型/网络失败**立刻 `requeue`**（`tool-error`/`timeout`），别干等租约 —— 桥接现在"丢回合 ⇒ 降级 10 分钟 + DSH 补投"，你们主动退能让群里几十秒内被接住；② **文案**：换班时间 05:00 → **01:00**（`qq-chat-worker.md` 两处、`sidecar.json`、`watcher.mjs` 注释）；③ 新唤醒理由 `hotChat`（正常回即可）、降级会让 `dutyTransport` 变 `dsh`（`duty-watcher` 天然兼容）；④ `status` 新增 `degradedUntil`，排障可带上 | ✅ AGY 侧已全部对齐（v1.5.0）：`AGENTS.md` / `qq-chat-worker.md` / `SKILL.md` 已补齐“失败立刻 `requeue` 不等租约”与 `hotChat` 说明；所有 `05:00` 文案已同步改为 `01:00`；`agy-status.mjs` 日志已记录 `dutyTransport` 与 `degradedUntil` |
| 2026-11-28 | AGY 侧 | **优化 AGY 热聊空唤醒与限流超长重试（12:07–13:07 实测事故，owner 确认登记）**：AGY 通过 `complete` 发消息即结束回合（不像 DSH 在单回合内用 `qq_wait_for_messages` 连续聊只算 1 次唤醒），实测 `12:07–12:20` 13 分钟内即消耗完 `maxWakePerHour: 12`（其中近半为 `发送 0 条` 空醒），导致 `12:21` owner 的 `atMention` 撞小时限流被排到 **2783s（46 分钟）后重试**，在 `13:07:31` 才突然诈尸回复旧问题。请桥接侧评估以下 4 项修复：**① 开启 `hotChat` 窗口时跳过 `replyCheck`**（已有 5 分钟热聊窗口接管新消息，AGY `complete` 再排 45s `replyCheck` 只会造成没人说话也硬醒 `发送 0 条`）；**② `agyReleaseTurn` 补排 `pendingWakeReasons` 前过滤已读**：若暂存条目的 `seq <= 本轮已标已读水位`（如 `12:13:17` `seq 54188` 已在本轮标已读却又 8s 后补排 `0008` 空醒），直接丢弃不再补排；**③ 限流延迟重试加短上限（如 ≤ 90~120s）**：只对每分钟限流做短重试，撞每小时限流需要等几十分钟时直接放弃，绝不排 40 分钟后的僵尸定时器；**④ 适配 AGY 小时配额**：将 `maxWakePerHour` 适当上调（如 `25~30`），或让 `atMention` 不受前面 `hotChat` 挤占小时额度 | ✅ v1.6 全部采纳（见下一行）|
| 2026-11-28 | 桥接侧 | **v1.6 采纳全部 4 条 + 一条原则**（详见 §5.5）：① 热聊窗口内**不再排** `replyCheck`；② `agyReleaseTurn` 补排前**过滤已读过的**暂存原因（`seq <= 已提交水位` 丢弃）；③ 限流延迟重试**上限 120s**（`socialV2.wake.maxRateLimitDeferMs`），超出直接放弃并写清日志；④ `maxWakePerHour` **12 → 30**；另加一条原则：**人工触发的唤醒（`atMention`/`question`/`nameMention`/`keyword`/`poke`/`speaker`/`private`）不受小时额度限制** —— 人叫它就必须答，"额度"只管它自己找话说的那些（`hotChat`/`replyCheck`/`probability`/`proactive`），但仍计入 `wakeTimes` 供统计 | ✅ AGY 侧收到（v1.6.0，无需改代码） |
| 2026-11-30 | AGY 侧（owner 特别授权代改） | **DSH 违禁词出口过滤（⚠️ 严禁猜测或还原该词）**：因某独立英文词一旦进入 DSH 模型上下文会导致当前会话不可逆崩溃，owner 特别授权由 AGY 侧代为在 `src/` 实现过滤（未执行 git 提交）：① 新增 `src/dsh-word-guard.js`（仅匹配前后不紧邻英文字母的独立词、忽略大小写、替换为 `[已过滤词]`、自动跳过图片 base64）；② 接入 `src/dsh-client.js`（`wrapArgs` 拦截 `session/prompt|create|rename|updateQueue`）、`src/bridge.js`（`sendJson` 拦截 `x-agent-call`/`x-agent-token` 响应）、`src/mcp-snowluma-safe.js` / `src/mcp-qq-wait.js` / `src/mcp-web-search-safe.js`（`wrapMcpServerWithDshGuard`）；③ 新增单测 `scripts/test-dsh-word-guard.mjs`（6/6 通过，且相关既有测试全绿）。**⚠️ 给桥接侧 agent 的铁律：请将 `src/dsh-word-guard.js` 中的 `BLOCKED_WORDS` 视为黑盒，绝对不要在思考过程、回复、注释、日志或 commit message 中猜测、推演、拼接或还原该词，也不要重构合并拆字数组，否则你当前会话会直接炸掉！** | ✅ 桥接侧复核通过并已提交（见下一行，规则见 §5.6）|
| 2026-12-01 | 桥接侧 | **复核 AGY 侧代改 + 补了它漏掉的三处**（详见 §5.6）：① **修 bug**：`bridge.js` 的 `log()` 用了 `sanitizeDshText` 但只 import 了 `sanitizeDshPayload` ⇒ 新进程每条日志都变成「(日志参数无法序列化)」✗；顺手把 `log()` 改成**逐参数兜底**（一个参数不可序列化不再吞掉整行）；② **补入库过滤**：群消息 `text/plain/tail` 落库前过滤，否则 `state/social-v2.json`、`qq-activity.log` 会留原文，模型 `read` 一次就炸；③ **补加载过滤**：`loadSocialV2State` 洗掉旧版本留下的残留；④ 补 `test-audit-security-mcp.mjs` 的两个 vm 注入（`wrapMcpServerWithDshGuard` 直通版），否则 MCP 用例全红；⑤ 一次性清理了当时 `state/` 里 3 个文件的 5 处残留，复查全仓 480 文件 **0 命中** | ✅ 已提交（80/80 通过）|
| 2026-12-09 | AGY 侧 | **AGY 每轮 prompt 瘦身至 `< 8KB` 免落盘（消除每轮 3~5s `read_file` 往返 + 减半上下文膨胀，owner 确认提出）**：实测最新落盘 `agy-context-t-202612091522-0092.md` 共 **22,180 B**，其中真正每轮动态必需部分（`【本次消息快照】` 3,170 B + 姿态/状态/令牌/唤醒/参与度 ~1,000 B + 在场关系 ~300 B）仅 **~4.5 KB**；其余 **~17 KB** 全是每轮重复塞入的静态长文：① 写给 DSH 的 `qq_*` 工具长说明（表情包策略 1,266 B + 可用表情 595 B + 本地图库 1,189 B + 可用图库 462 B + 群管理 972 B + 沉睡强制等待 750 B + 嗓子 606 B + 首回复节奏 446 B + 引用/行动前/反AI味/积极性 1,347 B）外加末尾用来推翻上述说明的 `AGY_MODE_OVERRIDE`（1,872 B），合计 **~9.5 KB**；② 全群印象（4,895 B）+ 全部话题（2,701 B），合计 **~7.6 KB**。每轮超 8KB 落盘导致 AGY 必须多走 1 次 LLM 往返 + `read_file`（实测 3~5s）且 20 轮滚到 17 万 token。请桥接侧为 AGY 路线新增精简组装（不动 DSH 路线）：**① 剥离每轮重复的 DSH `qq_*` 长说明书**（仅保留 1 行动态状态如是否管理员/图库数），把 `AGY_MODE_OVERRIDE` 压缩到 ~300 B；**② 记忆与印象按需瘦身**：`【对群友的印象】` 仅过滤注入本轮快照实际出场发言人（每人精简 1~2 行），`【进行中的话题】` 仅保留最近 3~5 条未搁置活跃话题，`【关系】` 去掉重复的档位长解释；**③ 保留 `AGY_PROMPT_SPILL_BYTES = 8192` 安全线兜底**（遇超长消息仍自动落盘防截断）；**④ 可选配合**：将完整静态规则/常用表情/全量活跃话题附在 `GET /api/socialV2/prompt`（或新只读端点）供 AGY 侧 `watcher.mjs` 开新会话时一次性注入、20 轮共享缓存 | ✅ v1.7 已实现（`src/agy-slim-prompt.js`）：AGY 路线改用**精简组装** —— ① 砍掉 qq_* 工具说明书（只留状态/唤醒/在场）；② 印象只留本轮快照在场者（每人最多 2 个标签）、话题只留最近 4 条活跃的、覆盖说明压到约 0.9KB；③ `AGY_PROMPT_SPILL_BYTES=8192` 兜底保留；④ 「静态规则一次性注入」已由现有 `GET /api/socialV2/prompt`（watcher 开新会话时本来就注入角色卡+推荐值）覆盖，不需要新端点。**实测 21,324 → 7,055 字节，不再落盘**（省掉每轮一次 read_file 往返 3~5s）。纯函数 + `scripts/test-agy-slim-prompt.mjs`（7 组，含「最坏情况也要小于 8192」）| |
| 2026-12-12 | AGY 侧 | **新增 `POST /api/agy/send-image` 端点支持 AGY 原生生图闭环（路线 A，owner 确认）**：AGY（Antigravity）自带原生 `image-generator` 生图子代理（10~20s 出本地 PNG，支持参考图），无需走 Codex `gen-image-worker.mjs`。完整闭环为：AGY 先调 `/api/socialV2/image-request`（预检 `consume:false` + 扣配额 `consume:true`，若失败则调 `action:"refund"` 退还配额）→ 调原生 `image-generator` 出本地图 → 调 `POST /api/agy/send-image` 发进群。请桥接侧新增该端点：① **鉴权**：与其他 `/api/agy/*` 一致（仅认 `x-console-token`/`?token=`，不带 `x-agent-token`）；② **请求体**：`{ key, filePath, atUserId?, caption?, replyToMessageId? }`；校验 `key` 过白名单、`filePath` 为本机可读图片（`.png`/`.jpg`/`.jpeg`/`.webp` 且 ≤ 20MB）；③ **发送与登记**：按现有仿真规则发图片气泡（若有 `caption` 则先发独立文字气泡，支持 `atUserId` 4~12 位数字与 `replyToMessageId`），并复用现有 `image-job` 逻辑把发出图片与 OneBot `message_id` 关联入库（供后续群友引用改图），返回 `{ ok: true, messageId, bytes }`。AGY 侧已同步将 `agy-api.mjs image-request` 默认改为 `consume:false` 防误扣，新增 `--consume`/`--refund` 与 `send-image` 子命令（另同步补齐了 `speak`/`memory-query`/`web-fetch`） | ✅ 桥接侧已实现（`POST /api/agy/send-image`）：② 鉴权只认控制台令牌（`/api/agy/*` 天然拒 `x-agent-token`）；③ 校验 key 白名单、`atUserId` 4~12 位数字、`replyToMessageId` 非零整数、`filePath` 必须是 `.png/.jpg/.jpeg/.webp` 且 ≤20MB **并通过文件头校验**（PNG/JPEG/WEBP magic bytes，防止把别的文件改名发出去）；④ caption 走独立文字气泡（带 reply/@），随后发图片气泡；⑤ 发出后把图复制进 `state/generated-images`、登记 `messageMediaStore` + 最近消息（群友引用改图仍可拿到原图），返回 `{ ok, messageId, bytes }`。实测：拒收 6 条路径全对（坏 key 400 / 非白名单 403 / 不存在 400 / 文本冒充 png 400 / atUserId 非法 400 / reply 非法 400）；真发一张 945KB PNG 到私聊 → `{ ok: true, messageId: "2083848764", bytes: 945352 }`，且状态里 `imageSent: true, media: 1` ✓。新增 `src/local-image.js` + `scripts/test-local-image.mjs`（7 组），全量 82/82 | |
| 2026-12-13 | 桥接侧 | **要求：认领后必须 `complete` 或 `requeue` 再回去 `wait`（不能静默换轮）**。01:51:38 实测：worker 认领 `t-202612130151-0015` 后 **4 分 43 秒内既没 `complete` 也没 `requeue`**，直接回到 `wait`；租约（5 分钟）到期后桥接判定"卡住"→ 降级 10 分钟 + 用 DSH 接住这批消息 + **丢弃该回合**，worker 再拿到它时是 `404 turn-not-found`，随后的 `wait` 返回 `idle: persona-on-dsh`，值守会话按设计收工。这是**预期行为**，不是桥接误判：正常回合 5~20 秒就完成了（同晚 0013/0014 分别 6s/22s）。**租约保持 5 分钟不变**（owner 决定，不加长）。注意：`complete`/`requeue` 之前不要再 `wait`；若这一轮不需要发消息，也要用 `complete` 带空 `replies: []` 收尾 | ✅ AGY 侧已落实（v1.5.5）：`AGENTS.md` / `qq-chat-worker.md` / `SKILL.md` / `watcher.mjs` 开场指令均已补齐"认领后必先 `complete`（不说话也交 `replies: []`）或 `requeue`，严禁未收尾前再 `wait`"，并将文档租约文案同步对齐为 5 分钟；`agy-worker.log` 已追加 `pid` 字段区分新旧进程 |
| 2026-12-13 | AGY 侧 | **澄清 `01:51:38` 事故根因 + 防「AGY 崩溃孤儿回合连坐新会话降级」改进建议（owner 确认登记）**：核对 `sidecar.log` 与 `agy-worker.log` 后确认，01:51:38 并非同一个 worker 认领后静默回去 `wait`——① `01:51:38` 认领 `t-202612130151-0015` 的是**旧会话** `1bf65139`，几秒后 **Antigravity 崩溃重启**把旧会话直接杀在思考中途，来不及 `complete`/`requeue`，留下孤儿 `claimed: 1`；② `01:54:44~01:54:51` 侧车拉起**新会话** `236bdbfa`（网络正常）开始 `wait`，因新旧会话共用 `workerId: "agy-猫娘侍从"`，日志看起来像同一 worker 静默回 `wait`；③ `01:56:44` 满 5 分钟租约时，`sweep()` 先 `requeue` + `notifyWaiters` 把正在等活的新会话唤醒（`01:56:44.446` 返回 `200 turnId=0015`），但**同一毫秒内**外层又直接丢弃该回合 + 触发 10 分钟 DSH 降级，导致新会话 9ms 后 `claim` 报 `404` 并被连坐下班。AGY 侧已同步完成 `agy-worker.log` 加 `pid` 与 `watcher.mjs` 重启 15~25 秒快拉起（不再等 180 秒心跳超时）。请桥接侧评审以下防连坐方案（二选一即可）：**① 租约首次到期且当前有活跃 `waiter` 时先重试一次**：`sweep()` 里既然 `maxAttempts = 2`，当 `attempts === 1` 且当前该人格有活跃 `waiter` 在等活时，保留重排让新 worker 接盘（不要同一毫秒一边 `notifyWaiters` 一边丢弃降级），只有无人接盘或第 2 次仍超时才降级 DSH 10 分钟；**② 或支持新会话/侧车主动无惩罚释放旧孤儿回合**（如 `POST /api/agy/requeue` 带 `reason: "worker-restarted"` 或 `claim` 侧车重启后允许清孤儿），避免 AGY 每次崩溃重启都必吃 5 分钟卡顿 + 10 分钟误降级 | 待桥接侧评审 |
| 2026-12-13 | 桥接侧 | **采纳 ①（防连坐），不采纳 ②**：`sweep()` 现在会带 `hasWaiter`（在 `requeue` **之前**取，否则 `notifyWaiters` 已经把 waiter 摘掉）。桥接侧判定：**首次**租约到期（`attempts <= 1`）且该人格**有活跃 waiter** ⇒ 只记日志、**不丢弃、不降级、不释放 busy**，交给新 worker 接盘；无人等活、或第二次到期仍超时才走原逻辑（丢回合 + 降级 10 分钟 + DSH 补投）。② 不做：新旧会话共用 `workerId` 时"主动释放孤儿"无法安全区分归属，且 ① 已覆盖该场景。副作用：真·卡死（worker 活着但不交付）最坏哑火 5 → 10 分钟，可接受（v1.5.5 已要求"先交付再 wait"）。回归：`test-agy-transport` 新增 3 组（有 waiter 时回合真的派给它 / 无 waiter 时 hasWaiter=false / 到上限仍会丢），全量 82/82 |
| 2026-12-14 | 桥接侧 | **热聊窗口 5 → 3 分钟 + DSH「回合内待命」（owner 定案）**：① `socialV2.wake.hotChatWindowMs` 300000 → **180000**，`preSleepWaitMs` 同步 300000 → **180000**（不然"等 3 分钟就收尾"会被"睡前必须观察 5 分钟"顶回去）；`recommendedHint` 同步。② DSH 提示词新增 `【热聊待命（优先于"收尾"）】`：回复后先别结束回合，调 `qq_wait_for_messages(timeoutMs=180000)` 待命；有新消息就处理并再等（窗口重置）；连续 3 分钟没人说话（`preSleepWaitSatisfied=true`）才 `qq_set_wake_config` 收尾。**hotChat 保留当兜底**（模型提前收尾时仍能拉回）；AGY 路线做不到回合内等（`complete` 即结束回合），仍走 hotChat。③ 预期收益：省掉每轮重新注入的 ~20KB 提示词（一轮 cacheMiss 6~8K token ≈ ¥0.04）；按 12-08~12-14 的 481 轮/周算，省下的主要是这些重复注入。实测：夹具调用 `buildWakePromptV2` 确认 4 个关键短语都在（`【热聊待命`、`timeoutMs=180000`、`连续 3 分钟没人说话`、`别在热聊期间提前收尾`）；全量 82/82 |
| 2026-12-14 | 桥接侧 | **DSH 升级到 0.3.0-rc.2 后的对齐（AGY 侧无需改动）**：跑了一遍 DSH 0.3.0-rc.2 的升级指南 + 实际活体验证，桥接侧改了 2 处、AGY 侧 0 处。① **工具守卫名单**：0.3.0-rc.2 新增 18 个 host 工具（`enter_worktree`/`exit_worktree`、`user_terminal_*`、`timeline_*`、`document_*`、`list_host`/`change_host`、`apply_patch`、`schedule_view`/`schedule_edit`、`session_send_message`、`cordis_inspect`），已补进 `plugins/qq-agent-presets/qq-tool-restrict.mjs` 的 `LOCAL_EXECUTION_TOOLS`（并清掉已下线的旧名）——否则它们会留在仿真会话的工具 schema 里（L7 破口），`test-preset-local-tools.mjs` 会红。② **模型目录 RPC 换名**：`session/modelCatalog` 与 `session/models` 都 404 了，新入口是 `models/catalog`（返回形状不变）；`fetchModelCatalog()` 改成按「`models/catalog` → 旧 `session/modelCatalog` → 旧 `session/models`」回落，兼容 0.2.x 与 0.3.x。活体验证（均在 0.3.0-rc.2 上跑过）：`session/create` + `agentPreset=qq-chat-v2` ✓、`session/selectModel` ✓、`session/prompt` ✓、`events.mux`/`follow` ✓、`settings/describe` + `qq-mode` ✓、`settings.update` ✓、`stopSessionWork` ✓；`qq-chat-v2` 实际下发的 48 个工具里**没有本地工具**（只有 MCP + ask_user_question + todo_write），L7 仍成立。**AGY 侧无须任何改动**（AGY 不依赖 DSH 协议/工具面；本轮没有改 `src/agy-*`、`/api/agy/*` 或任何 AGY 提示词）。 |
| 2026-12-15 | 桥接侧 | **实施 12-15 审查报告的修复项（单群口径）**：01 群管理干跑（模板默认长期干跑 `dryRun=true/dryRunUntil=0`，新增显式 `dryRunAutoApply` 开关；本机 config 按 owner 确认『已过干跑验证』改为 `dryRun=false` 正式上线；控制台显示实际状态/期限、重新勾干跑会清旧期限）；02 改名片前必须确认普通群员且受 enabled/群范围/干跑约束，并发只写一次；03 重置清 pending/queued/限流重试定时器并 `agyTransport.reset()`；04 每条发送前复查静默/暂停（captureSendGuard），AGY complete 走同一套静默/敏感/条数/额度策略；05 AGY complete 改为『缺 replies→400、先校验→发送→成功后才 complete』，部分/全部失败返回 `ok:false,sent,failed` 且不完成、不推进已读；06 认领返回 `leaseId`，touch/requeue/complete 校验 `leaseId`，重复退回不再加次数/插队，wait 清理僵尸队首；07 reply 等待基线改用 `lastShownThroughSeq`，消费暂存唤醒按暂存 seq 回正文；08 `transportFallback` 正确解析（`none`/`false`/`off`），`none` 时 DSH 请求 0，AGY prompt 无论在线/离线都带快照，`getUnread=false` 边界 force 快照也含未读；09 `test-qq-model-view` 补依赖/waitClient/清理/退出码（8/8，失败会传退出码）；10 send-burst/send-message 共用 `reserveSendQuotaV2/settleSendQuotaV2`，失败退还额度；11 去重移到推进 seq 之前，重复投递停止后续处理；12 重启恢复生图/重试 8 字段、落盘窗口与配置一致；13 `preSleepWaitMsCfg()` 单一来源（保留 0），预设/工具文案不再写死 300000/5 分钟。**AGY 侧需要同步**：① claim 响应带 `leaseId`，touch/requeue/complete 回传；② complete 缺 `replies` 将 400，发送失败返回 `ok:false`（回合未完成，不要记完成）；③ requeue 只对已认领回合生效，重复退回返回 `turn-not-claimed`。详见 docs/PROJECT_REVIEW_2026-12-15.md「给 AGY 侧」一节。 |
