# Notion <-> Antigravity 实时监听对话桥接

通过 Windows UI Automation 实时监听 Notion 桌面端指定页面（默认 `监听与对话`），自动将结尾带 `==` 的提问发送给本地 Antigravity（CDP 9333），并将回答自动写回 Notion 页面，借助 Notion 的实时云同步实现手机/多端低延迟远程对话。

## 功能特性

- **低延迟实时同步**：依托 Notion 桌面端实时同步能力，1.5 秒轮询，无需模拟点击刷新。
- **零额度待机**：纯本地代码监听与指令处理，待机不消耗任何 AI 额度。
- **完整控制指令**：
  - `/list==`：查看 Antigravity 最近对话列表
  - `/use 编号或关键词==`：切换当前对话
  - `/new==`：新建空白对话
  - `你的问题==`：向当前对话提问并自动写回带分割线的回答

## 环境要求

- Windows 10 / 11
- Node.js 18+
- Notion 桌面客户端（需以 `--force-renderer-accessibility` 参数启动）
- Antigravity（需以 `--remote-debugging-port=9333` 启动）

## 使用方法

1. 启动 Notion 监听模式：
   ```powershell
   & "$env:LOCALAPPDATA\Programs\Notion\Notion.exe" --force-renderer-accessibility
   ```
2. 在 Notion 中打开标题为 **`监听与对话`** 的页面。
3. 启动桥接监听程序：
   ```powershell
   node index.js
   ```
4. 推荐直接配合 [FeatureHub](https://github.com/GOD-Zay/feature-hub) 一键开关控制「Notion 监听模式」和「Notion 笔记监听对话桥接」。

## 配置说明

可在 `config.json` 中或通过环境变量自定义：
- `NOTE_TITLE`：监听的 Notion 页面标题（默认 `监听与对话`）
- `TRIGGER_SUFFIX`：触发提问的结尾符号（默认 `==`）
- `POLL_INTERVAL_MS`：轮询间隔毫秒数（默认 `1500`）
- `CDP_PORT`：Antigravity 远程调试端口（默认 `9333`）
