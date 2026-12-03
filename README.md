# Notion <-> Antigravity 实时监听对话桥接

实时监听 Notion 指定页面（默认 `监听与对话`），自动将结尾带 `==` 的提问发送给本地 Antigravity（CDP 9333），并将回答自动写回 Notion 页面。

支持 **Notion 官方 API 纯后台模式**（推荐：无需打开 Notion 桌面端、不抢焦点、不碰剪贴板、手机实时同步）和 **本地桌面 UIA 模式**。

## 功能特性

- **官方 API 纯后台运行**：填入 `NOTION_TOKEN` 即自动启用，完全静默读写 Notion Block，零窗口弹窗干扰。
- **自动发现页面**：只需授权 Integration 到目标页面，无需手动查找 Page ID（也支持直接粘贴页面链接或 ID）。
- **零额度待机**：纯本地代码监听与指令处理，待机不消耗任何 AI 额度。
- **完整控制指令**：
  - `/list==`：查看 Antigravity 最近对话列表
  - `/use 编号或关键词==`：切换当前对话
  - `/new==`：新建空白对话
  - `/screen==`：截取电脑整个桌面屏幕并直接传图回 Notion 页面
  - `/screenshot==`：截取 Antigravity 窗口页面并直接传图回 Notion 页面
  - `你的问题==`：向当前对话提问并自动写回带分割线的回答

## 环境要求

- Windows 10 / 11
- Node.js 18+（使用内置 `fetch`，零额外依赖）
- Antigravity（以 `--remote-debugging-port=9333` 启动）

## 官方 API 纯后台模式配置（1 分钟完成）

1. 打开 [Notion My Integrations](https://www.notion.so/profile/integrations)，点击 **新建集成（New integration）**：
   - 名称随意（如 `Antigravity Bridge`），选择你的工作区，保存后复制 **内部集成密钥（Internal Integration Secret，以 `ntn_` 或 `secret_` 开头）**。
2. 打开你的 Notion 页面 **「监听与对话」**，点击右上角 **`...`** → **连接（Connections）** → 勾选刚才新建的集成。
3. 在 **FeatureHub** 的「Notion 笔记监听对话桥接」卡片上点 **`⚙`**，粘贴到 `NOTION_TOKEN`（或复制 `.env.example` 为 `.env` 填入 `NOTION_TOKEN=***`）。
4. 打开开关即可纯后台实时监听！
