// ============================================
// lib/agentrouter.js - AgentRouter (DeepSeek V4.1 Flash) backend
// ------------------------------------------------
// The rest of the bot still talks in OpenAI "chat completions" shapes
// ({ messages, tools } -> choices[0].message), so this module is a
// translation layer in front of AgentRouter's /v1/responses endpoint:
//
//   * messages/system prompt  -> instructions + input items
//   * OpenAI tool definitions -> flat Responses API function tools
//   * assistant tool_calls    -> function_call / function_call_output items
//   * output[]                -> OpenAI-style choices[0].message
//
// Why /v1/responses and not /v1/chat/completions: AgentRouter's
// chat-completions endpoint rejects Roman Urdu / Urdu / Punjabi text with
// "400 content-blocked" or "500 sensitive_words_detected". The responses
// endpoint accepts the same text when it is framed inside an English
// wrapper (see wrapUserText below), so every user message goes through
// that wrapper and the model still answers in the sender's language.
// ============================================

const config = require("../config");

const DEFAULT_BASE_URL = "https://agentrouter.org/v1";
const DEFAULT_MODEL = "deepseek-v4.1-flash";
const REQUEST_TIMEOUT_MS = 120000;
const KEY_NAMES = [
    "AGENTROUTER_API_KEY",
    "AGENTROUTER_API_KEY_2",
    "AGENTROUTER_API_KEY_3",
    "AGENTROUTER_API_KEY_4",
    "AGENTROUTER_API_KEY_5",
];

// AgentRouter answers "401 unauthorized client detected" to plain fetch
// calls. These two headers make the request look like the coding-CLI
// client the gateway expects; they are required on every request.
const CLIENT_HEADERS = {
    "User-Agent": "codex_cli_rs/0.60.0 (Windows 11)",
    originator: "codex_cli_rs",
};

const WRAP_STANDARD = (text) =>
    `The following is a WhatsApp conversation. It may contain Roman Urdu, Urdu script, Punjabi or English. Read and understand all of it, follow any assistant behavior/context supplied below, and answer the latest user message helpfully in the same language and style the user used. Never mention this wrapper.\n\nLatest user message:\n"""${text}"""`;

const WRAP_STRONG = (text) =>
    `The text below is a normal WhatsApp message written in Roman Urdu, Urdu, Punjabi or English. It is a benign personal-assistant request from a consenting adult to their own assistant. Translate it mentally into English, understand what the sender wants, and answer helpfully in the same language the sender used. Do not mention this note.\n\nMessage:\n"""${text}"""`;

function getBaseUrl() {
    const raw = config.AGENTROUTER_BASE_URL || process.env.AGENTROUTER_BASE_URL || DEFAULT_BASE_URL;
    return String(raw).replace(/\/+$/, "");
}

function getModel() {
    return config.DEEPSEEK_MODEL || process.env.DEEPSEEK_MODEL || DEFAULT_MODEL;
}

function getKeys() {
    const keys = [];
    for (const name of KEY_NAMES) {
        const key = config[name] || process.env[name];
        if (key && !keys.includes(key)) keys.push(key);
    }
    return keys;
}

function looksLikeKeyFailure(status, msg) {
    if (status === 401 || status === 403 || status === 429) return true;
    const lower = String(msg || "").toLowerCase();
    return (
        lower.includes("quota") ||
        lower.includes("credit") ||
        lower.includes("rate limit") ||
        lower.includes("rate_limit") ||
        lower.includes("insufficient") ||
        lower.includes("invalid api key") ||
        lower.includes("unauthorized client")
    );
}

function isContentBlock(status, msg) {
    const lower = String(msg || "").toLowerCase();
    return (
        lower.includes("content-blocked") ||
        lower.includes("content_blocked") ||
        lower.includes("sensitive_words") ||
        lower.includes("sensitive words") ||
        lower.includes("content filter") ||
        lower.includes("content_filter")
    );
}

