# Realtime Agent 当前架构基线

> 状态：现状记录（2026-12-17），对应包版本 `0.3.0-rc.3`。本文记录 unified 主路径的实际行为；旧 Planner/Jev/Executor 设计仅用于历史对照。

## 1. 总体结构

Realtime 会话只使用一个视觉模型上下文。模型负责规划、观察、等待、用户对话、任务优先级、笔记本和 GUI 动作；本地运行时负责确定性采集、状态、输入归因、协议校验和动作执行。

```text
WGC 窗口帧 / DXGI 桌面帧 ───────────┐
CUA 无障碍树 ──────────────────────┤
用户文本 ──────────────────────────┤
非注入鼠标键盘事件 ────────────────┤
                                   ▼
                        UnifiedRealtimeSession
                        - 按流合并普通观察
                        - 用户/人类事件抢占
                        - 单请求在飞
                        - 每轮补齐最新状态
                                   │
                                   ▼
                         唯一 Unified Model
                                   │
             ┌─────────────────────┼─────────────────────┐
             ▼                     ▼                     ▼
      UnifiedStateStore     统一流式协议            ActionRouter
      任务 / 笔记 / 账本     逐行完整命令           CUA / SendInput
```

Realtime 预设中的 Agent 在每条真实用户消息的 `agent/pre-step` 阶段，若当前没有活动会话，由 coordinator 自动启动 unified 会话（目标取用户消息文本，创建整屏桌面流并 `begin()`），随后立即注入该消息对应的观察消息；停止后的下一条用户消息会再次自动开启新会话；`DONE` 只完成当前任务并结束本微回合，会话保持活动。统一模型请求永远不带任何 tools，模型只能输出纯文本命令行；因此对话历史中不会出现 tool-call/tool-result，也就不会触发网关在“无 tools + tool-call 历史”下的 `EMPTY_RESPONSE`，也不会出现模型把 `NOTE_SET`/`CLICK` 当函数调用发射 DSML tool-call 的问题。统一模式不创建 Jev，也不注册 `realtime_jev_*` 工具。

## 2. 核心模块

| 文件 | 当前职责 |
|---|---|
| `src/unified-session.ts` | 会话所有权、半双工调度、帧与历史、用户/人类输入、动作队列、监控快照和停止生命周期。 |
| `src/unified-state.ts` | 有界优先级任务、依赖关系、单活动任务、虚拟笔记本、普通/安全事件环和稳定 prompt 格式化。 |
| `src/unified-protocol.ts` | 增量文本解析、命令校验、半行缓冲、正常结束 flush、命令脱敏和稳定协议说明。 |
| `src/unified-model.ts` | 唯一视觉模型解析、图像能力检查和图像模型目录。 |
| `src/semantic-actions.ts` | 新鲜无障碍快照、元素解析、语义动作、结果验证和过期目标处理。 |
| `src/stream-manager.ts` | 每流 backend、24 帧 ring、快照、缩略图、前台检查、人类输入事件转发和当前原生 epoch。 |
| `src/vision-backend.ts` | `realtime-vision.exe` 的 JSONL 协议、帧/事件分发、动作 epoch 传递和进程退出。 |
| `src/action-router.ts` | 进程级动作串行、raw/语义路由、锁后与派发前控制权复查、原生最终 epoch 传递。 |
| `src/v2-coordinator.ts` | 会话注册、用户消息转发、pre-step 观察注入、assistant-stream 命令解析、turn 边界跟踪和释放。 |
| `src/monitor-*` / `client/client.js` | Remote 控制与统一任务、笔记、账本、帧、动作和人类让权展示。 |

`src/v2-session.ts`、`src/executor.ts`、`src/jev-runner.ts`、`src/trigger-ingress.ts` 等旧文件在 `architecture.mode: legacy` 下使用，不在 unified 主路径中实例化。

## 3. 统一调度与记忆

