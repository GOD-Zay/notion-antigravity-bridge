const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const {
    normalizePageId,
    findPageIdByTitle,
    readPageBlocks,
    appendTextToPage,
    appendImageReplyToPage,
} = require('./notion_api');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const STATE_PATH = path.join(__dirname, 'state.json');
const LOG_PATH = path.join(__dirname, 'bridge.log');
const UIA_SCRIPT = path.join(__dirname, 'notion_uia.ps1');

const origLog = console.log.bind(console);
const origErr = console.error.bind(console);
function writeLogFile(prefix, args) {
    try {
        const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
        fs.appendFileSync(LOG_PATH, `${prefix}${line}\n`, 'utf8');
    } catch (_) {}
}
console.log = (...args) => { origLog(...args); writeLogFile('', args); };
console.error = (...args) => { origErr(...args); writeLogFile('[ERR] ', args); };

// Reuse battle-tested Antigravity CDP controller from antigravity-telegram-suite
const SUITE_DIR = path.join(__dirname, '..', 'antigravity-telegram-suite');
const dotenv = require(path.join(SUITE_DIR, 'node_modules', 'dotenv'));
// FeatureHub injects empty params as empty env vars; drop them so .env values can apply
for (const k of ['NOTION_TOKEN', 'NOTION_PAGE_ID', 'NOTE_TITLE']) {
    if (process.env[k] !== undefined && process.env[k].trim() === '') delete process.env[k];
}
// Load local .env first (without overriding FeatureHub env params), then suite .env
dotenv.config({ path: path.join(__dirname, '.env'), override: false });
dotenv.config({ path: path.join(SUITE_DIR, '.env'), override: false });

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
if (process.env.NOTE_TITLE) config.noteTitle = process.env.NOTE_TITLE.trim();
if (process.env.TRIGGER_SUFFIX) config.triggerSuffix = process.env.TRIGGER_SUFFIX;
if (process.env.POLL_INTERVAL_MS) config.pollIntervalMs = parseInt(process.env.POLL_INTERVAL_MS, 10) || config.pollIntervalMs;
if (process.env.CDP_PORT) config.cdpPort = parseInt(process.env.CDP_PORT, 10) || config.cdpPort;

const NOTION_TOKEN = (process.env.NOTION_TOKEN || '').trim();
const RAW_PAGE_ID = (process.env.NOTION_PAGE_ID || '').trim();
const FORCE_UIA = (process.env.BRIDGE_MODE || '').toLowerCase() === 'uia';
const USE_API_MODE = Boolean(NOTION_TOKEN) && !FORCE_UIA;
if (USE_API_MODE && config.pollIntervalMs < 2000) {
    config.pollIntervalMs = 2000;
}

const { loadLocale } = require(path.join(SUITE_DIR, 'src', 'i18n'));
loadLocale('zh');
const {
    snapshotChatState,
    sendViaCDP,
    waitForAgentResponse,
    getFullLatestResponse,
    captureFullIDEScreenshot,
    listAgentThreads,
    switchAgentThread,
    triggerNewChat,
    getActiveThreadId,
} = require(path.join(SUITE_DIR, 'src', 'cdp_controller'));