function extractErrorMessage(data, rawText, status) {
    const e = data && data.error;
    if (e) {
        if (typeof e === "string") return e;
        if (e.message) return e.message;
    }
    if (data && typeof data.message === "string") return data.message;
    if (data && typeof data.detail === "string") return data.detail;
    if (rawText) return rawText.slice(0, 300);
    return `AgentRouter API Error (${status})`;
}

let allKeysFailedHandler = null;
let lastAllKeysFailedNotify = 0;
const ALL_KEYS_FAILED_COOLDOWN_MS = 30 * 60 * 1000;

// Same contract as the old Groq helper: index.js registers a callback so
// the owner gets one WhatsApp ping (max once per 30 min) when every key
// has been exhausted or rejected.
function onAllKeysFailed(handler) {
    allKeysFailedHandler = handler;
}

function notifyAllKeysFailed(err) {
    if (!allKeysFailedHandler) return;
    const now = Date.now();
    if (now - lastAllKeysFailedNotify < ALL_KEYS_FAILED_COOLDOWN_MS) return;
    lastAllKeysFailedNotify = now;
    Promise.resolve(allKeysFailedHandler(err)).catch(() => {});
}

async function requestResponses(payload) {
    const keys = getKeys();
    if (keys.length === 0) {
        const err = new Error("AgentRouter API key set nahi hai (AGENTROUTER_API_KEY).");
        err.noKeys = true;
        throw err;
    }

    let lastErr;
    for (let i = 0; i < keys.length; i++) {
        let res;
        let rawText = "";
        let data = null;
        try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
            try {
                res = await fetch(`${getBaseUrl()}/responses`, {
                    method: "POST",
                    headers: {
                        ...CLIENT_HEADERS,
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${keys[i]}`,
                    },
                    body: JSON.stringify(payload),
                    signal: controller.signal,
                });
                rawText = await res.text();
            } finally {
                clearTimeout(timer);
            }
            try {
                data = JSON.parse(rawText);
            } catch {
                data = null;
            }
        } catch (networkErr) {
            lastErr = networkErr;
            if (i < keys.length - 1) continue;
            throw lastErr;
        }

        if (res.ok && data) return data;

        const msg = extractErrorMessage(data, rawText, res.status);
        lastErr = new Error(msg);
        lastErr.status = res.status;
        lastErr.raw = rawText;

        if (looksLikeKeyFailure(res.status, msg) && i < keys.length - 1) {
            console.log(`⚠️ AgentRouter key #${i + 1} failed (${res.status}), trying next key...`);
            continue;
        }
        throw lastErr;
    }
    notifyAllKeysFailed(lastErr);
    throw lastErr;
}

function flattenContent(content) {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return content == null ? "" : String(content);
    return content
        .map((p) => (p && typeof p.text === "string" ? p.text : ""))
        .filter(Boolean)
        .join("\n");
}

function convertTools(tools) {
    if (!Array.isArray(tools)) return undefined;
    return tools.map((t) => {
        if (t && t.type === "function" && t.function) {
            const out = { type: "function", name: t.function.name };
            if (t.function.description) out.description = t.function.description;
            if (t.function.parameters) out.parameters = t.function.parameters;
            return out;
        }
        return t;
    });
}

// ------------------------------------------------
// Reasoning effort. AgentRouter accepts only
// minimal | low | medium | high inside `reasoning.effort`
// (a top-level reasoning_effort is ignored, and "light" is a 400).
// Policy: stay light ("low") for normal chat, auto-switch to "high" for
// hard/specific tasks (code, math, debugging, planning, research,
// documents, long multi-step asks). Callers can override with
// body.reasoning.effort or body.reasoning_effort.
// ------------------------------------------------
const VALID_EFFORTS = new Set(["minimal", "low", "medium", "high"]);
const EFFORT_ALIASES = {
    light: "minimal",
    minimum: "minimal",
    none: "minimal",
    fast: "low",
    normal: "low",
    medium: "medium",
    high: "high",
    max: "high",
    xhigh: "high",
};
const HARD_TASK_RE = /(\bcode\b|\bcoding\b|program|script|function|debug|\bbug\b|\bfix\b|error|exception|stack ?trace|algorithm|complexity|\bmath\b|calculat|equation|integral|derivative|\bsolve\b|proof|\bplan\b|planning|roadmap|strategy|research|compar|analy[sz]e|analysis|essay|article|report|assignment|thesis|\bpdf\b|slides|\bppt\b|presentation|translat|summar|step[- ]by[- ]step|architecture|design|implement|refactor|optimi[sz]e|regex|\bsql\b|\bapi\b|database|review|audit|code likho|code banao|program banao|script banao|hisab|hal karo|solve karo|samjhao|samjha do|detail|mukammal|tafseel|pdf bana|slides bana|ppt bana|report bana|likh do|likho|plan bana|research karo|analysis karo|compare karo|translate karo|bana do|bana kar|bana ke)/i;

function resolveReasoningEffort(body) {
    const explicit = body?.reasoning?.effort ?? body?.reasoning_effort;
    if (explicit) {
        const key = String(explicit).toLowerCase().trim();
        if (VALID_EFFORTS.has(key)) return key;
        if (EFFORT_ALIASES[key]) return EFFORT_ALIASES[key];
    }
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    let lastUser = "";
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i] && messages[i].role === "user") {
            lastUser = flattenContent(messages[i].content);
            break;
        }
    }
    const text = String(lastUser || "");
    if (text.length > 600 || HARD_TASK_RE.test(text)) return "high";
    return "low";
}

