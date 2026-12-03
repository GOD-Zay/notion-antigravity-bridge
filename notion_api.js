const NOTION_API_BASE = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';

function normalizePageId(input) {
    if (!input) return '';
    const cleaned = String(input).trim();
    // Extract 32-char hex ID from a Notion URL or raw ID (with or without dashes)
    const match = cleaned.match(/([0-9a-fA-F]{32})/);
    if (match) {
        const h = match[1].toLowerCase();
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    }
    const dashed = cleaned.match(/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/);
    return dashed ? dashed[1].toLowerCase() : '';
}

async function notionRequest(token, method, endpoint, body = null) {
    const res = await fetch(`${NOTION_API_BASE}${endpoint}`, {
        method,
        headers: {
            'Authorization': `Bearer ${token}`,
            'Notion-Version': NOTION_VERSION,
            'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const msg = data.message || `HTTP ${res.status}`;
        const err = new Error(`Notion API 错误 (${res.status}): ${msg}`);
        err.status = res.status;
        err.code = data.code;
        throw err;
    }
    return data;
}

function extractPageTitle(page) {
    const props = page?.properties || {};
    for (const prop of Object.values(props)) {
        if (prop && prop.type === 'title' && Array.isArray(prop.title)) {
            return prop.title.map((t) => t.plain_text || '').join('').trim();
        }
    }
    return '';
}

async function findPageIdByTitle(token, noteTitle) {
    const data = await notionRequest(token, 'POST', '/search', {
        query: noteTitle,
        filter: { value: 'page', property: 'object' },
        page_size: 20,
    });
    const pages = data.results || [];
    // Exact title match first
    const exact = pages.find((p) => extractPageTitle(p) === noteTitle);
    if (exact) return { pageId: exact.id, title: extractPageTitle(exact) };
    // Partial match fallback
    const partial = pages.find((p) => extractPageTitle(p).includes(noteTitle));
    if (partial) return { pageId: partial.id, title: extractPageTitle(partial) };
    return null;
}

function extractBlockText(block) {
    const type = block?.type;
    if (!type || !block[type]) return '';
    const rich = block[type].rich_text;
    if (Array.isArray(rich)) {
        return rich.map((r) => r.plain_text || '').join('');
    }
    return '';
}

async function readPageBlocks(token, pageId) {
    const lines = [];
    let cursor = undefined;
    let lastBlockId = '';

    while (true) {
        const qs = cursor ? `?page_size=100&start_cursor=${encodeURIComponent(cursor)}` : '?page_size=100';
        const data = await notionRequest(token, 'GET', `/blocks/${pageId}/children${qs}`);
        for (const block of data.results || []) {
            lastBlockId = block.id || lastBlockId;
            const txt = extractBlockText(block);
            if (txt !== '') {
                lines.push(txt);
            }
        }
        if (!data.has_more || !data.next_cursor) break;
        cursor = data.next_cursor;
    }

    return {
        text: lines.join('\n'),
        lastBlockId,
    };
}

function chunkString(str, maxLen = 1800) {
    if (!str) return [''];
    const chunks = [];
    for (let i = 0; i < str.length; i += maxLen) {
        chunks.push(str.slice(i, i + maxLen));
    }
    return chunks;
}

function textToParagraphBlocks(text) {
    const rawLines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    const blocks = [];

    for (const line of rawLines) {
        if (line.length === 0) {
            blocks.push({
                object: 'block',
                type: 'paragraph',
                paragraph: { rich_text: [] },
            });
            continue;
        }
        for (const chunk of chunkString(line, 1800)) {
            blocks.push({
                object: 'block',
                type: 'paragraph',
                paragraph: {
                    rich_text: [{ type: 'text', text: { content: chunk } }],
                },
            });
        }
    }
    return blocks;
}

async function appendTextToPage(token, pageId, text) {
    const blocks = textToParagraphBlocks(text);
    // Notion API allows up to 100 children per PATCH request
    const batchSize = 90;
    for (let i = 0; i < blocks.length; i += batchSize) {
        const batch = blocks.slice(i, i + batchSize);
        await notionRequest(token, 'PATCH', `/blocks/${pageId}/children`, {
            children: batch,
        });
    }
    return { ok: true, blockCount: blocks.length };
}

async function uploadImageBuffer(token, buffer, filename = 'screenshot.jpg', contentType = 'image/jpeg') {
    // Step 1: Create a Notion direct file upload object
    const created = await notionRequest(token, 'POST', '/file_uploads', {
        mode: 'single_part',
        filename,
        content_type: contentType,
    });
    const uploadId = created.id;
    if (!uploadId) {
        throw new Error('Notion file_uploads 创建失败，未返回 upload id');
    }

    // Step 2: Send binary file bytes via multipart/form-data (Node built-in FormData + Blob)
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: contentType }), filename);

    const sendRes = await fetch(`${NOTION_API_BASE}/file_uploads/${uploadId}/send`, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Notion-Version': NOTION_VERSION,
        },
        body: form,
    });
    const sendData = await sendRes.json().catch(() => ({}));
    if (!sendRes.ok) {
        const msg = sendData.message || `HTTP ${sendRes.status}`;
        throw new Error(`Notion 文件上传失败 (${sendRes.status}): ${msg}`);
    }
    return uploadId;
}

async function appendImageReplyToPage(token, pageId, buffer, filename, startDivider, endDivider, caption = '') {
    const uploadId = await uploadImageBuffer(token, buffer, filename, 'image/jpeg');
    const blocks = [
        {
            object: 'block',
            type: 'paragraph',
            paragraph: {
                rich_text: [{ type: 'text', text: { content: startDivider } }],
            },
        },
        {
            object: 'block',
            type: 'image',
            image: {
                type: 'file_upload',
                file_upload: { id: uploadId },
                ...(caption ? { caption: [{ type: 'text', text: { content: caption } }] } : {}),
            },
        },
        {
            object: 'block',
            type: 'paragraph',
            paragraph: {
                rich_text: [{ type: 'text', text: { content: endDivider } }],
            },
        },
    ];
    await notionRequest(token, 'PATCH', `/blocks/${pageId}/children`, {
        children: blocks,
    });
    return { ok: true, uploadId };
}

module.exports = {
    normalizePageId,
    findPageIdByTitle,
    readPageBlocks,
    appendTextToPage,
    uploadImageBuffer,
    appendImageReplyToPage,
};
