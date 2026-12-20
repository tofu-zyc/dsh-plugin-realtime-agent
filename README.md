<div align="center">

# dsh-plugin-realtime-agent

**Realtime Desktop Agent Plugin for DeepSeek Harness**

*Continuous Screen Awareness · Live Voice & Input · Direct Desktop Control · Human-First Yielding*

[![npm](https://img.shields.io/npm/v/dsh-plugin-realtime-agent?style=flat-square&color=CB3837)](https://www.npmjs.com/package/dsh-plugin-realtime-agent)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D0.3.0--rc.1-4D6BFE?style=flat-square)](https://github.com/deepseek-ai/deepseek-harness)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20only-0078D6?style=flat-square&logo=windows)](#platform-support)
[![License](https://img.shields.io/badge/license-MIT-22C55E?style=flat-square)](./LICENSE)

**English** · [中文](./README.zh.md)

</div>

---

> [!WARNING]
> **Early Preview (`v0.0.4`) & Windows-Only**
> - This project is an **early work-in-progress preview (`v0.0.4`)**. Features and UX are still evolving rapidly.
> - **Windows x64 ONLY — macOS and Linux are NOT supported yet.**
> - This is a **plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)**, not a standalone agent framework outside DSH.

---

## [What's new in v0.0.4](https://github.com/tofu-zyc/dsh-plugin-realtime-agent/releases/tag/v0.0.4)

The model can request **up to four close-ups and one overview** from the same frame, including the area around your pointer. Try “Compare the numbers in both columns and check the row I'm pointing at.”

This release fixes a split-screen issue where a background overlay could block typing in another app. The plugin checks which window and control will receive keystrokes and stops further input if focus changes.

## What Is This?

`dsh-plugin-realtime-agent` is a realtime desktop assistant plugin for **DeepSeek Harness (DSH)**.

Once installed, it adds a **Realtime Agent** preset to DSH that lets your selected multimodal model continuously watch your screen, listen to your voice or live typing, and interact with your Windows desktop in real time:

- **No Manual Screenshots**: Continuously watches screen changes so the model always sees what is happening right now.
- **Steer Anytime While It Works**: Speak or type follow-up instructions, clarifications, or corrections on the fly—no waiting for long turns to finish.
- **Direct Desktop Control**: Open apps, focus windows, click, double-click, right-click, drag, draw smooth strokes, scroll, type text, and press keyboard shortcuts.
- **Human Always Comes First**: Take over your mouse or keyboard at any time and the agent yields automatically; **double-press `Esc`** whenever you want to stop the session.

---

## Platform Support

| Operating System | Status | Notes |
| :--- | :---: | :--- |
| **Windows 10 / 11 (x64)** | ✅ **Supported** | Ships with prebuilt Windows capture, mic, and floating overlay helpers |
| **macOS** | ❌ **Not Supported** | Not supported yet |
| **Linux** | ❌ **Not Supported** | Not supported yet |

**Prerequisites**:
- **DeepSeek Harness (DSH)** `>= 0.3.0-rc.1 < 0.4.0-0` (CLI, Web, or Desktop)
- A **vision-capable multimodal model** configured in DSH

---

## Features

- **Continuous Visual Awareness**
  Watches your desktop automatically and drives multi-step tasks step by step as the screen updates.

- **On-demand detail views**
  In unified mode, try “Compare the prices in both columns and check the row under my pointer.” A model with multi-image input can request up to four distinct crops from the same source frame. The crops arrive in request order, followed by the full overview. Ordinary observations still use the default maximum width of 1600 pixels.

  The model uses `ZOOM x y width height` for a rectangle in overview pixels or `ZOOM_CURSOR` for a 384 × 256 area around the pointer. Each crop is capped at 1024 pixels on its longest side. A pointer outside the captured display only affects its own crop. Inspection leaves the pointer in place and all actions use overview coordinates.

- **Live Voice & Floating Input Box**
  - **Voice Input**: Talk naturally to give instructions or refine tasks mid-flight (supports DSH speech-to-text, Windows local speech, or a custom WebSocket ASR server).
  - **Floating Status Ball & Input Box**: Always-on-top desktop widget showing live status even when DSH is minimized. Type into the floating input box anytime—drafts sync live so the agent can start preparing before you even press Enter.

- **Desktop Automation**
  Supports launching apps, switching windows, clicking, dragging, freehand strokes, scrolling, typing (with CJK/IME-safe text entry), and keyboard shortcuts.

- **Automatic Human Yielding**
  Clicking, typing, or scrolling in another app immediately pauses agent actions so it never fights you for control, then resumes automatically once you stop. Moving the mouse alone or typing in DSH / the floating input box does not interrupt the agent.

- **Double-Esc Exclusive Stop**
  Pressing `Esc` twice within 1 second immediately cancels the current step and stops the realtime session. Spoken words like *"stop recording"* or *"pause music"* never falsely halt the loop—they are passed to the model as normal voice instructions.

- **Built-in DSH Monitor Panel**
  Includes a **Realtime** sidebar panel inside DSH showing live screen previews, active tasks, logs, voice status, and pause/resume/stop controls.

---

## How It Works

```mermaid
flowchart LR
  A["Screen + Voice + Live Input"] --> B["Realtime Agent Plugin<br/>Live Perception & Safe Control"]
  B --> C["Your DSH Vision Model<br/>Understands & Decides Actions"]
  C --> D["Windows Desktop Execution<br/>Click · Type · Drag · Switch Apps"]
  D -. "Screen Updates / Human Yield" .-> A
```

The plugin directly reuses your DSH model, provider configuration, and session history—handling live capture, voice, floating UI, and safe Windows desktop execution locally.

---

## Installation

### 1. DeepSeek Harness Desktop (Recommended)

#### Option A: Install Inside Desktop UI (Easiest, no terminal needed)

1. Open **DeepSeek Harness Desktop** and click **Plugins** in the left sidebar.
2. Click **Add Plugin** in the top-right corner, enter any of the following, and click **Install**:
   - **npm package name (Recommended — no build-script approval, supports in-app updates)**:
     ```text
     dsh-plugin-realtime-agent
     ```
   - **Absolute path to a Release `.tgz` tarball** (from [Releases](https://github.com/tofu-zyc/dsh-plugin-realtime-agent/releases)):
     ```text
     C:\Downloads\dsh-plugin-realtime-agent-0.0.4.tgz
     ```
   - **GitHub repository spec**:
     ```text
     github:tofu-zyc/dsh-plugin-realtime-agent#v0.0.4
     ```
     > If prompted that build scripts were blocked, click **Allow these scripts and retry** directly in the dialog.
   - **Absolute path to a locally built checkout** (after running `pnpm install && pnpm run build`):
     ```text
     D:\path\to\dsh-plugin-realtime-agent
     ```
3. Click **Enable Now** once installed (restart DSH Desktop if prompted).

#### Option B: Install via Desktop's Bundled CLI

> [!IMPORTANT]
> Managing Desktop plugins requires **Desktop's own bundled `dsh` command** (enable it from the Desktop menu: **App → Manage dsh command**). A separate npm-installed `dsh` CLI cannot modify the `desktop` profile.

1. Launch DSH Desktop once to initialize its profile, then **fully quit** the application.
2. Run in PowerShell:
   ```powershell
   # Recommended: install directly from npm
   dsh plugin --profile desktop add dsh-plugin-realtime-agent

   # Or install from the downloaded Release .tgz
   dsh plugin --profile desktop add C:\Downloads\dsh-plugin-realtime-agent-0.0.4.tgz

   # Or install directly from GitHub
   dsh plugin --profile desktop add github:tofu-zyc/dsh-plugin-realtime-agent#v0.0.4
   ```
3. Reopen DSH Desktop to start using the plugin.

**Uninstall on Desktop**: Uninstall from the **Plugins** page inside Desktop, or fully quit Desktop and run:

```powershell
dsh plugin --profile desktop remove dsh-plugin-realtime-agent
```

---

### 2. DeepSeek Harness CLI / Web

Install into your `web` profile using any of the options below:

```powershell
# Option 1 (Recommended): directly from npm
dsh plugin --profile web add dsh-plugin-realtime-agent

# Option 2: from GitHub Release .tgz
dsh plugin --profile web add .\dsh-plugin-realtime-agent-0.0.4.tgz

# Option 3: directly from GitHub
dsh plugin --profile web add github:tofu-zyc/dsh-plugin-realtime-agent#v0.0.4

# Option 4: local build (for development)
git clone https://github.com/tofu-zyc/dsh-plugin-realtime-agent.git
cd dsh-plugin-realtime-agent
pnpm install
pnpm run build
dsh plugin --profile web add .
```

> [!NOTE]
> When installing from GitHub via CLI, pnpm ≥ 10 blocks git dependency `prepare` scripts until approved. If prompted, add:
> ```yaml
> allowBuilds:
>   dsh-plugin-realtime-agent: true
> ```
> to your profile's `pnpm-workspace.yaml` and re-run `add`.

**Verify, Launch & Uninstall**:

```powershell
# Confirm the plugin is composed into your profile
dsh --profile web --dump-config

# Launch DSH Web
dsh --profile web

# Uninstall
dsh plugin --profile web remove dsh-plugin-realtime-agent
```

---

## Usage

1. **Choose the Preset**: Open DSH, start a chat with the **Realtime Agent** preset, and select a vision-capable model.
2. **Start**:
   - Send a message in DSH chat to start automatically, **or**
   - Click the **floating blue status ball** on your desktop.
3. **Interact Live**:
   - Hover over the edge tab to expand the ball. Drag it to reposition it. On release it docks to the nearest side and retracts when idle.
   - Hover over the ball for status and select **详情** for recent activity. Right-click to show or hide the input box or disable docking to keep the ball where you drop it.
   - Speak or type in the floating input box and press Enter to submit.
   - Use your mouse/keyboard directly in any other window whenever you want to take over.
4. **Pause & Stop**:
   - **Pause / Resume**: Click the floating ball (or use its right-click menu).
   - **Stop Session**: **Press `Esc` twice quickly** anywhere (or click Stop in the DSH **Realtime** sidebar panel).

---

## Configuration

Override defaults in your DSH profile's `cordis.patch.yml` if needed:

```yaml
voice:
  enabled: true          # Enable or disable voice input
  provider: dsh-speech   # dsh-speech | system-speech | ws-asr
  culture: zh-CN
  wsUrl: ws://127.0.0.1:8765/asr

unified:
  heartbeatMs: 5000      # Periodic observation interval (ms)
  humanIdleMs: 800       # Quiet time before resuming after human input (ms)
  maxFrames: 2           # Max frames attached per turn
```

---

## Local Development

```powershell
pnpm install
pnpm run typecheck   # Type check
pnpm test            # Unit tests
pnpm run build       # Build plugin bundle
pnpm pack            # Create distributable .tgz
```

---

## Roadmap / TODO

`v0.0.4` is an early preview with continuous screen perception, streaming voice & floating input, human-input yielding, double-Esc stop, speculative planning (`PLAN` / `PREPARE` / `AWAIT_*`), and initial native primitives (`OPEN_APP` / `FOCUS_WINDOW`). Key planned optimizations not yet implemented include:

### Shorter Action Paths (Native Primitives & Condition Waits)
- [ ] **More Direct Native Primitives**: Add `OPEN_FILE` (safely open verified local files directly instead of navigating menus/folders) and restricted `OPEN_URL`
- [ ] **Richer Condition Waits**: Expand beyond `frame_change` / `human_idle` to `window_visible`, `window_focused`, `element_visible`, and `file_created` so steps proceed the instant a condition is met

### Window, Focus & Local UI Control Awareness (Fewer Misclicks)
- [ ] **On-Demand Local UI Automation**: Query focused/local control metadata on window change or before execution (without scanning the full tree every frame) to improve targeting accuracy
- [ ] **Same-Name Control Disambiguation**: Disambiguate identical buttons by panel, role, and neighboring labels to avoid clicking the wrong panel or dialog
- [ ] **Scene-Level Change Tracking**: Distinguish real UI layout changes from background noise (clocks, video playback) so valid targets are not unnecessarily invalidated

### Controlled Speculative Execution
- [ ] **Opt-In Low-Risk Early Execution**: After offline replay validation, allow reversible, focus-safe early steps (e.g., launching a clearly requested app or blank tab) once intent stabilizes
- [ ] **Strict High-Risk Guardrails**: Never speculatively execute send, submit, payment, delete, or overwrite actions; always re-verify target and explicit user authorization before dispatch

### Cross-Session Experience Distillation & Retrieval
- [ ] **Reusable Task Experience Memory**: Distill verified successful workflows (preconditions, shortest path, fallback rules—without hardcoding coordinates or specific file paths) and retrieve them on demand when switching apps to cut retries and model turns

### Voice, Long Sessions & Benchmarking
- [ ] **Lower-Latency Local Streaming ASR**: Further optimize streaming interim recognition (e.g., Sherpa-ONNX / `ws-asr`) for faster first-token reaction
- [ ] **Async Voice Feedback (TTS)**: Optional spoken updates with instant interruption when the user speaks
- [ ] **Periodic Long-Session Compaction**: Compact old history periodically while preserving prompt prefix cache stability
- [ ] **Real-Desktop Benchmark Suite**: End-to-end desktop metrics for time-to-first-action, preemption latency, idle NOOP rate, and zero wrong-window inputs
- [ ] **Cross-Platform Support**: Explore macOS and Linux support in the future (currently Windows x64 only)

---

## Keyboard input in split screen

Before typing or sending a shortcut, the plugin checks the foreground window and the control receiving keyboard input. An overlay in the background does not block other apps. Input stops if focus moves to DSH or the floating editor, disappears, or changes mid-command. For diagnostics, check `inputBlockReason` in the `action_recorded` trajectory event. Examples include `foreground_overlay`, `no_keyboard_focus` and `focus_changed_during_input`.

## Known Limitations (`v0.0.4`)

- **Windows x64 only**: macOS and Linux are not supported yet.
- **Early preview**: Visual click accuracy, complex popups, and long multi-step recovery are still under active development.

---

## License

[MIT](./LICENSE) © 2026 [tofu-zyc](https://github.com/tofu-zyc)