1. DSH 当前会话的原生 Agent 模型就是唯一实时模型，不调用 `ctx.llm.stream()` 另开模型。运行时通过 `agent/pre-step` 注入 `realtime-observation` 用户消息，通过 `agent/assistant-stream` 增量解析该 Agent 自己的文本输出：命令行执行，普通文本作为聊天回复。观察消息在首轮携带全量任务/笔记/事件快照，后续只追加 `[STATE DIFF]` 增量；历史消息保持 append-only。采集和原生输入监听独立于模型请求持续运行。手动暂停只禁止新观察回合和 GUI 动作，不降低采集频率；人类接管期间继续心跳观察。
2. 只有一个待处理 wake，高优先级覆盖低优先级；`streamMergeMs` 合并帧变化。用户消息走 DSH 原生 inbox 回合，清除 `humanYield` 并附带新的桌面快照；提交消息时滞后到达的 Enter 键盘事件在 300ms 宽限内不撤销该回合权限。同一 native turn 的后续 step 不重复注入观察，也不重置当前 turn。人类非移动输入撤销 GUI 行动权限并让权，连续输入合并为单条 burst，静默超过 `humanIdleMs` 后发出一次恢复 wake。观察消息附带 `USER ACTIVITY` 摘要；完整命令协议由 preset persona（`complete: true` 时 persona 就是完整系统提示）提供。unified 模式下 `llm/stream` guard 移除所有 tools；模型只能通过命令行协议行动，无法发起工具调用。WAIT 在动作队列内真实等待；回合结束后不为普通动作无条件补唤醒。
3. 观察消息携带 `frameSeqs`、`epoch`、`trigger` 元数据；回合开始时绑定该 epoch，动作派发前由 `canAct` 复核 `controlEpoch`、`humanYield`、暂停与停止状态。帧选择优先覆盖上次观察之后的变化；无新帧的心跳观察只发文本不重复附图像；用户消息与动作后验证观察会请求新鲜快照。
7. 语音输入（`voice.enabled`，默认在 Realtime 预设开启）：默认 `voice.provider: dsh-speech`，会话 `begin()` 时启动 `realtime-mic.exe` 采集 16kHz PCM，运行时做 RMS VAD 分段，并调用 DSH `speechToText` 服务（云端 DeepSeek ASR 或本地 SenseVoice，服务不可用时回退 `system-speech`）；也支持旧版 PowerShell `System.Speech`（`system-speech`）与外部 WebSocket 流式 ASR（`ws-asr`）。`VoiceRouter` 与 `VoiceStreamBuffer` 在本地过滤附和词/噪音，维护 `committed`、`live` 与 `consumedCursor`，并把快照以 `[VOICE STREAM]` 追加到每次 `realtime-observation`（`speaking`、`new_committed`、`live_unfinalized`、`recent_history`），不再经 `agent.followup()` 伪装成 user 消息。`VOICE_DELTA`（interim 按 `interimWakeMs` 节流，final 直发）请求 `voice_delta` wake，不冻结观察投递和已入队动作；语音指令（包括“停”“停止xxx”等）不会触发急停或暂停循环，停止会话仅由双击 Esc 触发。监控快照的 `voice` 视图展示提供器、就绪/错误、实时转写、最近事件与分流结果；回合报告带 `finishReason`（含 `max-tokens`）。语音不保存音频，只保留 transcript 文本。
4. 每个实际派发的动作生成 `ActionRecord`（ok/error/outcome/latency）写入因果账本，并在下一轮观察的 `RECENT EVENTS` 中回灌（含 `outcome=SUCCEEDED/STALE_CONTROL_EPOCH/HUMAN_YIELD/UNCERTAIN`）。有 GUI 动作的回合结束后按 `settleMs` 安排带新帧的验证观察。
5. unified 模式只创建整屏 DXGI 桌面流，拒绝窗口流；legacy 模式保留窗口 WGC/CUA 行为作对照。
6. 观察消息与模型回复都是原生 Session 事件（`user/message` + `assistant/message` + 图像附件引用），不写自定义 Session 事件、不伪造 assistant 回合；历史记录可直接加载。任务、笔记、模型输出与动作变化同步写入 JSONL 轨迹。

## 4. 任务、笔记本与协议

`UnifiedStateStore` 由会话实例拥有。任务包含优先级、状态、目标流、依赖、证据和 revision；选择下一任务时按优先级、创建时间和数值任务 id 稳定排序。一个任务激活时，前一个活动任务回到 queued。

笔记本区分 `fact`、`hypothesis`、`constraint`、`checkpoint` 和 `skill`，并记录 `user/model/runtime` 来源。普通环境事件不能挤出 human/user/emergency 安全事件。

统一协议按空白分隔命令（换行或空格均可，一行可有多条）：