function nowStr() {
    return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

function loadState() {
    try {
        if (fs.existsSync(STATE_PATH)) {
            return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
        }
    } catch (_) {}
    return { lastProcessedHash: null };
}

function saveState(state) {
    try {
        fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8');
    } catch (e) {
        console.error(`[${nowStr()}] 保存状态失败:`, e.message);
    }
}

function sha256(str) {
    return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function cleanNotionText(raw) {
    if (!raw) return '';
    return raw
        .replace(/[\uFEFF\uFFFC]/g, '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n');
}

function runUia(args) {
    return new Promise((resolve, reject) => {
        execFile(
            'powershell.exe',
            ['-STA', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', UIA_SCRIPT, ...args],
            { timeout: 15000, maxBuffer: 5 * 1024 * 1024 },
            (err, stdout, stderr) => {
                const out = (stdout || '').trim();
                if (out) {
                    try {
                        return resolve(JSON.parse(out));
                    } catch (_) {}
                }
                if (err) {
                    return reject(new Error((stderr || out || err.message).trim()));
                }
                reject(new Error(`Unexpected UIA output: ${out}`));
            }
        );
    });
}

let resolvedPageId = normalizePageId(RAW_PAGE_ID);
let resolvedPageTitle = config.noteTitle;

async function ensureApiPageId() {
    if (resolvedPageId) return resolvedPageId;
    const found = await findPageIdByTitle(NOTION_TOKEN, config.noteTitle);
    if (!found) {
        return '';
    }
    resolvedPageId = found.pageId;
    resolvedPageTitle = found.title || config.noteTitle;
    console.log(`[${nowStr()}] ✓ 已自动关联 Notion 页面：《${resolvedPageTitle}》(${resolvedPageId})`);
    return resolvedPageId;
}

async function readNotionNote() {
    if (USE_API_MODE) {
        const pageId = await ensureApiPageId();
        if (!pageId) {
            return { found: false, reason: 'api_page_not_found' };
        }
        const { text, lastBlockId } = await readPageBlocks(NOTION_TOKEN, pageId).catch((err) => {
            if (err && err.status === 404 && !RAW_PAGE_ID) {
                resolvedPageId = '';
            }
            throw err;
        });
        return {
            found: true,
            docName: resolvedPageTitle,
            winName: resolvedPageTitle,
            text,
            lastBlockId,
        };
    }
    return runUia(['-Action', 'read', '-NoteTitle', config.noteTitle]);
}

async function appendToNotionNote(text) {
    if (USE_API_MODE) {
        const pageId = await ensureApiPageId();
        if (!pageId) {
            return { ok: false, reason: 'api_page_not_found' };
        }
        return appendTextToPage(NOTION_TOKEN, pageId, text);
    }
    const tmpFile = path.join(os.tmpdir(), `notion_reply_${Date.now()}.txt`);
    fs.writeFileSync(tmpFile, text, 'utf8');
    try {
        return await runUia(['-Action', 'append', '-NoteTitle', config.noteTitle, '-TextFile', tmpFile]);
    } finally {
        try { fs.unlinkSync(tmpFile); } catch (_) {}
    }
}

function extractTriggeredQuestion(rawText, lastBlockId = '') {
    const text = cleanNotionText(rawText);
    const lines = text.split('\n');
    const firstNonEmpty = lines.find((l) => l.trim().length > 0)?.trim() || '';

    let segment = text;
    let dividerCount = 0;
    let searchPos = 0;
    while (true) {
        const found = text.indexOf(config.endDivider, searchPos);
        if (found === -1) break;
        dividerCount++;
        searchPos = found + config.endDivider.length;
    }

    const endIdx = text.lastIndexOf(config.endDivider);
    if (endIdx !== -1) {
        segment = text.slice(endIdx + config.endDivider.length);
    } else if (firstNonEmpty === config.noteTitle) {
        const titlePos = text.indexOf(config.noteTitle);
        segment = text.slice(titlePos + config.noteTitle.length);
    }

    const cleanedLines = segment
        .split('\n')
        .filter((line) => {
            const t = line.trim();
            return t !== '按 / 插入区块' && t !== '开始使用' && t !== '开始转录' && t !== '万事问 AI' && t !== '数据库' && t !== '表单' && t !== '模板';
        });

    const trimmed = cleanedLines.join('\n').trim();
    if (!trimmed) return null;

    if (!trimmed.endsWith(config.triggerSuffix)) {
        return null;
    }

    const question = trimmed.slice(0, -config.triggerSuffix.length).trim();
    if (!question) return null;

    const hashSeed = lastBlockId
        ? `${dividerCount}::${lastBlockId}::${trimmed}`
        : `${dividerCount}::${trimmed}`;
    return { question, segmentHash: sha256(hashSeed) };
}

async function fetchFlatThreads(port) {
    const workspaces = await listAgentThreads(port);
    const flat = [];
    for (const ws of workspaces || []) {
        for (const th of ws.threads || []) {
            const name = (th.name || '').trim();
            // Skip internal subagent/background sessions that have no title and aren't in the sidebar
            if (!name || name === 'Untitled Conversation') continue;
            flat.push({
                workspace: ws.workspace || 'Default',
                name,
                threadId: th.threadId || null,
                time: th.time || '',
                pinned: !!th.pinned,
                updatedAt: th.updatedAt || 0,
            });
        }
    }
    flat.sort((a, b) => (b.pinned - a.pinned) || (b.updatedAt - a.updatedAt));
    return flat;
}

async function captureFullDesktopScreen() {
    const tmpPath = path.join(os.tmpdir(), `notion_screen_${Date.now()}.jpg`);
    const escapedPath = tmpPath.replace(/'/g, "''");
    const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
public class DpiHelper {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
[DpiHelper]::SetProcessDPIAware() | Out-Null
$bounds = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bmp.Size)
$bmp.Save('${escapedPath}', [System.Drawing.Imaging.ImageFormat]::Jpeg)
$g.Dispose()
$bmp.Dispose()
`;
    try {
        await new Promise((resolve, reject) => {
            execFile(
                'powershell.exe',
                ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
                { timeout: 15000 },
                (err, _stdout, stderr) => {
                    if (err) reject(new Error((stderr || err.message).trim()));
                    else resolve();
                }
            );
        });
        return fs.readFileSync(tmpPath);
    } finally {
        try { fs.unlinkSync(tmpPath); } catch (_) {}
    }
}

async function appendImageToNotion(buffer, filename, caption = '') {
    if (!USE_API_MODE) {
        throw new Error('截图上传仅支持 Notion 官方 API 纯后台模式（请先配置 NOTION_TOKEN）');
    }
    const pageId = await ensureApiPageId();
    if (!pageId) {
        return { ok: false, reason: 'api_page_not_found' };
    }
    return appendImageReplyToPage(
        NOTION_TOKEN,
        pageId,
        buffer,
        filename,
        config.startDivider,
        config.endDivider,
        caption
    );
}

async function handleBridgeCommand(question) {
    const port = config.cdpPort;
    const cmd = question.trim();

    if (/^\/screen$/i.test(cmd)) {
        console.log(`[${nowStr()}] -> 正在截取电脑全屏...`);
        const buffer = await captureFullDesktopScreen();
        return {
            type: 'image',
            buffer,
            filename: `desktop_${Date.now()}.jpg`,
            caption: `🖥️ 电脑全屏截图 (${nowStr()})`,
        };
    }

    if (/^\/screenshot$/i.test(cmd)) {
        console.log(`[${nowStr()}] -> 正在截取 Antigravity 页面 (CDP ${port})...`);
        const buffer = await captureFullIDEScreenshot(port);
        return {
            type: 'image',
            buffer,
            filename: `antigravity_${Date.now()}.jpg`,
            caption: `📸 Antigravity 页面截图 (${nowStr()})`,
        };
    }

    if (/^\/list(\s+.*)?$/i.test(cmd)) {
        const keyword = cmd.replace(/^\/list/i, '').trim().toLowerCase();
        const all = await fetchFlatThreads(port);
        const activeId = await getActiveThreadId(port).catch(() => null);
        const filtered = keyword
            ? all.filter((th) => th.name.toLowerCase().includes(keyword) || th.workspace.toLowerCase().includes(keyword))
            : all;
        const shown = filtered.slice(0, 15);

        state.lastListedThreads = shown;
        saveState(state);

        if (shown.length === 0) {
            return keyword ? `未找到包含「${keyword}」的对话。` : '未获取到 Antigravity 对话列表（请确认 Antigravity 已开启远程模式 9333 端口）。';
        }

        const lines = ['📋 Antigravity 对话列表（回复 /use 编号== 切换）：'];
        shown.forEach((th, idx) => {
            const isActive = activeId && th.threadId === activeId;
            const flags = [th.pinned ? '📌' : '', isActive ? '👉[当前]' : ''].filter(Boolean).join('');
            const timeStr = th.time ? ` (${th.time})` : '';
            const wsStr = th.workspace && th.workspace !== 'Default' ? ` [${th.workspace}]` : '';
            lines.push(`${idx + 1}. ${flags ? flags + ' ' : ''}${th.name}${wsStr}${timeStr}`);
        });
        lines.push('\n用法：/use 2== 切换到第 2 个对话；/new== 新建空白对话');
        return lines.join('\n');
    }

    if (/^\/use\s+.+$/i.test(cmd)) {
        const arg = cmd.replace(/^\/use/i, '').trim();
        let target = null;

        if (/^\d+$/.test(arg)) {
            const idx = parseInt(arg, 10) - 1;
            const list = Array.isArray(state.lastListedThreads) && state.lastListedThreads.length > 0
                ? state.lastListedThreads
                : await fetchFlatThreads(port);
            if (idx >= 0 && idx < list.length) {
                target = list[idx];
            } else {
                return `❌ 编号 ${arg} 超出范围（当前列表共 ${list.length} 个对话，请先发送 /list== 查看）。`;
            }
        } else {
            const all = await fetchFlatThreads(port);
            const kw = arg.toLowerCase();
            target = all.find((th) => th.name.toLowerCase().includes(kw));
            if (!target) {
                return `❌ 未找到标题包含「${arg}」的对话，请先发送 /list== 查看列表。`;
            }
        }

        const ok = await switchAgentThread(port, target.name, target.workspace === 'Default' ? null : target.workspace, target.threadId);
        if (!ok) {
            return `❌ 切换到对话「${target.name}」失败，请确认 Antigravity 窗口未最小化。`;
        }
        return `✅ 已切换到对话：${target.name}\n现在可以直接在下面输入你的问题并以 == 结尾发送。`;
    }

    if (/^\/new$/i.test(cmd)) {
        const ok = await triggerNewChat(port);
        if (!ok) {
            return '❌ 新建对话失败，请确认 Antigravity 已开启远程模式（9333 端口）。';
        }
        return '✅ 已在 Antigravity 中新建空白对话！\n现在可以直接在下面输入你的问题并以 == 结尾发送。';
    }

    return null;
}

async function askAntigravity(question) {
    const cmdReply = await handleBridgeCommand(question);
    if (cmdReply !== null) {
        console.log(`[${nowStr()}] ✓ 已通过纯代码执行控制指令（0 额度消耗）`);
        return cmdReply;
    }

    const port = config.cdpPort;
    console.log(`[${nowStr()}] -> 正在发送问题给 Antigravity (CDP ${port})...`);

    await snapshotChatState(port);
    const sent = await sendViaCDP(question, port);
    if (!sent) {
        throw new Error(`无法通过 CDP 端口 ${port} 发送消息，请确认 Antigravity 已开启远程调试端口 9333。`);
    }

    console.log(`[${nowStr()}] -> 等待 Antigravity 思考并生成回答...`);
    const finished = await waitForAgentResponse(port, config.responseTimeoutMs);
    if (!finished) {
        throw new Error('等待 Antigravity 回答超时。');
    }

    const res = await getFullLatestResponse(port);
    const replyText = (typeof res === 'string' ? res : res?.text || '').trim();
    if (!replyText) {
        throw new Error('未获取到 Antigravity 的回复内容。');
    }
    return replyText;
}

function formatReply(replyText) {
    return [
        config.startDivider,
        replyText,
        config.endDivider,
    ].join('\n');
}

let isBusy = false;
let lastStatusMsg = '';
const state = loadState();

function logStatusOnce(msg) {
    if (msg !== lastStatusMsg) {
        lastStatusMsg = msg;
        console.log(`[${nowStr()}] ${msg}`);
    }
}

async function pollOnce() {
    if (isBusy) return;

    try {
        const res = await readNotionNote();
        if (!res.found) {
            if (res.reason === 'api_page_not_found') {
                logStatusOnce(`未找到已授权的 Notion 页面「${config.noteTitle}」，请在 Notion 页面右上角「...」->「连接 (Connections)」中授权你的 Integration！`);
            } else if (res.reason === 'notion_not_running') {
                logStatusOnce('当前为 UIA 窗口模式：等待 Notion 启动（或点卡片齿轮 ⚙ 填入 NOTION_TOKEN 升级为官方 API 纯后台模式）...');
            } else if (res.reason === 'notion_window_not_found') {
                logStatusOnce('检测到 Notion 在后台运行但窗口不可见，请打开 Notion 主窗口（或填入 NOTION_TOKEN 使用纯后台 API 模式）...');
            } else if (res.reason === 'no_document_accessibility') {
                logStatusOnce('检测到 Notion 已打开，但未开启无障碍树，请在 FeatureHub 开启「Notion 监听模式」（或填入 NOTION_TOKEN 使用纯后台 API 模式）。');
            } else {
                logStatusOnce(`等待打开「${config.noteTitle}」页面... (${res.reason || 'unknown'})`);
            }
            return;
        }

        if (!USE_API_MODE) {
            const docName = (res.docName || '').trim();
            const winName = (res.winName || '').trim();
            const isTargetPage =
                docName === config.noteTitle ||
                docName.includes(config.noteTitle) ||
                winName.includes(config.noteTitle);

            if (!isTargetPage) {
                logStatusOnce(`当前打开的是「${docName || winName || '其他页面'}」，静默待机中（仅监听「${config.noteTitle}」）...`);
                return;
            }
        }

        const modeLabel = USE_API_MODE ? '官方 API 纯后台' : '桌面 UIA';
        logStatusOnce(`正在通过【${modeLabel}】实时监听 Notion 页面「${res.docName || config.noteTitle}」（结尾输入 ${config.triggerSuffix} 即可触发提问，0 额度消耗）`);

        const match = extractTriggeredQuestion(res.text, res.lastBlockId || '');
        if (!match) return;
        if (match.segmentHash === state.lastProcessedHash) return;

        isBusy = true;
        console.log(`\n[${nowStr()}] 检测到新提问！`);
        console.log(`问题内容: ${match.question}`);

        state.lastProcessedHash = match.segmentHash;
        saveState(state);

        let replyResult;
        try {
            replyResult = await askAntigravity(match.question);
        } catch (err) {
            console.error(`[${nowStr()}] ✗ 调用 Antigravity 失败:`, err.message);
            replyResult = `❌ 执行出错：${err.message}`;
        }

        let writeRes;
        if (replyResult && typeof replyResult === 'object' && replyResult.type === 'image') {
            console.log(`[${nowStr()}] ✓ 截图完成（${Math.round(replyResult.buffer.length / 1024)} KB），正在上传并写入 Notion 页面...`);
            try {
                writeRes = await appendImageToNotion(replyResult.buffer, replyResult.filename, replyResult.caption);
            } catch (err) {
                console.error(`[${nowStr()}] ✗ 上传截图到 Notion 失败:`, err.message);
                writeRes = await appendToNotionNote(formatReply(`❌ 截图上传失败：${err.message}`));
            }
        } else {
            const answerText = typeof replyResult === 'string' ? replyResult : String(replyResult || '');
            console.log(`[${nowStr()}] ✓ 收到 Antigravity 回答（${answerText.length} 字），正在写回 Notion 页面...`);
            writeRes = await appendToNotionNote(formatReply(answerText));
        }

        if (writeRes && writeRes.ok) {
            console.log(`[${nowStr()}] ✓ 已成功写入 Notion「${res.docName || config.noteTitle}」并加上分割线！继续纯后台监听...\n`);
        } else {
            console.error(`[${nowStr()}] ✗ 写回 Notion 失败:`, writeRes);
        }
    } catch (err) {
        console.error(`[${nowStr()}] 监听异常:`, err.message);
    } finally {
        isBusy = false;
    }
}

console.log('===================================================');
console.log('  Notion 笔记 <-> Antigravity 实时监听桥接已启动');
console.log(`  运行模式: ${USE_API_MODE ? 'Notion 官方 API 纯后台模式（免开窗口、不抢焦点）' : '本地桌面 UIA 模式（填入 NOTION_TOKEN 可切换为纯后台 API）'}`);
console.log(`  监听页面: 《${config.noteTitle}》`);
console.log(`  触发符号: 结尾输入 ${config.triggerSuffix}`);
console.log(`  轮询间隔: ${config.pollIntervalMs / 1000} 秒（0 AI 额度消耗）`);
console.log(`  Antigravity CDP 端口: ${config.cdpPort}`);
console.log('===================================================\n');

pollOnce();
setInterval(pollOnce, config.pollIntervalMs);
