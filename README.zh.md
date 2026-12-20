<div align="center">

# dsh-plugin-realtime-agent

**DeepSeek Harness 实时桌面 Agent 插件**

*持续看屏 · 实时语音与输入 · 直接操作桌面 · 随时人工接管*

[![npm](https://img.shields.io/npm/v/dsh-plugin-realtime-agent?style=flat-square&color=CB3837)](https://www.npmjs.com/package/dsh-plugin-realtime-agent)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.3.0--rc.1-4D6BFE?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20only-0078D6?style=flat-square&logo=windows)](#平台支持)
[![License](https://img.shields.io/badge/license-MIT-22C55E?style=flat-square)](./LICENSE)

[English](./README.md) · **中文**

</div>

---

> [!WARNING]
> **早期半成品预览（`v0.0.4`）& 仅支持 Windows**
> - 本项目目前处于 **早期开发阶段（`v0.0.4` 半成品）**，功能与交互体验仍在持续迭代中。
> - **目前仅支持 Windows x64，macOS 和 Linux 均不支持。**
> - 这是一个运行在 **[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)** 内的**插件**，不是脱离 DSH 独立运行的 Agent。

---

## [v0.0.4 更新](https://github.com/tofu-zyc/dsh-plugin-realtime-agent/releases/tag/v0.0.4)

模型可以一次查看同一帧里的 **4 张局部特写和 1 张全景图**，也可以查看鼠标所指的区域。试试说“对比左右两栏的数字，再看我指的这一行”。

修复了分屏时后台悬浮框误拦模拟按键的问题。发送文字和快捷键前，插件会检查实际接收输入的窗口和控件。焦点中途改变时，后续输入会停止。

## 这是什么？

`dsh-plugin-realtime-agent` 是为 **DeepSeek Harness (DSH)** 打造的实时桌面助手插件。

安装后，它会在 DSH 中新增一个 **Realtime Agent** 预设，直接让你在 DSH 里选用的多模态模型拥有“持续看屏幕 + 实时听你说 + 动手操作电脑”的能力：

- **不用手动截图**：插件持续感知当前桌面变化，模型随时知道屏幕上发生了什么。
- **边做边聊、随时补充**：不用等任务跑完，随时可以通过语音或桌面悬浮输入框补充要求、改需求、纠正目标。
- **真正动手操作电脑**：自动打开应用、切换窗口、点击、输入文字、滚动页面、拖拽甚至画图。
- **人类永远优先**：你随时可以接管鼠标键盘，插件会自动让出控制权；想彻底停止只需**双击 `Esc`**。

---

## 平台支持

| 操作系统 | 支持状态 | 说明 |
| :--- | :---: | :--- |
| **Windows 10 / 11 (x64)** | ✅ **支持** | 随插件内置 Windows 原生采集、语音与悬浮球组件 |
| **macOS** | ❌ **不支持** | 暂未适配 |
| **Linux** | ❌ **不支持** | 暂未适配 |

**前置要求**：
- 已安装 **DeepSeek Harness (DSH)** `>= 0.3.0-rc.1 < 0.4.0-0`（CLI / Web / Desktop）
- 在 DSH 中配置并选择一个**支持图像输入（视觉能力）的模型**

---

## 核心功能

- **实时看屏，持续交互**
  开启后自动持续观察整个桌面，根据画面变化一步步推进任务，而不是“一问一答、每次重新截图”。

- **按需放大，同屏对照**
  在统一模式下，可以说“对比左右两栏的价格，再看鼠标指的那一行”。模型可一次请求最多 4 个不同的特写，运行时从同一帧的原始像素截取，按请求顺序返回，最后附上全景。普通观察仍按默认最大宽度 1600 像素等比缩放。此功能需要支持多图输入的模型。

  模型用 `ZOOM x y width height` 指定全景图上的矩形，或用 `ZOOM_CURSOR` 读取指针周围 384 × 256 全景像素的区域。特写长边上限为 1024 像素。指针在采集范围外时仅该项不可用。查看不会移动鼠标，操作坐标始终以全景为准。

- **语音输入 & 桌面悬浮输入框**
  - **随时说话**：直接对着麦克风下达指令或中途补充（支持 DSH 语音识别、Windows 本地语音及自定义 WebSocket 语音服务）。
  - **随时打字**：桌面常驻置顶悬浮球与悬浮输入框，即使把 DSH 最小化也能随时查看运行状态和输入指令，还没按回车时插件就会提前开始准备。

- **直接操控桌面应用**
  支持打开应用、聚焦窗口、点击 / 双击 / 右键、拖拽、平滑画笔、上下滚动、文本输入（兼容中文输入法）与快捷键组合。

- **人类操作自动让权**
  你在其他应用里点击、打字或滚动时，插件会自动暂停桌面操作，绝不和你抢鼠标键盘；你停手片刻后自动恢复。单纯移动鼠标或在聊天框/悬浮框打字不会打断任务。

- **仅双击 `Esc` 停止循环**
  1 秒内快速连按两次 `Esc`，立即中止当前操作并停止实时会话。日常说话中提到“停”“停止录制”“暂停播放”等词时，不会误停整个循环，而是作为正常语音指令交给模型处理。

- **内置监控面板**
  在 DSH 聊天界面侧边栏提供 **Realtime 监控面板**，可查看实时画面、当前任务、运行日志、语音识别状态，以及手动暂停/继续/停止。

---

## 简明工作方式

```mermaid
flowchart LR
  A["屏幕画面 + 语音 + 悬浮输入"] --> B["Realtime Agent 插件<br/>实时感知与安全调度"]
  B --> C["DSH 当前多模态模型<br/>理解意图并输出动作"]
  C --> D["Windows 桌面执行<br/>点击 · 输入 · 拖拽 · 切换窗口"]
  D -. "画面更新 / 人工接管让权" .-> A
```

插件直接复用你在 DSH 中选择的模型、账号与基础能力，本地只负责看屏、听声音、展示悬浮球以及把模型决策安全地落到 Windows 桌面上。

---

## 安装方式

### 一、DeepSeek Harness Desktop（桌面端，推荐）

#### 方式 1：在 Desktop 界面内直接安装（最简单，无需命令行）

1. 打开 **DeepSeek Harness Desktop**，点击左侧栏的 **插件（Plugins）**。
2. 点击右上角 **添加插件**，填入以下任意一种来源并点击 **安装**：
   - **npm 包名（最推荐，免构建授权、支持插件页自动检测更新）**：
     ```text
     dsh-plugin-realtime-agent
     ```
   - **GitHub Release `.tgz` 压缩包绝对路径**（从 [Releases](https://github.com/tofu-zyc/dsh-plugin-realtime-agent/releases) 下载）：
     ```text
     C:\Downloads\dsh-plugin-realtime-agent-0.0.4.tgz
     ```
   - **GitHub 仓库地址**：
     ```text
     github:tofu-zyc/dsh-plugin-realtime-agent#v0.0.4
     ```
     > 如果提示构建脚本被拦截，直接点击弹窗中的 **允许这些脚本并重试** 即可。
   - **本地源码构建目录绝对路径**（需先在目录内运行 `pnpm install && pnpm run build`）：
     ```text
     D:\path\to\dsh-plugin-realtime-agent
     ```
3. 安装完成后点击 **立即启用**；如果界面提示需要重启，重启一次 DSH Desktop 即可生效。

#### 方式 2：通过 Desktop 内置命令行安装

> [!IMPORTANT]
> 修改 Desktop 插件**必须使用 Desktop 自带的 `dsh` 命令**（可在 Desktop 顶部菜单 **应用 → 管理 dsh 命令** 中添加到系统 `PATH`）；通过 npm 独立安装的 `dsh` 无法修改 Desktop profile。

1. 先打开一次 DSH Desktop 完成初始化，然后**完全退出**应用（确认托盘/进程已退出）。
2. 打开 PowerShell 执行安装（任选一种）：
   ```powershell
   # 最推荐：直接从 npm 安装
   dsh plugin --profile desktop add dsh-plugin-realtime-agent

   # 或使用 Release 下载的 .tgz 安装
   dsh plugin --profile desktop add C:\Downloads\dsh-plugin-realtime-agent-0.0.4.tgz

   # 或直接从 GitHub 安装
   dsh plugin --profile desktop add github:tofu-zyc/dsh-plugin-realtime-agent#v0.0.4
   ```
3. 重新打开 DSH Desktop 即可使用。

**Desktop 卸载**：直接在 Desktop 左侧栏 **插件** 页点击卸载；或在完全退出 Desktop 后执行：

```powershell
dsh plugin --profile desktop remove dsh-plugin-realtime-agent
```

---

### 二、DeepSeek Harness CLI / Web

将插件安装到 `web` profile（任选一种方式）：

```powershell
# 方式 1（最推荐）：直接从 npm 安装
dsh plugin --profile web add dsh-plugin-realtime-agent

# 方式 2：通过 GitHub Release 下载的 .tgz 安装
dsh plugin --profile web add .\dsh-plugin-realtime-agent-0.0.4.tgz

# 方式 3：直接从 GitHub 安装
dsh plugin --profile web add github:tofu-zyc/dsh-plugin-realtime-agent#v0.0.4

# 方式 4：本地克隆构建后安装（适合二次开发）
git clone https://github.com/tofu-zyc/dsh-plugin-realtime-agent.git
cd dsh-plugin-realtime-agent
pnpm install
pnpm run build
dsh plugin --profile web add .
```

> [!NOTE]
> 使用命令行从 GitHub 安装时，pnpm ≥ 10 默认会拦截 `prepare` 构建脚本。若首次执行提示需要授权，请按终端提示在对应 profile 目录的 `pnpm-workspace.yaml` 中加入：
> ```yaml
> allowBuilds:
>   dsh-plugin-realtime-agent: true
> ```
> 然后重新执行上面的 `add` 命令。

**验证、启动与卸载**：

```powershell
# 确认插件已加入配置层
dsh --profile web --dump-config

# 启动 DSH Web
dsh --profile web

# 卸载插件
dsh plugin --profile web remove dsh-plugin-realtime-agent
```

---

## 使用方法

1. **切换预设**：打开 DSH，新建对话并将预设切换为 **Realtime Agent**，选择一个支持视觉的模型。
2. **开始使用**：
   - 在 DSH 聊天框发送一条消息，自动开启实时桌面助手；
   - 或者直接单击桌面上的**蓝色悬浮球**启动。
3. **实时交互**：
   - 把鼠标移到屏幕边缘露出的小把手上即可展开悬浮球。拖动松手后，球会吸附到较近的左右边缘，闲置时自动收起。
   - 悬停看状态，点击“详情”查看最近记录。右键可显示或隐藏输入框，也可取消自动贴边，让球停在拖放的位置。
   - 直接说话，或在悬浮球旁的输入框中打字，按回车提交。
   - 需要自己操作电脑时直接动鼠标/键盘即可，插件会自动让权。
4. **暂停与停止**：
   - **暂停 / 继续**：单击桌面悬浮球（或右键悬浮球菜单）。
   - **彻底停止**：在任意窗口下**快速双击 `Esc`**（或点击 DSH 右侧 Realtime 面板的“停止会话”）。

---

## 常用配置

如需调整语音或运行参数，可在你对应 DSH profile 的 `cordis.patch.yml` 中覆盖以下配置：

```yaml
voice:
  enabled: true          # 是否开启语音输入
  provider: dsh-speech   # dsh-speech | system-speech | ws-asr
  culture: zh-CN
  wsUrl: ws://127.0.0.1:8765/asr

unified:
  heartbeatMs: 5000      # 周期观察间隔（ms）
  humanIdleMs: 800       # 人工操作结束后自动恢复的等待时间（ms）
  maxFrames: 2           # 单轮最多附带画面帧数
```

---

## 本地开发

```powershell
pnpm install
pnpm run typecheck   # 类型检查
pnpm test            # 运行单元测试
pnpm run build       # 构建插件产物
pnpm pack            # 打包为 .tgz 安装包
```

---

## 未来计划（Roadmap / TODO）

目前处于 `v0.0.4` 早期半成品阶段，已完成实时看屏、流式语音/悬浮输入、人类输入让权、双击 Esc 急停、通用推测规划（`PLAN` / `PREPARE` / `AWAIT_*`）与基础动作原语（`OPEN_APP` / `FOCUS_WINDOW`）。后续还有大量关键优化尚未实现：

### 缩短常用操作路径（条件等待 & 本地原语）
- [ ] **更多本地直达原语**：补充 `OPEN_FILE`（安全直接打开已核实的本地文件，避免绕菜单找目录）与受限 `OPEN_URL` 等短路径能力
- [ ] **更丰富的条件等待**：在 `frame_change` / `human_idle` 基础上增加 `window_visible`、`window_focused`、`element_visible`、`file_created`，目标就绪即立刻继续，减少无效等待

### 窗口、焦点与局部控件感知（减少误点）
- [ ] **按需局部 UI Automation 控件查询**：仅在窗口切换或执行前按需获取局部控件信息（不逐帧扫整棵树），降低纯视觉点击误点率
- [ ] **同名按钮消歧**：结合所属面板、控件角色与邻近文本区分同名按钮（如软件中多个“+”按钮），避免点错面板或弹窗
- [ ] **局部场景变化判定**：区分真正的界面布局变化与时钟/视频播放等无关画面刷新，避免无意义的重定位与重试

### 受控的推测执行（从“只读准备”迈向“低风险抢跑”）
- [ ] **低风险提前执行（受控开关）**：在意图稳定、无焦点冲突且可恢复的前提下，经过离线回放验证后逐步开放低风险步骤的提前执行（如提前打开明确要求的应用或空白页）
- [ ] **高风险动作强门禁**：发送、提交、支付、删除、覆盖等不可逆操作始终禁止推测执行，提交前强制复核目标与用户授权

### 跨会话操作经验提炼与复用
- [ ] **操作经验沉淀与检索**：从已验证成功的任务轨迹中提炼通用短路径（前置检查、最短步骤、失败回退，不硬编码具体坐标/文件路径），在切换应用或意图稳定时按需检索复用，减少重复试错

### 语音、长会话与实机优化
- [ ] **更低延迟的本地实时流式 ASR**：深度优化流式增量识别（如 Sherpa-ONNX / `ws-asr`）与首字响应延迟
- [ ] **异步语音播报（TTS）**：可选语音回复并支持随时抢话截断
- [ ] **长会话上下文周期压缩**：长时间运行自动折叠历史并保护 Prompt 缓存命中率，降低延迟与 Token 消耗
- [ ] **实机端到端评测基准**：围绕首动作延迟、改口抢占延迟、空转率与错窗率做真实桌面回归评测
- [ ] **跨平台支持**：后续探索 macOS 与 Linux 适配（目前仅支持 Windows x64）

---

## 分屏时的键盘输入

插件发送文字或快捷键前会检查前台窗口和实际接收输入的控件。后台悬浮框不会阻止其他应用接收输入。焦点切到 DSH 或悬浮输入框、丢失或在输入中途改变时，插件停止后续输入。排错时可查看轨迹日志中 `action_recorded` 的 `inputBlockReason` 字段，例如 `foreground_overlay`、`no_keyboard_focus` 或 `focus_changed_during_input`。

## 已知说明（`v0.0.4`）

- 目前仅支持 **Windows x64**，macOS 和 Linux 均不支持。
- 处于早期半成品阶段，视觉点击精度、复杂弹窗处理和长任务稳定性仍在持续改进中。

---

## License

[MIT](./LICENSE) © 2026 [tofu-zyc](https://github.com/tofu-zyc)