- 状态：`TASK_ADD`、`TASK_ACTIVATE`、`TASK_COMPLETE`、`TASK_BLOCK`、`NOTE_SET`、`NOTE_APPEND`、`NOTE_DELETE`。
- 等待：`WAIT_UNTIL "human_idle"|"frame_change" timeoutMs`（桌面流不支持 `ax:`）。
- 原始动作：`CLICK`、`DOUBLE_CLICK`、`RIGHT_CLICK`、`MOVE`、`DRAG`、`STROKE`、`SCROLL`、`TYPE`、`KEY`、`WAIT`；坐标是附件观察图像的实际像素坐标（frame 标签中的 `image=WxH`）；native 编码器按用户屏幕/采集区域的原宽高比自动等比缩放（默认 `stream.maxWidth=1600` 为宽度上限，高度自动计算，如 3200x2000 → 1600x1000、1920x1080 → 1600x900），运行时按 `refWidth/refHeight` 与物理 ROI 比例换算到物理屏幕。`DRAG` 可选 `durationMs` 并按时间平滑插值；`STROKE "x1,y1 x2,y2 ..." [durationMs]` 用 Catmull-Rom 曲线平滑经过全部路径点完成一次连续笔画。原生动作结果附带前台窗口与落点窗口（`fgTitle`/`fgProcess`/`hitTitle`/`hitProcess`）。
- 控制：`YIELD`、`NOOP`、`SAY`、`DONE`。
- 语义动作 `ACTIVATE`、`FILL`、`SELECT`、`MENU_SELECT`、`DRAG_TO`、`GRAB` 仍由解析器保留给窗口流/legacy 路径，但 unified 桌面提示词不再列出（桌面流没有无障碍树）。

固定参数命令在必需参数完整并遇到分隔符后立即执行，不必等换行；字符串参数在闭合引号到达时完成，一条命令行可包含多条命令。新行会终止未完成命令与普通对话行；网络错误或 abort 不会 flush 尾部残命令；`DONE`、`YIELD` 后入队的命令不会执行。单条状态命令失败会写入动作结果，不会毒化同轮后续命令。

## 5. 语义动作

CUA `getState` 返回新鲜 `snapshotId` 和无障碍树，模型以 `@elementId` 引用其中的元素。

- `ACTIVATE` 调用一次元素 `invoke`；`SELECT` 和 `GRAB` 使用元素点击。
- `FILL` 调用一次 `setValue`，随后重新读取并验证；无法读取结果时报告 `UNCERTAIN`。
- `DRAG_TO` 从两个元素的 bounds 计算窗口相对坐标；缺少有效几何时返回 `STALE_TARGET`。
- `MENU_SELECT` 按路径逐段查找唯一菜单项，每段后重新观察；歧义和缺失会停止后续步骤。
- `STALE_SNAPSHOT`、`INVALID_ELEMENT` 映射为 `STALE_TARGET`。只有派发前的 stale 可以重新观察一次，已派发动作失败不重试。

原始视觉坐标继续通过 `ActionRouter` 走 CUA 后台输入或前台校验后的原生输入。

## 6. 人类输入与动作纪元

原生 helper 通过 `watch_human_input` 启动独立钩子线程和消息循环。`WH_MOUSE_LL`、`WH_KEYBOARD_LL` 回调只分类并写入有界队列，管道输出由另一线程处理，不吞掉系统输入。

- `LLMHF_INJECTED`、`LLMHF_LOWER_IL_INJECTED`、`LLKHF_INJECTED`、`LLKHF_LOWER_IL_INJECTED` 被忽略。
- desktop 流监听全局非注入输入；window 流只接收目标窗口内的鼠标事件和目标前台时的键盘事件。
- 事件附带前台窗口 `fgHwnd`/`fgPid`/`fgProcess`/`fgTitle` 和 `agentUi` 分类；`agentUi` 由 helper 进程树（DSH 宿主祖先进程）或宿主窗口标题识别。
- 鼠标移动累计 12px 后每 120ms 节流上报，只更新 `USER ACTIVITY` 上下文，不推进 `controlEpoch`、不设置 `humanYield`、不写入 `RECENT EVENTS`。点击、滚轮和键盘按下立即上报；键盘只输出类别和控制键。
- agent UI（聊天窗口）内的打字/点击视为聊天输入，不推进 `controlEpoch`，不暂停动作；其他应用里的键盘、点击、滚轮和双击 Esc 才产生接管或 `emergency_stop`。

非移动类人类接管事件推进原生 `controlEpoch`、设置 `humanYield` 并中断旧 epoch 动作；连续同类型输入合并为一个 burst，只写一条 `human_input` 事件和一次轨迹记录。观察消息固定包含 `USER ACTIVITY`（前台窗口、最近输入、控制权）供模型判断用户在做什么。动作在模型队列、arbiter 锁后、CUA 派发前和原生 `SendInput` 前重复检查 epoch。多步动作在 epoch 变化后停止可停止的后续部分并释放按下状态。已送达 OS 或应用的输入不能撤销。

静默超过 `humanIdleMs` 后，`humanYield` 状态解除并只发一次恢复 wake；模型必须基于最新观察重新决定是否行动。手动 `resume()` 也可以显式恢复。统一 DONE 只结束本微回合并完成任务，不会停止会话或吞掉静默期内的新 wake 与依赖未满足的排队任务；会话仅由双击 Esc 或面板停止结束。

## 7. 生命周期不变量