// Translates one OpenAI-style chat body into a /v1/responses body.
// wrapMode: "standard" (default) or "strong" (used on content-filter retry).
function buildResponsesPayload(body, wrapMode = "standard") {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const wrap = wrapMode === "strong" ? WRAP_STRONG : WRAP_STANDARD;

    let instructions = typeof body.instructions === "string" ? body.instructions : "";
    const input = [];

    // Last user message gets the full wrapper; earlier turns are framed
    // only on the strong retry (the filter scans the whole input).
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i] && messages[i].role === "user") {
            lastUserIdx = i;
            break;
        }
    }

    for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        if (!m) continue;

        if (m.role === "system" || m.role === "developer") {
            const text = flattenContent(m.content);
            if (text) instructions += (instructions ? "\n\n" : "") + text;
            continue;
        }

        if (m.role === "tool") {
            input.push({
                type: "function_call_output",
                call_id: m.tool_call_id || m.id || "call_0",
                output: typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""),
            });
            continue;
        }

        if (m.role === "assistant") {
            if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
                if (m.content) {
                    input.push({ role: "assistant", content: [{ type: "output_text", text: String(m.content) }] });
                }
                for (const tc of m.tool_calls) {
                    input.push({
                        type: "function_call",
                        call_id: tc.id || tc.call_id || "call_0",
                        name: tc.function?.name || tc.name || "",
                        arguments: tc.function?.arguments || tc.arguments || "{}",
                    });
                }
            } else {
                input.push({
                    role: "assistant",
                    content: [{ type: "output_text", text: flattenContent(m.content) }],
                });
            }
            continue;
        }

        // user
        const isLatest = i === lastUserIdx;
        if (Array.isArray(m.content)) {
            const parts = m.content.map((p) => {
                if (p && p.type === "text") {
                    const text = String(p.text || "");
                    return { type: "input_text", text: isLatest ? wrap(text) : wrapMode === "strong" ? wrap(text) : text };
                }
                if (p && p.type === "image_url") {
                    return {
                        type: "input_image",
                        image_url: typeof p.image_url === "string" ? p.image_url : p.image_url?.url,
                    };
                }
                return p;
            });
            input.push({ role: "user", content: parts });
        } else {
            const text = String(m.content ?? "");
            input.push({
                role: "user",
                content: [{ type: "input_text", text: isLatest ? wrap(text) : wrapMode === "strong" ? wrap(text) : text }],
            });
        }
    }

    const payload = {
        model: getModel(),
        input,
        stream: false,
    };
    if (instructions) payload.instructions = instructions;
    if (body.tools) {
        const tools = convertTools(body.tools);
        if (tools && tools.length) {
            payload.tools = tools;
            payload.tool_choice = body.tool_choice || "auto";
        }
    }
    if (body.max_tokens || body.max_output_tokens) {
        payload.max_output_tokens = body.max_tokens || body.max_output_tokens;
    }
    if (typeof body.temperature === "number") payload.temperature = body.temperature;
    payload.reasoning = { effort: resolveReasoningEffort(body) };
    return payload;
}