1. 一个会话只有一个统一模型请求在飞，不创建 Planner、Executor 或 Jev 请求。
2. 感知与行动分离：暂停和接管不会清空笔记本或降低采集频率。
3. 人类输入先影响本地控制权，日志失败不能阻止让权或 emergency stop。
4. `DONE`、`YIELD`、协议错误和人类事件都会使对应后续动作失效。
5. 原始和语义动作都经过同一个 arbiter，并在实际派发前复核控制权。
6. 并发 `stop()` 共享一个 `stopPromise`，清理、日志和 `onSessionEnded` 只执行一次；调用方等待动作队列、pump 和原生流真正停稳。
7. 模型可见输入必须可从 Session 日志重建；日志失败的模型请求以错误回合结束，不伪装成成功。

## 8. 配置与部署

unified 默认值：

| 字段 | 默认值 | 含义 |
|---|---:|---|
| `architecture.mode` | `unified` | 单模型主路径；`legacy` 用于旧路径对照。 |
| `unified.heartbeatMs` | 5000 | 存在活动任务或正在说话时的周期观察间隔（0 关闭）。 |
| `unified.streamMergeMs` | 100 | 普通帧 wake 的最小间隔。 |
| `unified.maxFrames` | 2 | 每轮最多附加的时间序列帧数。 |
| `unified.humanIdleMs` | 800 | 人类输入后恢复 GUI 前的最小静默时间。 |
| `unified.observeAccessibility` | true | 可用时附加新鲜 CUA 无障碍树。 |
| `unified.microTurnMaxTokens` | 0（关闭） | 可选单轮微回合请求输出上限；0 不设置请求级 `maxTokens`，避免推理 token 触发截断上限提示。 |
| `unified.idleHeartbeatMs` | 0 | 无活动任务且无人说话时的空闲心跳间隔（0 关闭空闲心跳）。 |
| `unified.minObservationGapMs` | 800 | 非紧急 stream/voice/heartbeat 观察之间的最小投递间隔。 |
| `voice.enabled` | false（预设中 true） | 是否启动本地语音输入提供器。 |
| `voice.provider` | `dsh-speech` | 语音提供器：`dsh-speech`（DSH speechToText：云端/SenseVoice）、`system-speech` 或外部 `ws-asr` 服务。 |
| `voice.culture` | `zh-CN` | 首选语音识别器语言。 |
| `voice.wsUrl` | `ws://127.0.0.1:8765/asr` | `ws-asr` 推送 JSON 事件的服务地址。 |
| `voice.wsReconnectMs` | 1000 | `ws-asr` 断开后的重连间隔（0 禁用）。 |
| `voice.interimWakeMs` | 250 | interim 语音触发 `voice_delta` wake 的最小间隔。 |
| `voice.bargeInKeywords` | `[]`（已禁用） | 已废弃：语音不再触发急停或暂停会话，仅双击 Esc 停止会话。 |
| `voice.ignoreBackchannels` | 嗯/哦/啊/好的/对/行 | 本地忽略、不唤醒模型的附和词表。 |

`cordis.patch.yml` 和 `cordis.source.patch.yml` 都显式包含 unified 配置和启动 persona，防止 profile 整份覆盖时恢复旧流程。修改原生 helper 后需重新编译 `native/bin/win32-x64/realtime-vision.exe` 并同步 dist 二进制；修改音频采集源码 `native/mic-capture.cs` 后可用 `csc.exe` 重编 `native/bin/win32-x64/realtime-mic.exe` 并同步 dist `bin/`；修改 TS、面板或配置后需重新打包并同步 `agent.js`、`index.js`、`monitor.js`、`client.js`、`cordis.patch.yml`。

## 9. 已知边界

- 普通请求/响应 API 无法向已发出的请求追加帧；高优先级事件通过中止和下一回合补齐，推理耗时仍影响视觉反应。
- 桌面流共享系统鼠标；CUA 后台输入和无障碍覆盖取决于目标应用。
- 非注入事件是归因信号，不能证明具体物理设备。
- 默认 `system-speech` 提供器是 Windows `System.Speech` 的离线听写（含 SpeechHypothesized interim，仍为短语级而非连续音频 token 流），只在 Windows 可用；连续流式识别可通过 `voice.provider: ws-asr` 对接本地 ASR 服务（服务自行采集麦克风并推送 JSON 事件）。转写存在延迟和同音字。

## 10. 验证

```sh
pnpm --dir deepseek-harness exec tsc --noEmit -p packages/experimental/realtime-agent/tsconfig.json --pretty false
pnpm --dir deepseek-harness exec vitest run packages/experimental/realtime-agent/tests --reporter=dot
```

统一测试覆盖单模型 DSH 组合、任务和笔记本、协议、语义动作、异常流、终止命令、模型解析期间的人类中断、日志失败后的让权、并发停止，以及旧路径回归。