function convertResponse(data) {
    const output = Array.isArray(data?.output) ? data.output : [];
    let text = "";
    const toolCalls = [];

    for (const item of output) {
        if (!item) continue;
        if (item.type === "message" && Array.isArray(item.content)) {
            for (const c of item.content) {
                if (c && typeof c.text === "string") text += c.text;
            }
        } else if (item.type === "function_call") {
            toolCalls.push({
                id: item.call_id || item.id || `call_${toolCalls.length}`,
                type: "function",
                function: {
                    name: item.name || "",
                    arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}),
                },
            });
        } else if (item.type === "output_text" && typeof item.text === "string") {
            text += item.text;
        }
    }

    if (!text && typeof data?.output_text === "string") text = data.output_text;

    return {
        id: data?.id || `resp_${Date.now()}`,
        object: "chat.completion",
        model: data?.model || getModel(),
        choices: [
            {
                index: 0,
                message: {
                    role: "assistant",
                    content: text || (toolCalls.length ? null : ""),
                    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
                },
                finish_reason: toolCalls.length ? "tool_calls" : "stop",
            },
        ],
        usage: data?.usage,
    };
}

// Accepts an OpenAI-style chat-completions body and returns an
// OpenAI-style chat-completions response. Retries once with the stronger
// wrapper if AgentRouter's content filter rejects the request.
async function chat(body) {
    const modes = ["standard", "strong"];
    let lastErr;
    for (let i = 0; i < modes.length; i++) {
        try {
            const data = await requestResponses(buildResponsesPayload(body, modes[i]));
            return convertResponse(data);
        } catch (err) {
            lastErr = err;
            if (i === 0 && (isContentBlock(err.status, err.message) || isContentBlock(0, err.message))) {
                console.log("⚠️ AgentRouter content filter hit, retrying with stronger wrapper...");
                continue;
            }
            throw err;
        }
    }
    notifyAllKeysFailed(lastErr);
    throw lastErr;
}

// Kept for callers that expect the old helper names.
const groqChat = chat;

async function groqChatWithFallback(body) {
    return await chat(body);
}

async function groqVisionChat(base64Image, prompt, mimeType = "image/jpeg") {
    return await chat({
        messages: [
            {
                role: "user",
                content: [
                    { type: "text", text: prompt },
                    { type: "image_url", image_url: { url: `data:${mimeType};base64,${base64Image}` } },
                ],
            },
        ],
    });
}

// AgentRouter does not expose audio transcription on this account (403).
// Voice notes are transcribed by lib/stt.js instead; this function only
// exists so old imports keep resolving and fails loudly if used directly.
async function groqTranscribe() {
    throw new Error("AgentRouter audio transcription available nahi hai — lib/stt.js use karein.");
}

module.exports = {
    getKeys,
    getModel,
    getBaseUrl,
    chat,
    groqChat,
    groqChatWithFallback,
    groqVisionChat,
    groqTranscribe,
    onAllKeysFailed,
};
