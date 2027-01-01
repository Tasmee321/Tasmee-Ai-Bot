// ============================================
// commands.js - All bot commands in ONE file
// To add a new command: just add a new object to the array below
// ============================================

const { downloadMediaMessage } = require("@whiskeysockets/baileys");
const sharp = require("sharp");
const fs = require("fs");
const path = require("path");
const config = require("./config");
const memory = require("./lib/memory");
const groq = require("./lib/groq");
const { setConfig: persistConfig } = require("./lib/configdb");
const islamicdb = require("./lib/islamicdb");
const { ASMA_UL_HUSNA, DUAS } = require("./lib/islamicdata");
const binaries = require("./lib/binaries");
const { webSearch } = require("./lib/websearch");
const docgen = require("./lib/docgen");
const youtube = require("./lib/youtube");

// WhatsApp rejects media above ~16MB; leave headroom for container overhead.
const MAX_WHATSAPP_MEDIA_BYTES = 15.5 * 1024 * 1024;

// Every toggle/setting command below should use this instead of a plain
// `config.X = Y` assignment — it updates the in-memory config the bot is
// using right now AND writes it to data/config.json, so the setting
// survives a restart/crash instead of silently resetting to the default.
function updateConfig(config, key, value) {
    config[key] = value;
    try {
        persistConfig(key, value);
    } catch (err) {
        console.log(`⚠️ Failed to persist config.${key}:`, err.message);
    }
}

const fetch = global.fetch;

// Shared by .analyze / .ocr / .imgurl — grabs the image whether it was sent
// directly with the command as caption, or the command was used as a reply
// to an earlier image.
function getTargetImageMessage(msg) {
    const quoted = msg.message.extendedTextMessage?.contextInfo?.quotedMessage;
    const targetMsg = quoted ? { message: quoted, key: msg.key } : msg;
    if (!targetMsg.message?.imageMessage) return null;
    return targetMsg;
}

// Shared by .pdf / .pdfsummary — grabs a PDF whether it was sent directly
// with the command as caption, or the command was used as a reply to an
// earlier PDF document.
function getTargetDocumentMessage(msg) {
    const quoted = msg.message.extendedTextMessage?.contextInfo?.quotedMessage;
    const targetMsg = quoted ? { message: quoted, key: msg.key } : msg;
    if (!targetMsg.message?.documentMessage) return null;
    return targetMsg;
}

// pdf-parse v1 exported a callable function; v2 (installed here) exports a
// PDFParse class. Support both so an older lockfile still works.
async function extractPdfText(buffer) {
    let mod;
    try {
        mod = require("pdf-parse");
    } catch {
        throw new Error("PDF support install nahi hui — server par 'npm install' chala kar 'pm2 restart' karein.");
    }
    if (typeof mod === "function") {
        const data = await mod(buffer);
        return data.text || "";
    }
    const { PDFParse } = mod;
    if (typeof PDFParse !== "function") throw new Error("pdf-parse ka unsupported version install hai.");
    const parser = new PDFParse({ data: buffer });
    try {
        const result = await parser.getText();
        return result?.text || "";
    } finally {
        await parser.destroy().catch(() => {});
    }
}

// YouTube cookies are optional. A missing or empty cookies.txt used to make
// every yt-dlp call fail with "cookies file not found", so only pass
// --cookies when the file actually exists and has content.
function hasCookiesFile() {
    try {
        const p = config.COOKIES_PATH || path.join(__dirname, "cookies.txt");
        return fs.existsSync(p) && fs.statSync(p).size > 0;
    } catch {
        return false;
    }
}

function getYtDlpPath() {
    return binaries.getYtDlpPath();
}

// Guesses which Google Translate TTS voice to use from the text itself, so
// a Roman/Urdu-script reply is actually SPOKEN in Urdu, not read out with
// an English voice (which was the previous hardcoded behavior — the #1
// reason voice replies sounded wrong for anything non-English).
// Google's translate_tts endpoint has no dedicated Punjabi voice, so
// Gurmukhi-script Punjabi falls back to Hindi (closest phonetic match) and
// Shahmukhi/Roman Punjabi falls back to Urdu — both far closer than English.
function detectTtsLanguage(text) {
    if (/[\u0600-\u06FF]/.test(text)) return "ur"; // Urdu / Shahmukhi Punjabi script
    if (/[\u0A00-\u0A7F]/.test(text)) return "pa"; // Gurmukhi script -> Punjabi voice
    if (/[\u0900-\u097F]/.test(text)) return "hi"; // Devanagari (Hindi)
    // Roman Punjabi markers (Pakistani Punjabi words) -> Punjabi voice.
    const romanPunjabiMarkers =
        /\b(sat\s*sri\s*akal|ki\s*haal|tuhada|tuhanu|tusi|assi|ohna|kithe|verre|kiven|kiddan|daso|changa|vadiya|bhaji|paaji|puttar|sanuo)\b/i;
    if (romanPunjabiMarkers.test(text)) return "pa";
    const romanUrduMarkers =
        /\b(hai|hy|hoon|hun|ho|kya|chahiye|chaiye|kar|karo|kardo|bhejo|dedo|mujhe|muje|nahi|nai|acha|accha|theek|thik|zaroor|wala|wali|mein|main|ka|ki|ke|se|aap|tum|kaisay|kaisa|kese|kesa)\b/i;
    if (romanUrduMarkers.test(text)) return "ur";
    return "en";
}

// Shared TTS engine — turns text into an .ogg/opus voice-note buffer.
// Used by the .tts command AND by the automatic "reply to voice notes
// with voice" feature in index.js, so both stay in sync.
async function synthesizeSpeech(text, langOverride) {
    const { spawn } = require("child_process");
    const os = require("os");
    const jobId = `tts_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const tmpDir = os.tmpdir();
    const chunkPaths = [];
    const lang = langOverride || detectTtsLanguage(text);

    const chunks = text.match(/.{1,180}(?:\s|$)/g)?.map((s) => s.trim()).filter(Boolean) || [text];
    for (let i = 0; i < chunks.length; i++) {
        const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=${lang}&client=tw-ob&q=${encodeURIComponent(chunks[i])}`;
        const response = await fetch(url, {
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
                Referer: "https://translate.google.com/",
            },
        });
        if (!response.ok || !response.headers.get("content-type")?.includes("audio")) {
            throw new Error(`TTS service did not return valid audio (status ${response.status}).`);
        }
        const buf = Buffer.from(await response.arrayBuffer());
        const chunkPath = path.join(tmpDir, `${jobId}_${i}.mp3`);
        fs.writeFileSync(chunkPath, buf);
        chunkPaths.push(chunkPath);
    }
    const mergedPath = path.join(tmpDir, `${jobId}_merged.mp3`);
    const listPath = path.join(tmpDir, `${jobId}_list.txt`);
    fs.writeFileSync(listPath, chunkPaths.map((p) => `file '${p}'`).join("\n"));

    // ffmpeg merges the chunks and encodes opus for a real PTT bubble. If the
    // ffmpeg binary is missing on the host, fall back to concatenated mp3
    // (audio/mpeg) so voice replies still go out instead of failing.
    try {
        await new Promise((resolve, reject) => {
            const proc = spawn(binaries.getFfmpegPath(), ["-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", mergedPath]);
            let stderr = "";
            proc.stderr.on("data", (d) => (stderr += d.toString()));
            proc.on("error", (err) => reject(new Error(`ffmpeg failed: ${err.message}`)));
            proc.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr.slice(-300)))));
        });

        const outPath = path.join(tmpDir, `${jobId}.ogg`);
        await new Promise((resolve, reject) => {
            const proc = spawn(binaries.getFfmpegPath(), ["-y", "-i", mergedPath, "-c:a", "libopus", "-ar", "48000", "-ac", "1", outPath]);
            let stderr = "";
            proc.stderr.on("data", (d) => (stderr += d.toString()));
            proc.on("error", (err) => reject(new Error(`ffmpeg failed: ${err.message}`)));
            proc.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr.slice(-300)))));
        });

        const oggBuffer = fs.readFileSync(outPath);
        [...chunkPaths, mergedPath, listPath, outPath].forEach((p) => fs.unlink(p, () => {}));
        oggBuffer.mimetype = "audio/ogg; codecs=opus";
        oggBuffer.ptt = true;
        return oggBuffer;
    } catch (ffmpegErr) {
        console.log("TTS ffmpeg step failed, sending mp3 instead:", ffmpegErr.message);
        const mp3 = chunkPaths.length === 1
            ? fs.readFileSync(chunkPaths[0])
            : Buffer.concat(chunkPaths.map((p) => fs.readFileSync(p)));
        [...chunkPaths, mergedPath, listPath].forEach((p) => fs.unlink(p, () => {}));
        mp3.mimetype = "audio/mpeg";
        mp3.ptt = false;
        return mp3;
    }
}

// Shared with index.js: hand out the owner's personal number when someone
// urgently needs to talk to them directly, or asks for it by name.
const OWNER_PERSONAL_NUMBER = "03423899407";
const OWNER_PERSONAL_NAME = "Tasmee ul Hasnain";
const URGENT_CONTACT_REGEX =
    /\b(urgent|emergency)\b|\btalk\s*to\s*(the\s*)?(owner|tasmee)\b|\bcontact\s*(the\s*)?(owner|tasmee)\b|\breal\s*person\b|tasmee\s*se\s*baat|zaroor[ia]\s*(baat|kaam)|lazmi\s*baat|owner\s*se\s*baat|tasmee\s*se\s*contact|(owner|tasmee)('?s)?\s*(ka|ki)?\s*(number|naam|name)|please.*\bnumber\b|\bnumber\b.*please/i;

// Current date/time in Pakistan, used so the AI always knows "today" and
// "abhi ka waqt" correctly instead of relying on stale training data.
function getPakistanDateTimeString() {
    try {
        return new Date().toLocaleString("en-US", {
            timeZone: "Asia/Karachi",
            weekday: "long",
            year: "numeric",
            month: "long",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            hour12: true,
        }) + " (PKT)";
    } catch {
        return new Date().toISOString();
    }
}

// webSearch now lives in lib/websearch.js (SearXNG JSON -> Google News RSS -> Bing HTML -> Wikipedia).

// Questions that likely need live/current info — triggers an automatic
// web-search context injection for the AI, in addition to the always-on
// current-date info. Kept intentionally NARROW: this only exists as a
// fallback for paths where the AI has no tool-calling ability of its own
// (see enableProactiveSearch below) — it must not fire on ordinary chat
// just because it contains common words like "abhi", "kal", "update",
// "kaun hai" etc., which show up constantly in normal conversation.
const REALTIME_INFO_REGEX =
    /\b(breaking\s*news|latest\s*news|top\s*headlines|news|headlines?|khabr(?:en|ein)?|khabar|trending|who\s*won|kaun\s*jeeta|kon\s*jeeta|match\s*(result|score|ka\s*result)|(today'?s?|aaj\s*ka|aaj\s*ki|abhi\s*ka|current|latest|live)\s*(price|rate|weather|mausam|score|news|update)|weather|mausam|temperature|barsaat|gold\s*(rate|price|ka\s*bhav)|silver\s*(rate|price)|petrol\s*(price|rate)|diesel\s*(price|rate)|dollar\s*(rate|price)|exchange\s*rate|stock\s*price|crypto|bitcoin\s*(price|rate)|(price|rate)\s*(today|aaj)|kitne\s*(ka|ki|ke)\s*(hai|hain|chal\s*raha)|google\s*(karo|se|par)|search\s*(karo|kar)|dhundo|dhoondo)\b/i;

// Builds the final system prompt: base persona + today's date, and (when the
// question looks time-sensitive) a block of live web search results for the
// model to answer from in its own words.
//
// enableProactiveSearch (default true): pass false when the caller will use
// real tool-calling (a `web_search` function the model can invoke itself,
// see AI_TOOLS below) — in that case the AI can decide on its own, per
// message, whether a question actually needs live info, which is far more
// accurate than this blunt keyword regex and avoids searching the web for
// ordinary chat messages that happen to contain a matching word.
async function buildSystemPrompt(basePersona, question, enableProactiveSearch = true) {
    let systemPrompt = `Aaj ki tareekh aur waqt: ${getPakistanDateTimeString()}.\n\n${basePersona || "You are a helpful assistant."}`;

    if (enableProactiveSearch && REALTIME_INFO_REGEX.test(question || "")) {
        const results = await webSearch(question, 3);
        if (results.length > 0) {
            const context = results
                .map((r, i) => `[${i + 1}] ${r.title} — ${r.snippet} (${r.url})`)
                .join("\n");
            systemPrompt += `\n\nNeeche is sawaal ke liye live web search results diye gaye hain — inko apne alfaz mein use karke sahi aur up-to-date jawab dein, kisi source ko lafz-ba-lafz copy na karein:\n${context}`;
        }
    }
    return systemPrompt;
}

// WMO weather codes -> short Roman Urdu description, used by the .weather command.
const WEATHER_CODES = {
    0: "Saaf aasman ☀️", 1: "Kaafi saaf 🌤️", 2: "Halki badal 🌥️", 3: "Badal chaya hua ☁️",
    45: "Dhund 🌫️", 48: "Barfeeli dhund 🌫️",
    51: "Halki boonda baandi 🌦️", 53: "Boonda baandi 🌦️", 55: "Tez boonda baandi 🌧️",
    61: "Halki baarish 🌧️", 63: "Baarish 🌧️", 65: "Tez baarish ⛈️",
    71: "Halki barfbaari ❄️", 73: "Barfbaari ❄️", 75: "Tez barfbaari ❄️",
    80: "Halki bauchaar 🌦️", 81: "Bauchaar 🌧️", 82: "Tez bauchaar ⛈️",
    95: "Aandhi/toofan ⛈️", 96: "Aandhi (olay ke saath) ⛈️", 99: "Shadeed aandhi ⛈️",
};
function describeWeatherCode(code) {
    return WEATHER_CODES[code] || "Mausam ka data mojood";
}

// Shared AI image generator (Pollinations — free, no API key). Returns a
// Buffer. Tries two variants with a hard timeout so a stuck upstream never
// leaves the chat hanging forever.
async function generateAiImageBuffer(prompt) {
    const seed = Math.floor(Math.random() * 1000000);
    const variants = [
        `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true&model=flux&seed=${seed}`,
        `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true&seed=${seed + 1}`,
    ];
    let lastErr = null;
    for (const url of variants) {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 90000);
        try {
            const res = await fetch(url, { signal: ctl.signal });
            if (!res.ok) throw new Error(`image service status ${res.status}`);
            const buf = Buffer.from(await res.arrayBuffer());
            if (buf.length < 1000) throw new Error("image service returned an empty file");
            return buf;
        } catch (err) {
            lastErr = err;
        } finally {
            clearTimeout(timer);
        }
    }
    throw lastErr || new Error("image generation failed");
}

// Used by .image and the natural "image bana do" flow: one status line, then
// the image (or one error line).
async function generateAndSendImage(sock, from, msg, prompt) {
    await sock.sendMessage(from, { text: `🎨 "${prompt}" ki image bana raha hoon, thoda wait...` }, { quoted: msg });
    try {
        const buffer = await generateAiImageBuffer(prompt);
        await sock.sendMessage(from, { image: buffer, caption: `🎨 *${prompt}*` }, { quoted: msg });
    } catch (err) {
        await sock.sendMessage(from, { text: `❌ Image nahi ban saki: ${err.message}` }, { quoted: msg });
    }
}

// Bing image search scrape (no API key). Returns an array of direct image URLs.
async function bingImageSearch(query, max = 4) {
    try {
        const res = await fetch(`https://www.bing.com/images/search?q=${encodeURIComponent(query)}&form=HDRSC2`, {
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
            },
        });
        const html = await res.text();
        const raw = [
            ...[...html.matchAll(/murl&quot;:&quot;(https?:\/\/[^&]+?)&quot;/g)].map((m) => m[1]),
            ...[...html.matchAll(/"murl":"(https?:\/\/[^"]+?)"/g)].map((m) => m[1]),
        ].map((u) => u.replace(/\\u0026/g, "&").replace(/\\\//g, "/"));
        return [...new Set(raw)].slice(0, max);
    } catch (err) {
        console.log("Bing image search error:", err.message);
        return [];
    }
}

// Pinterest search scrape (no API key). Returns an array of direct image URLs.
async function pinterestImageSearch(query, max = 4) {
    try {
        const res = await fetch(`https://www.pinterest.com/search/pins/?q=${encodeURIComponent(query)}`, {
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
            },
        });
        const html = await res.text();
        const found = (html.match(/https:\/\/i\.pinimg\.com\/[^"'\\ ]+?\.(?:jpg|jpeg|png)/g) || [])
            .map((u) => u.replace(/\/\d+x\d*\//, "/736x/"))
            .filter((u) => !u.includes("75x75_RS") && !u.includes("avatar"));
        return [...new Set(found)].slice(0, max);
    } catch (err) {
        console.log("Pinterest search error:", err.message);
        return [];
    }
}

// Tries hard to find a REAL photo from the web before ever resorting to AI
// generation: Bing first, then Pinterest, then again with a shorter/simpler
// version of the query if the first pass found nothing.
async function searchRealImages(query, max = 4) {
    let urls = await bingImageSearch(query, max);
    if (urls.length === 0) urls = await pinterestImageSearch(query, max);

    if (urls.length === 0) {
        const simplified = query.split(/\s+/).slice(0, 3).join(" ");
        if (simplified && simplified.toLowerCase() !== query.toLowerCase()) {
            urls = await bingImageSearch(simplified, max);
            if (urls.length === 0) urls = await pinterestImageSearch(simplified, max);
        }
    }
    return urls;
}

// Main entry point for "I want an image": maximum effort to find and send a
// REAL photo from the web first. Only if nothing real can be found does it
// fall back to AI generation. ONE status message for the whole job — the old
// "searching..." + "no real photo..." + "generating..." chain was spam.
async function fetchOrGenerateImage(sock, from, msg, prompt) {
    await sock.sendMessage(from, { text: `🎨 "${prompt}" ki image bana raha hoon, thoda wait...` }, { quoted: msg });

    const urls = await searchRealImages(prompt, 3);
    let sentAny = false;
    for (const url of urls) {
        try {
            const res = await fetch(url);
            if (!res.ok) continue;
            const buffer = Buffer.from(await res.arrayBuffer());
            if (buffer.length < 3000) continue; // skip tiny/broken placeholder responses
            await sock.sendMessage(from, { image: buffer, caption: `📷 *${prompt}*` }, { quoted: msg });
            sentAny = true;
        } catch {
            // skip broken image, try the next one
        }
    }
    if (sentAny) return;

    // Nothing real found — AI generate under the same status line.
    try {
        const buffer = await generateAiImageBuffer(prompt);
        await sock.sendMessage(from, { image: buffer, caption: `🎨 *${prompt}*` }, { quoted: msg });
    } catch (err) {
        await sock.sendMessage(from, { text: `❌ Image nahi ban saki: ${err.message}` }, { quoted: msg });
    }
}

function loadJSON(filePath, fallback) {
    try {
        const fullPath = path.join(__dirname, filePath);
        if (!fs.existsSync(fullPath)) return fallback;
        return JSON.parse(fs.readFileSync(fullPath, "utf-8"));
    } catch {
        return fallback;
    }
}
function saveJSON(filePath, data) {
    const fullPath = path.join(__dirname, filePath);
    const dir = path.dirname(fullPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(fullPath, JSON.stringify(data, null, 2));
}

function isOwner(msg, config) {
    if (msg.key.fromMe) return true;
    const sender = msg.key.participant || msg.key.remoteJid || "";
    const senderDigits = sender.replace(/[^0-9]/g, "");
    const ownerNumbers = [config.OWNER_NUMBER, config.DEV]
        .filter(Boolean)
        .map((n) => String(n).replace(/[^0-9]/g, ""));
    return ownerNumbers.some((num) => num && (senderDigits === num || senderDigits.endsWith(num)));
}

// "Sign in to confirm you're not a bot" / cookie related YouTube errors —
// these mean YouTube's anti-bot check rejected this attempt, not that the
// video itself is unavailable. Worth retrying with a different player
// client before giving up.
const YT_BOT_CHECK_REGEX = /sign in to confirm|not a bot|cookies/i;

// ----------------------------------------------------
// THE ULTIMATE YT-DLP FIX: Completely Bypass Web Client
// ----------------------------------------------------
function buildYtdlpArgs({ format, outTemplate, wantsVideo, target, useCookies, playerClient, skipWebClients = true }) {
    const args = [
        "-f", format,
        "-o", outTemplate,
        "--no-playlist",
        "--geo-bypass",
        "--no-check-certificates",
    ];

    // yt-dlp needs to find our bundled ffmpeg for mp3 extraction and for
    // merging video+audio streams — it is not on PATH on Hostinger.
    try {
        const ff = binaries.getFfmpegPath();
        if (ff && ff !== "ffmpeg") args.push("--ffmpeg-location", path.dirname(ff));
    } catch {}

    if (useCookies) {
        if (hasCookiesFile()) args.push("--cookies", config.COOKIES_PATH || path.join(__dirname, "cookies.txt"));
    }

    // Yahan hum STRICTLY web aur mweb ko skip kar rahe hain (jab skipWebClients
    // true ho). Official Music Videos par "n-challenge" sirf web client par
    // aata hai. Android/TV/iOS client direct link return karte hain — lekin
    // kabhi kabhi wo bhi 403/blocked ho jate hain, is liye downloadYt() mein
    // aakhri fallback attempt jaan-boojh kar skipWebClients:false + cookies
    // ke sath web/mweb bhi try karta hai.
    // android_vr is the one client verified (Hostinger runtime log 10:50Z)
    // to pass YouTube's datacenter bot check without cookies.
    args.push("--extractor-args", `youtube:player_client=${playerClient || "android_vr"}`);
    if (skipWebClients) {
        args.push("--extractor-args", `youtube:player_skip=web,mweb`);
    }

    if (!wantsVideo) {
        args.push("--extract-audio", "--audio-format", "mp3", "--audio-quality", "0");
    }

    args.push(target);
    return args;
}

async function runYtDlpOnce(args) {
    const { spawn } = require("child_process");
    const yt = await binaries.ensureYtDlp();
    if (!yt) throw new Error("yt-dlp available nahi — server par download block ho raha hai.");
    // Optional egress proxy (YT_PROXY=http://user:pass@host:port). YouTube blocks
    // datacenter IPs with a bot check; a residential proxy or account cookies
    // (YT_COOKIES) are the two ways past it.
    const proxy = (process.env.YT_PROXY || "").trim();
    const fullArgs = proxy ? ["--proxy", proxy, ...args] : args;
    return new Promise((resolve, reject) => {
        const proc = spawn(yt.command, [...yt.args, ...fullArgs], { env: binaries.childEnv() });
        let stderr = "";
        proc.stderr.on("data", (d) => (stderr += d.toString()));
        proc.on("error", (err) => reject(new Error(`yt-dlp error: ${err.message}`)));
        proc.on("close", (code) => {
            if (code === 0) resolve();
            else reject(new Error(stderr.slice(-500) || `exited with code ${code}`));
        });
    });
}

// Downloads a direct googlevideo/mirror URL into memory with a hard cap so a
// huge stream can never blow up the Node heap or the WhatsApp 16MB limit.
async function fetchStreamToBuffer(url, ua, maxBytes = MAX_WHATSAPP_MEDIA_BYTES) {
    const res = await fetch(url, {
        headers: { "User-Agent": ua || "Mozilla/5.0", Range: "bytes=0-" },
        redirect: "follow",
    });
    if (!res.ok || !res.body) throw new Error(`stream HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared && declared > maxBytes) {
        try { await res.body.cancel(); } catch {}
        throw new Error(`file bohat badi hai (${(declared / (1024 * 1024)).toFixed(1)}MB) — WhatsApp limit 16MB`);
    }
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            try { await reader.cancel(); } catch {}
            throw new Error(`file bohat badi hai (>${(maxBytes / (1024 * 1024)).toFixed(1)}MB) — WhatsApp limit 16MB`);
        }
        chunks.push(Buffer.from(value));
    }
    if (!total) throw new Error("stream khali aaya");
    return Buffer.concat(chunks);
}

// Muxes separate video-only + audio streams into one mp4 using ffmpeg.
// Temp files are required because ffmpeg cannot read two pipes at once here.
async function muxVideoAudio(videoBuf, audioBuf) {
    const { spawn } = require("child_process");
    const os = require("os");
    const id = `mux_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const dir = os.tmpdir();
    const vPath = path.join(dir, `${id}.v.mp4`);
    const aPath = path.join(dir, `${id}.a.m4a`);
    const oPath = path.join(dir, `${id}.out.mp4`);
    fs.writeFileSync(vPath, videoBuf);
    fs.writeFileSync(aPath, audioBuf);
    try {
        const ffmpeg = binaries.getFfmpegPath();
        await new Promise((resolve, reject) => {
            const proc = spawn(ffmpeg, [
                "-hide_banner", "-loglevel", "error", "-y",
                "-i", vPath, "-i", aPath,
                "-c", "copy", "-movflags", "faststart", "-shortest",
                oPath,
            ], { env: binaries.childEnv() });
            let err = "";
            proc.stderr.on("data", (d) => (err += d.toString()));
            proc.on("error", (e) => reject(new Error(`ffmpeg start nahi hua: ${e.message}`)));
            proc.on("close", (code) => (code === 0 ? resolve() : reject(new Error(err.slice(-300) || `ffmpeg exit ${code}`))));
        });
        return fs.readFileSync(oPath);
    } finally {
        for (const p of [vPath, aPath, oPath]) { try { fs.unlinkSync(p); } catch {} }
    }
}

// Binary-free YouTube download: resolve direct stream URLs over HTTPS and
// pull them with fetch. Used when yt-dlp cannot run on the host.
async function downloadYtViaHttp(sock, { from, msg, videoId, wantsVideo, label }) {
    const streams = await youtube.resolveStreams(videoId);
    const title = String(streams.title || label || "media").replace(/[\\/:*?"<>|]/g, "").slice(0, 80).trim() || "media";
    const ua = streams.ua;
    console.log(`⬇️ YT http download (${streams.source}) videoId=${videoId} wantsVideo=${!!wantsVideo}`);

    if (!wantsVideo) {
        if (!streams.audio) throw new Error("audio stream nahi mila");
        const buf = await fetchStreamToBuffer(streams.audio.url, ua);
        await sock.sendMessage(from, {
            audio: buf,
            mimetype: streams.audio.mimeType || "audio/mp4",
            fileName: `${title}.m4a`,
        }, { quoted: msg });
        return;
    }

    if (streams.video) {
        const buf = await fetchStreamToBuffer(streams.video.url, ua);
        await sock.sendMessage(from, { video: buf, caption: `🎬 ${title}`, mimetype: "video/mp4" }, { quoted: msg });
        return;
    }

    if (streams.videoOnly && streams.audio) {
        const [vBuf, aBuf] = await Promise.all([
            fetchStreamToBuffer(streams.videoOnly.url, ua),
            fetchStreamToBuffer(streams.audio.url, ua),
        ]);
        const out = await muxVideoAudio(vBuf, aBuf);
        if (out.length > MAX_WHATSAPP_MEDIA_BYTES) {
            throw new Error(`video ${(out.length / (1024 * 1024)).toFixed(1)}MB hai — WhatsApp limit 16MB. Audio try karein.`);
        }
        await sock.sendMessage(from, { video: out, caption: `🎬 ${title}`, mimetype: "video/mp4" }, { quoted: msg });
        return;
    }

    throw new Error("is video ka playable stream nahi mila");
}

function sendYtDlpResult(sock, { from, msg, tmpDir, jobId, wantsVideo }) {
    const matchFile = fs.readdirSync(tmpDir).find((f) => f.startsWith(jobId));
    if (!matchFile) throw new Error("Download finished but output file was not found.");
    const filePath = path.join(tmpDir, matchFile);
    const buffer = fs.readFileSync(filePath);
    const title = matchFile.replace(/^yt_\d+_\d+\./, "").replace(/\.[^/.]+$/, "") || "media";
    fs.unlink(filePath, () => {});
    if (wantsVideo) {
        return sock.sendMessage(from, { video: buffer, caption: `🎬 ${title}`, mimetype: "video/mp4" }, { quoted: msg });
    }
    return sock.sendMessage(from, { audio: buffer, mimetype: "audio/mpeg", fileName: `${title}.mp3` }, { quoted: msg });
}

async function downloadYt(sock, { from, msg, target, label, wantsVideo, config }) {
    const os = require("os");

    const jobId = `yt_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const tmpDir = os.tmpdir();
    const outTemplate = path.join(tmpDir, `${jobId}.%(ext)s`);
    const format = wantsVideo ? "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best" : "bestaudio/best";
    const videoId = youtube.extractVideoId(target);

    await sock.sendMessage(from, { text: `⏳ Downloading *${label}* as ${wantsVideo ? "video" : "audio"}, please wait...` });

    // Pehle 3 fast non-web clients try karte hain (bina cookies), phir agar
    // sab fail ho jayein to cookies + web/mweb/android combo.
    // On datacenter IPs YouTube answers every anonymous client with the bot
    // check, so when a cookies.txt (YT_COOKIES env) is present it goes FIRST.
    const attempts = [];
    if (hasCookiesFile()) {
        // Hostinger runtime log (2026-12-31T19:04Z): with cookies, "tv" is the
        // only client that both simulates AND hands out downloadable formats.
        // web/ios answer "Requested format is not available" (missing PO token).
        attempts.push({ useCookies: true, playerClient: "tv" });
        attempts.push({ useCookies: true, playerClient: "web", skipWebClients: false });
    }
    attempts.push(
        { useCookies: false, playerClient: "tv" },
        { useCookies: false, playerClient: "android_vr" },
        { useCookies: false, playerClient: "android" },
        { useCookies: false, playerClient: "ios" },
        { useCookies: true, playerClient: "web,mweb,android", skipWebClients: false }
    );

    let lastErr = null;
    let sentViaYtDlp = false;
    const yt = await binaries.ensureYtDlp();
    if (yt) {
        for (const attempt of attempts) {
            const args = buildYtdlpArgs({ format, outTemplate, wantsVideo, target, ...attempt });
            try {
                await runYtDlpOnce(args);
                lastErr = null;
                break;
            } catch (err) {
                lastErr = err;
                console.log(`❌ YT attempt failed (${attempt.playerClient}):`, err.message);
            }
        }
        if (!lastErr) {
            try {
                await sendYtDlpResult(sock, { from, msg, tmpDir, jobId, wantsVideo });
                sentViaYtDlp = true;
            } catch (err) {
                lastErr = err;
                console.log("❌ YT post-download error:", err.message);
            }
        }
    } else {
        lastErr = new Error("yt-dlp available nahi");
    }

    if (sentViaYtDlp) return { ok: true };

    // Fallback: pure-HTTP resolver (InnerTube / Piped / Invidious mirrors).
    if (videoId) {
        try {
            await downloadYtViaHttp(sock, { from, msg, videoId, wantsVideo, label });
            return { ok: true };
        } catch (err) {
            console.log("❌ YT http fallback failed:", err.message);
            lastErr = err;
        }
    }

    const errMsg = (lastErr && lastErr.message) || "unknown error";
    console.log("❌ YT final error:", errMsg);
    if (isOwner(msg, config)) {
        await sock.sendMessage(from, { text: `❌ Download failed:\n\n${errMsg}` });
    } else {
        await sock.sendMessage(from, { text: "❌ Sorry, couldn't download that right now. Please try again later." });
    }
    return { ok: false, error: errMsg };
}

// Runs a real YouTube search (via yt-dlp, no AI involved) and returns the
// top 5 results as-is from YouTube — so the user can pick the exact song
// they meant instead of the bot guessing the first (often wrong) result.
function formatDuration(sec) {
    if (sec === undefined || sec === null) return "";
    sec = Math.round(sec);
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
}

async function searchYoutubeTop5(query) {
    // 1) Pure-HTTP search (scrapes the normal results page) — no binary needed.
    try {
        const results = await youtube.searchYouTube(query, 5);
        if (results && results.length) {
            console.log(`✅ YouTube search (http): ${results.length} results for "${query}"`);
            return results.map((r) => ({
                id: r.id,
                title: r.title || "Untitled",
                duration: r.duration || formatDuration(r.durationSec),
                uploader: r.uploader || "",
            }));
        }
    } catch (err) {
        console.log("⚠️ YouTube http search failed:", err.message);
    }

    // 2) yt-dlp fallback.
    const { spawn } = require("child_process");
    const yt = await binaries.ensureYtDlp();
    if (!yt) throw new Error("yt-dlp available nahi — server par download block ho raha hai.");
    return new Promise((resolve, reject) => {
        const args = [
            `ytsearch5:${query}`,
            "--flat-playlist",
            "--dump-json",
            "--no-warnings",
            "--skip-download",
        ];
        const proc = spawn(yt.command, [...yt.args, ...args], { env: binaries.childEnv() });
        let out = "";
        let err = "";
        proc.stdout.on("data", (d) => (out += d.toString()));
        proc.stderr.on("data", (d) => (err += d.toString()));
        proc.on("error", (e) => reject(new Error(`yt-dlp not found: ${e.message}`)));
        proc.on("close", (code) => {
            if (code !== 0 && !out.trim()) console.log("yt-dlp search failed:", code, err.slice(-300));
            if (!out.trim()) return reject(new Error(err.slice(-400) || `yt-dlp exited with code ${code}`));
            const results = out
                .trim()
                .split("\n")
                .filter(Boolean)
                .map((line) => {
                    try {
                        const j = JSON.parse(line);
                        return {
                            id: j.id,
                            title: j.title || "Untitled",
                            duration: formatDuration(j.duration),
                            uploader: j.uploader || j.channel || "",
                        };
                    } catch {
                        return null;
                    }
                })
                .filter(Boolean);
            resolve(results);
        });
    });
}

async function startYtFlow(sock, { from, msg, query, wantsVideo, config }) {
    const trimmed = (query || "").trim();
    if (!trimmed) {
        await sock.sendMessage(from, { text: "❌ Konsa gana/video chahiye? Naam ya link bhej dein." }, { quoted: msg });
        return { ok: false, error: "empty query" };
    }

    const directVideoId = youtube.extractVideoId(trimmed);
    const directUrl = directVideoId ? `https://www.youtube.com/watch?v=${directVideoId}` : null;

    // Direct link given — no need to search, go straight to audio/video ask.
    if (directUrl) {
        const label = "this link";
        if (wantsVideo === true || wantsVideo === false) {
            return await downloadYt(sock, { from, msg, target: directUrl, label, wantsVideo, config });
        }
        module.exports.pendingYt.set(from, { target: directUrl, label });
        await sock.sendMessage(from, {
            text: `🎬 Download *${label}* as:\n\n1️⃣ Reply *audio*\n2️⃣ Reply *video*`,
        }, { quoted: msg });
        return { ok: true };
    }

    // Text query — search YouTube and show top 5 real results to pick from.
    await sock.sendMessage(from, { text: `🔎 Searching *${trimmed}*...` }, { quoted: msg });
    let results;
    try {
        results = await searchYoutubeTop5(trimmed);
    } catch (err) {
        console.log("❌ YT search error:", err.message);
        await sock.sendMessage(from, { text: "❌ Search nahi ho saka, thori dair baad try karein." }, { quoted: msg });
        return { ok: false, error: err.message };
    }
    if (!results.length) {
        await sock.sendMessage(from, { text: `❌ "${trimmed}" ke liye koi result nahi mila.` }, { quoted: msg });
        return { ok: false, error: "no results" };
    }

    let list = `🎵 *"${trimmed}"* ke top results:\n\n`;
    results.forEach((r, i) => {
        list += `${i + 1}️⃣ ${r.title}${r.duration ? ` (${r.duration})` : ""}${r.uploader ? `\n   👤 ${r.uploader}` : ""}\n\n`;
    });
    list += `Reply karein *1-${results.length}* konsa chahiye.`;

    module.exports.pendingYtChoice.set(from, { results, wantsVideo });
    await sock.sendMessage(from, { text: list }, { quoted: msg });
    return { ok: true };
}

// ============================================
// AI tool-use: lets the .ai command / normal chat AI actually TRIGGER the
// bot's own content commands (download, image, weather, news, pinterest,
// tts, stylish text, web search) on the user's behalf, instead of just
// talking about them. Uses AgentRouter (DeepSeek V4.1 Flash) function-calling
// through the OpenAI-compatible translation layer in lib/agentrouter.js.
//
// Admin/config commands (ban, sudo, mode, prefix, botname, etc.) are
// deliberately NOT exposed here and stay owner-only — letting the AI (or
// any random user) trigger those would let strangers rename the bot,
// change its settings, or ban other people.
// ============================================
const AI_TOOLS = [
    {
        type: "function",
        function: {
            name: "download_media",
            description: "Download a song or video from YouTube/TikTok and send it to the user. Only call this when the user has given a REAL, specific song/video name, artist, or link. If they haven't (e.g. they just said \"I need a song\" with no name), do NOT call this tool — ask them what song/video they want instead, in plain text.",
            parameters: {
                type: "object",
                properties: {
                    query: {
                        type: "string",
                        description: "The actual song/video name, artist, or URL the user gave — e.g. 'Shape of You Ed Sheeran'. NEVER put a placeholder like 'song name' or 'link' here — if you don't have a real value, don't call this tool at all.",
                    },
                    format: { type: "string", enum: ["audio", "video"], description: "Whether the user wants audio or video" },
                },
                required: ["query"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "find_or_generate_image",
            description: "Send the user an image: looks for a real photo online first and AI-generates one (Pollinations) if none is found. Call this whenever the user asks for an image, photo, pic, tasveer, wallpaper, drawing, logo or picture of something (e.g. \"cat ki image bana do\", \"draw a sunset\", \"mujhe biryani ki photo bhejo\"). The tool sends the image itself to WhatsApp.",
            parameters: {
                type: "object",
                properties: { prompt: { type: "string", description: "What the image should show" } },
                required: ["prompt"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "text_to_voice",
            description: "Convert text into a spoken WhatsApp voice note and send it.",
            parameters: {
                type: "object",
                properties: { text: { type: "string", description: "The text to speak" } },
                required: ["text"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "stylish_text_image",
            description: "Turn a short name/word (under 24 characters) into a stylish graphic image and send it.",
            parameters: {
                type: "object",
                properties: { text: { type: "string", description: "The short name/word to stylize" } },
                required: ["text"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "get_weather",
            description: "Get the current live weather for a city and send it to the user.",
            parameters: {
                type: "object",
                properties: { city: { type: "string", description: "City name; omit for the user's default city" } },
            },
        },
    },
    {
        type: "function",
        function: {
            name: "get_news",
            description: "Get the latest news headlines, optionally about a specific topic, and send them.",
            parameters: {
                type: "object",
                properties: { topic: { type: "string", description: "News topic, e.g. 'cricket' or 'Pakistan economy'; omit for top headlines" } },
            },
        },
    },
    {
        type: "function",
        function: {
            name: "pinterest_images",
            description: "Search Pinterest for pictures matching a query and send them.",
            parameters: {
                type: "object",
                properties: { query: { type: "string" } },
                required: ["query"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "web_search",
            description: "Search the live internet (Google/Bing/Google News/Wikipedia via SearXNG) and return fresh results as text for you to answer from. ALWAYS call this before answering anything that depends on the outside world or recent events: news, prices (gold, dollar, petrol, crypto, stocks), cricket/football scores, weather, elections, politics, new launches/releases, people, places, products, \"aaj\", \"latest\", \"abhi\", \"kya hua\", or any fact you are not 100% sure about. After calling it, write the final answer yourself in the user's language — never dump raw results.",
            parameters: {
                type: "object",
                properties: { query: { type: "string" } },
                required: ["query"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "get_prayer_times",
            description: "Get today's namaz/prayer timings (Fajr, Zuhr, Asr, Maghrib, Isha) for a city and send them.",
            parameters: {
                type: "object",
                properties: { city: { type: "string", description: "City name; omit for the user's default city" } },
            },
        },
    },
    {
        type: "function",
        function: {
            name: "get_qibla_direction",
            description: "Get the Qibla direction (in degrees) for a city and send it.",
            parameters: {
                type: "object",
                properties: { city: { type: "string", description: "City name; omit for the user's default city" } },
            },
        },
    },
    {
        type: "function",
        function: {
            name: "get_hijri_date",
            description: "Get today's Islamic (Hijri) calendar date and send it.",
            parameters: { type: "object", properties: {} },
        },
    },
    {
        type: "function",
        function: {
            name: "get_quran_ayat",
            description: "Get info about a Quran Surah, or a specific ayat with Urdu translation, and send it.",
            parameters: {
                type: "object",
                properties: {
                    surah: { type: "string", description: "Surah number (1-114)" },
                    ayat: { type: "string", description: "Specific ayat number within the surah (optional)" },
                },
                required: ["surah"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "get_hadith",
            description: "Get a random authentic Hadith and send it.",
            parameters: {
                type: "object",
                properties: { book: { type: "string", description: "bukhari, muslim, or tirmidhi; omit for bukhari" } },
            },
        },
    },
    {
        type: "function",
        function: {
            name: "get_dua",
            description: "Send an everyday Islamic dua (Arabic + transliteration + meaning), or the full list if no number given.",
            parameters: {
                type: "object",
                properties: { number: { type: "string", description: "Dua number from the list; omit to show the list" } },
            },
        },
    },
    {
        type: "function",
        function: {
            name: "tasbeeh_counter",
            description: "Increment, set, or reset the user's personal tasbeeh/zikr counter and send the current count.",
            parameters: {
                type: "object",
                properties: {
                    action: { type: "string", enum: ["increment", "reset"], description: "increment by 1 (or by 'amount'), or reset to 0" },
                    amount: { type: "string", description: "How much to increment by; omit for 1" },
                },
                required: ["action"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "get_asmaulhusna",
            description: "Send one of Allah's 99 Names (Asma-ul-Husna), by number or a random one.",
            parameters: {
                type: "object",
                properties: { number: { type: "string", description: "Number 1-99; omit for a random name" } },
            },
        },
    },
    {
        type: "function",
        function: {
            name: "get_sehri_iftar",
            description: "Get Sehri (end time) and Iftar (Maghrib) timings for a city and send them.",
            parameters: {
                type: "object",
                properties: { city: { type: "string", description: "City name; omit for the user's default city" } },
            },
        },
    },
    {
        type: "function",
        function: {
            name: "set_azaan_reminder",
            description: "Turn on or off automatic azaan/namaz-time reminders for this chat.",
            parameters: {
                type: "object",
                properties: {
                    action: { type: "string", enum: ["on", "off"] },
                    city: { type: "string", description: "City for reminder timings, only needed when turning on" },
                },
                required: ["action"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "search_pdf_book",
            description: "Search for free PDFs/books on a topic and send download links.",
            parameters: {
                type: "object",
                properties: { query: { type: "string", description: "Topic or book name to search for" } },
                required: ["query"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "solve_homework",
            description: "Solve a homework/study question step-by-step and send a clear explanation.",
            parameters: {
                type: "object",
                properties: { question: { type: "string", description: "The question to solve" } },
                required: ["question"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "run_bot_command",
            description:
                "Run any other built-in bot command directly by its exact name, for anything not already covered by a more specific tool above. Covers things like: translate, currency, qr, calc, remind, poll, define, joke, shayari, quote, riddle, truthordare, compatibility, tagall, kick, clearchat, sticker, toimg, statusdl, instagram, facebook, twitter, tiktok, cricket, petrol, gold, pdf, pdfsummary, analyze, ocr, imgurl, ping, alive, owner, repo, settings, and any bot/group settings or owner-only command (welcome, goodbye, antilink, antibadword, mode, ban, sudo, broadcast, etc — these already check permissions internally and will politely refuse if the requester isn't the owner). Use this whenever the user's request clearly matches one of these named commands.",
            parameters: {
                type: "object",
                properties: {
                    command: {
                        type: "string",
                        description: "Exact canonical command name, no dot prefix — e.g. 'translate', 'currency', 'qr', 'joke', 'cricket', 'petrol', 'tagall', 'sticker', 'ban'",
                    },
                    args: {
                        type: "string",
                        description: "Everything the user would normally type after the command, as plain space-separated text (e.g. for translate: 'french Hello there'). Omit or leave empty if the command needs no extra input.",
                    },
                },
                required: ["command"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "make_pdf",
            description: "Create a brand-new PDF document about any topic and send it as a WhatsApp document file.",
            parameters: {
                type: "object",
                properties: { topic: { type: "string", description: "What the PDF should be about" } },
                required: ["topic"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "make_slides",
            description: "Create a PowerPoint presentation (.pptx slides) about any topic and send it as a WhatsApp document file.",
            parameters: {
                type: "object",
                properties: { topic: { type: "string", description: "What the slides should be about" } },
                required: ["topic"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "make_word",
            description: "Create a brand-new Microsoft Word document (.docx) about any topic and send it as a WhatsApp document file.",
            parameters: {
                type: "object",
                properties: { topic: { type: "string", description: "What the Word document should be about" } },
                required: ["topic"],
            },
        },
    },
    {
        type: "function",
        function: {
            name: "convert_document",
            description: "Convert a document the user sent or quoted (PDF, Word .docx, PowerPoint .pptx, TXT) into another format: word, pdf, ppt or txt.",
            parameters: {
                type: "object",
                properties: { format: { type: "string", description: "Target format: word, pdf, ppt or txt" } },
                required: ["format"],
            },
        },
    },
];

// Commands that must NEVER be reachable through free-form AI tool-calling,
// even though their own execute() already checks isOwner() as a second
// layer of defense. Kept separate on purpose: destructive/bulk-messaging
// actions shouldn't be one cleverly-worded chat message away from firing,
// and .restart deliberately kills the Node process.
// help/menu is deliberately blocked too: the AI has its own instructions
// (see AI_PERSONA) for answering "what can you do?" with a short, curated
// summary — it must never additionally fire the real .menu command (which
// sends the full image+text command list) on top of that summary.
const AI_TOOL_BLOCKED_COMMANDS = new Set(["broadcast", "restart", "ban", "unban", "block", "unblock", "kick", "help", "menu"]);

// Guards for the download_media tool. The model sometimes calls this tool
// even when it doesn't actually have a real song/video name yet, and fills
// the required "query" field with a generic placeholder instead (observed:
// it literally echoed the parameter's own description text, "song name or
// link", back as the value) — this catches that so we ask instead of
// searching YouTube for the placeholder text itself.
const DOWNLOAD_PLACEHOLDER_QUERY_REGEX =
    /^(song(\s*name)?(\s*or\s*link)?|video(\s*name)?(\s*or\s*link)?|name(\s*or\s*link)?|link|url|artist(\s*name)?)$/i;

// If the bot just asked "which song?" and the user's reply is actually a
// decline ("no need", "forget it", "cancel"...) rather than an answer, we
// must not treat that phrase as if it were the song name and search for it
// literally — even though e.g. "No Need" also happens to be a real song
// title, a bare decline reply to our own question is what it looks like.
const DOWNLOAD_DECLINE_REGEX =
    /^(no\s*need|nevermind|never\s*mind|forget\s*it|cancel|skip|nahi\s*chahiye|nai\s*chahiye|nahi\s*chaiye|chodo|choro|rehne\s*do|kuch\s*nahi|bas)[.!?\s]*$/i;

// Runs the real command behind an AI tool call and returns a short status
// string that gets fed back to the AI so it can give a natural closing reply.
// Tools that already delivered their result straight to WhatsApp return
// DIRECT(...) so chatWithTools knows not to send a second confirmation text.
const DIRECT = (text) => ({ direct: true, text });

async function runAiTool(sock, { from, msg, config }, toolName, toolArgs) {
    const findCmd = (name) => allCommands.find((c) => c.name === name);
    try {
        switch (toolName) {
            case "download_media": {
                const rawQuery = (toolArgs.query || "").trim();
                if (!rawQuery || DOWNLOAD_PLACEHOLDER_QUERY_REGEX.test(rawQuery)) {
                    await sock.sendMessage(from, { text: "🎵 Konsa gana ya video chahiye? Naam ya link bhej dein." }, { quoted: msg });
                    return DIRECT("Song/video ka naam abhi tak nahi mila — user se poocha, kuch search nahi kiya.");
                }
                if (DOWNLOAD_DECLINE_REGEX.test(rawQuery)) {
                    return "User ne mana kar diya (decline) — download cancel, kuch search nahi kiya.";
                }
                const wantsVideo = toolArgs.format === "video" ? true : toolArgs.format === "audio" ? false : null;
                const r = await startYtFlow(sock, { from, msg, query: rawQuery, wantsVideo, config });
                if (r && r.ok === false) {
                    return `Download/search FAIL ho gayi — error: ${r.error}. User ko sach batao ke download nahi hua, claim mat karo.`;
                }
                return DIRECT("Download shuru kar diya (ya audio/video poocha gaya).");
            }
            case "find_or_generate_image": {
                await fetchOrGenerateImage(sock, from, msg, toolArgs.prompt || "");
                return DIRECT("Image dhoondh kar bhej di.");
            }
            case "text_to_voice": {
                // Show the "recording audio..." indicator while the voice note is generated.
                await sock.sendPresenceUpdate("recording", from).catch(() => {});
                const speech = await synthesizeSpeech(toolArgs.text || "");
                await sock.sendMessage(from, { audio: speech, mimetype: speech.mimetype || "audio/ogg; codecs=opus", ptt: speech.ptt !== false }, { quoted: msg });
                return DIRECT("Voice note bhej diya.");
            }
            case "stylish_text_image": {
                const cmd = findCmd("text");
                if (cmd) await cmd.execute(sock, { from, args: (toolArgs.text || "").split(" "), msg });
                return DIRECT("Stylish image bhej di.");
            }
            case "get_weather": {
                const cmd = findCmd("weather");
                if (cmd) await cmd.execute(sock, { from, args: toolArgs.city ? toolArgs.city.split(" ") : [], msg });
                return DIRECT("Weather bhej di.");
            }
            case "get_news": {
                const cmd = findCmd("news");
                if (cmd) await cmd.execute(sock, { from, args: toolArgs.topic ? toolArgs.topic.split(" ") : [], msg });
                return DIRECT("News headlines bhej din.");
            }
            case "pinterest_images": {
                const cmd = findCmd("pinterest");
                if (cmd) await cmd.execute(sock, { from, args: (toolArgs.query || "").split(" "), msg });
                return DIRECT("Pinterest images bhej din.");
            }
            case "web_search": {
                // No WhatsApp message here on purpose: the results go back to
                // the model, which writes ONE natural answer in its own words
                // (like a real model browsing the web), instead of the search
                // command sending its own separate reply.
                const q = String(toolArgs.query || "").trim();
                if (!q) return "Search query khali thi — kuch search nahi hua. User se sawaal poocho.";
                const results = await webSearch(q, 6);
                if (!results.length) {
                    return "\"" + q + "\" ka koi live web result nahi mila. Apni knowledge se sahi jawab do aur batao ke live result nahi mila.";
                }
                const stamp = new Date().toISOString();
                return "Live web search results for \"" + q + "\" (fetched " + stamp + " UTC):\n" +
                    results.map((r, i) => "[" + (i + 1) + "] " + r.title + "\n" + r.snippet + "\n" + r.url).join("\n");
            }
            case "get_prayer_times": {
                const cmd = findCmd("prayertimes");
                if (cmd) await cmd.execute(sock, { from, args: toolArgs.city ? toolArgs.city.split(" ") : [], msg });
                return DIRECT("Namaz timings bhej din.");
            }
            case "get_qibla_direction": {
                const cmd = findCmd("qibla");
                if (cmd) await cmd.execute(sock, { from, args: toolArgs.city ? toolArgs.city.split(" ") : [], msg });
                return DIRECT("Qibla direction bhej di.");
            }
            case "get_hijri_date": {
                const cmd = findCmd("hijri");
                if (cmd) await cmd.execute(sock, { from, msg });
                return DIRECT("Hijri date bhej di.");
            }
            case "get_quran_ayat": {
                const cmd = findCmd("quran");
                const args = [toolArgs.surah || "1"];
                if (toolArgs.ayat) args.push(toolArgs.ayat);
                if (cmd) await cmd.execute(sock, { from, args, msg });
                return DIRECT("Quran info bhej di.");
            }
            case "get_hadith": {
                const cmd = findCmd("hadith");
                if (cmd) await cmd.execute(sock, { from, args: toolArgs.book ? [toolArgs.book] : [], msg });
                return DIRECT("Hadith bhej di.");
            }
            case "get_dua": {
                const cmd = findCmd("dua");
                if (cmd) await cmd.execute(sock, { from, args: toolArgs.number ? [toolArgs.number] : [], msg });
                return DIRECT("Dua bhej di.");
            }
            case "tasbeeh_counter": {
                const cmd = findCmd("tasbeeh");
                const args = toolArgs.action === "reset" ? ["reset"] : [toolArgs.amount || "1"];
                if (cmd) await cmd.execute(sock, { from, args, msg });
                return DIRECT("Tasbeeh count update kar di.");
            }
            case "get_asmaulhusna": {
                const cmd = findCmd("asmaulhusna");
                if (cmd) await cmd.execute(sock, { from, args: toolArgs.number ? [toolArgs.number] : [], msg });
                return DIRECT("Allah ka naam bhej diya.");
            }
            case "get_sehri_iftar": {
                const cmd = findCmd("sehriiftar");
                if (cmd) await cmd.execute(sock, { from, args: toolArgs.city ? toolArgs.city.split(" ") : [], msg });
                return DIRECT("Sehri/Iftar timings bhej din.");
            }
            case "set_azaan_reminder": {
                const cmd = findCmd("azaan");
                const args = toolArgs.action === "on" ? ["on", ...(toolArgs.city ? toolArgs.city.split(" ") : [])] : ["off"];
                if (cmd) await cmd.execute(sock, { from, args, msg });
                return DIRECT("Azaan reminder update kar diya.");
            }
            case "search_pdf_book": {
                const cmd = findCmd("pdfsearch");
                if (cmd) await cmd.execute(sock, { from, args: (toolArgs.query || "").split(" "), msg });
                return DIRECT("PDF/book results bhej diye.");
            }
            case "solve_homework": {
                const cmd = findCmd("homework");
                if (cmd) await cmd.execute(sock, { from, args: (toolArgs.question || "").split(" "), msg });
                return DIRECT("Homework solve kar ke bhej diya.");
            }
            case "run_bot_command": {
                const cmdName = (toolArgs.command || "").toLowerCase().trim().replace(/^\./, "");
                if (!cmdName) return "Koi command name nahi diya gaya.";
                if (AI_TOOL_BLOCKED_COMMANDS.has(cmdName)) {
                    return `"${cmdName}" command sensitive hai — ye sirf owner khud, direct ".${cmdName}" type kar ke chala sakta hai, AI se trigger nahi hoga.`;
                }
                const cmd = allCommands.find((c) => c.name === cmdName || (c.aliases || []).includes(cmdName));
                if (!cmd) return `"${cmdName}" naam ka koi command nahi mila.`;
                const argsText = toolArgs.args || "";
                const argsArr = argsText ? argsText.split(/\s+/) : [];
                await cmd.execute(sock, {
                    from,
                    isGroup: (from || "").endsWith("@g.us"),
                    args: argsArr,
                    text: `.${cmdName}${argsText ? " " + argsText : ""}`,
                    msg,
                    config,
                    allCommands,
                });
                return DIRECT(`"${cmdName}" command chala diya.`);
            }
            case "make_pdf": {
                const r = await makePdfFromTopic(sock, { from, msg, config, topic: (toolArgs.topic || toolArgs.query || "").trim() });
                return r.ok
                    ? DIRECT(`PDF ban kar bhej diya (${r.fileName}, ${r.bytes} bytes, message id ${r.id || "?"}).`)
                    : `PDF NAHI ban saki — error: ${r.error}. User ko batao ke PDF nahi bana, bana hua claim mat karo.`;
            }
            case "make_slides": {
                const r = await makeSlidesFromTopic(sock, { from, msg, config, topic: (toolArgs.topic || toolArgs.query || "").trim() });
                return r.ok
                    ? DIRECT(`Slides (.pptx) ban kar bhej diye (${r.fileName}, ${r.bytes} bytes, message id ${r.id || "?"}).`)
                    : `Slides NAHI ban sakin — error: ${r.error}. User ko batao ke slides nahi bane, claim mat karo.`;
            }
            case "make_word": {
                const r = await makeWordFromTopic(sock, { from, msg, config, topic: (toolArgs.topic || toolArgs.query || "").trim() });
                return r.ok
                    ? DIRECT(`Word file (.docx) ban kar bhej di (${r.fileName}, ${r.bytes} bytes, message id ${r.id || "?"}).`)
                    : `Word file NAHI ban saki — error: ${r.error}. User ko batao ke Word file nahi bani, claim mat karo.`;
            }
            case "convert_document": {
                const r = await convertDocumentFlow(sock, { from, msg, config, target: (toolArgs.format || toolArgs.target || toolArgs.query || "").trim() });
                return r.ok
                    ? DIRECT(`Document convert ho kar bhej diya (${r.fileName}, ${r.bytes} bytes, message id ${r.id || "?"}).`)
                    : `Convert NAHI ho saka — reason: ${r.error}. User ko sach batao, claim mat karo.`;
            }
            default:
                return "Yeh tool mojood nahi.";
        }
    } catch (err) {
        return `Tool chalane mein error aaya: ${err.message}`;
    }
}

// Sends one AgentRouter (DeepSeek V4.1 Flash) request with tool definitions,
// executes any tools the model chooses to call (each tool sends its own
// WhatsApp message directly), then asks the model for one short natural
// closing reply. Returns that closing reply string, or a plain answer
// string if no tool was called, or null on failure.
const KNOWN_TOOL_NAMES = [
    "download_media", "find_or_generate_image", "text_to_voice", "stylish_text_image",
    "get_weather", "get_news", "pinterest_images", "web_search",
    "get_prayer_times", "get_qibla_direction", "get_hijri_date", "get_quran_ayat",
    "get_hadith", "get_dua", "tasbeeh_counter", "get_asmaulhusna", "get_sehri_iftar",
    "set_azaan_reminder", "search_pdf_book", "solve_homework", "run_bot_command",
    "make_pdf", "make_slides", "make_word", "convert_document",
];

// Some models occasionally print a fake/malformed function-call as plain
// text instead of using the real tool_calls field, e.g.:
//   </function>download_media>{"format": "audio", "query": "Pal pal"}<function>
//   Text_to_voice: "Kya haal hai"
// This tries to recognise that pattern and recover the intended tool call
// instead of showing the garbled text straight to the user.
function parseMalformedToolCall(text) {
    if (!text) return null;
    for (const toolName of KNOWN_TOOL_NAMES) {
        const escaped = toolName.replace(/_/g, "[_ ]?");
        const jsonPattern = new RegExp(`${escaped}\\s*[:>]?\\s*(\\{[^}]*\\})`, "i");
        const jsonMatch = text.match(jsonPattern);
        if (jsonMatch) {
            try {
                return { name: toolName, args: JSON.parse(jsonMatch[1]) };
            } catch {}
        }
        // Simpler form: `text_to_voice: "some text"` (no JSON object at all)
        const plainPattern = new RegExp(`${escaped}\\s*[:>]\\s*"([^"]+)"`, "i");
        const plainMatch = text.match(plainPattern);
        if (plainMatch) {
            const key = toolName === "text_to_voice" ? "text" : toolName === "download_media" ? "query" : "query";
            return { name: toolName, args: { [key]: plainMatch[1] } };
        }
    }
    return null;
}

// Some models (especially the automatic fallback model used when the
// primary one is rate-limited) occasionally don't use real function-calling
// and instead leak their tool-call attempt as literal XML-ish text, e.g.
// `<web_search>query="X" language="en</web_search>` — which must never be
// shown to the user as-is. In every observed case the ENTIRE message was
// just that garbled attempt with no real human-facing text alongside it,
// so rather than risk leaving mangled fragments behind by trying to
// surgically strip just the tags, treat the whole message as unusable and
// return null (the caller treats that as "no answer" — safer to send
// nothing than to send broken tags/attributes).
const LEAKED_TOOL_TAG_REGEX = /<\/?[a-z_]+[\s>]/i;

// DeepSeek-family models sometimes print their native tool-call syntax as
// plain text instead of structured tool_calls. The gateway passed it straight
// through in production:
//   <｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="web_search">...
// That markup must never reach WhatsApp. We parse the calls out, run them as
// real tools, and strip every trace of the markup from anything we send.
const DSML_OPEN = "<[｜|]{1,2}\\s*DSML\\s*[｜|]{1,2}";
const DSML_INVOKE_SOURCE = `${DSML_OPEN}\\s*invoke\\s+name="([^"]+)"[^>]*>([\\s\\S]*?)<\\/[｜|]{1,2}\\s*DSML\\s*[｜|]{1,2}\\s*invoke>`;
const DSML_PARAM_SOURCE = `${DSML_OPEN}\\s*parameter\\s+name="([^"]+)"[^>]*>([\\s\\S]*?)<\\/[｜|]{1,2}\\s*DSML\\s*[｜|]{1,2}\\s*parameter>`;
const DSML_ANY_TAG_REGEX = new RegExp(`<\\/?[｜|]{1,2}\\s*DSML\\s*[｜|]{1,2}[^>]*>`, "gi");
const DSML_BARE_TOKEN_REGEX = /[｜|]{2}\s*DSML\s*[｜|]{2}/gi;

function parseDsmlToolCalls(text) {
    if (!text || !/DSML/i.test(String(text))) return [];
    const calls = [];
    const invokeRe = new RegExp(DSML_INVOKE_SOURCE, "gi");
    let m;
    while ((m = invokeRe.exec(text)) !== null) {
        const name = String(m[1] || "").trim();
        if (!KNOWN_TOOL_NAMES.includes(name)) continue;
        const args = {};
        const paramRe = new RegExp(DSML_PARAM_SOURCE, "gi");
        let p;
        while ((p = paramRe.exec(m[2] || "")) !== null) {
            const key = String(p[1] || "").trim();
            let raw = String(p[2] || "").trim();
            // Strings arrive bare; numbers/booleans/objects arrive as JSON.
            if (/^[[{"]/.test(raw) || /^-?\d+(\.\d+)?$/.test(raw) || raw === "true" || raw === "false") {
                try { raw = JSON.parse(raw); } catch { /* keep raw string */ }
            }
            if (key) args[key] = raw;
        }
        calls.push({ name, args });
    }
    return calls;
}

function stripModelArtifacts(text) {
    if (!text) return "";
    let t = String(text);
    // Full DSML blocks, then an unclosed block running to the end.
    t = t.replace(new RegExp(`${DSML_OPEN}\\s*calls>[\\s\\S]*?<\\/[｜|]{1,2}\\s*DSML\\s*[｜|]{1,2}\\s*calls>`, "gi"), "");
    t = t.replace(new RegExp(`${DSML_OPEN}\\s*calls>[\\s\\S]*$`, "i"), "");
    t = t.replace(DSML_ANY_TAG_REGEX, "");
    t = t.replace(DSML_BARE_TOKEN_REGEX, "");
    return t.trim();
}

// Rewrites model Markdown into WhatsApp's own styling so the reply renders
// cleanly in the chat: *bold*, _italic_, ~strike~, ```mono```, "• " bullets.
// WhatsApp has no underline and shows raw **, ##, |, ---, [t](u) as junk.
function toWhatsAppFormat(input) {
    if (!input) return input;
    let t = String(input).replace(/\r\n?/g, "\n");
    // ## Heading -> *Heading*
    t = t.replace(/^[ \t]*#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm, (_, h) => `*${String(h).replace(/\*/g, "").trim()}*`);
    // **bold** / __bold__ -> *bold*
    t = t.replace(/\*\*(?!\s)([^*\n]+?)(?<!\s)\*\*/g, "*$1*");
    t = t.replace(/__(?!\s)([^_\n]+?)(?<!\s)__/g, "*$1*");
    // [label](https://url) -> label — https://url
    t = t.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 — $2");
    // Markdown table separator rows and | cell | rows
    t = t.replace(/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)+\|?[ \t]*$/gm, "");
    t = t.replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_, row) => {
        const cells = String(row).split("|").map((c) => c.trim()).filter((c) => c !== "");
        if (!cells.length) return "";
        if (cells.length === 1) return cells[0];
        return "• " + cells.join(" — ");
    });
    // Horizontal rules (---, ***, ___)
    t = t.replace(/^[ \t]*([-*_])[ \t]*(\1[ \t]*){2,}$/gm, "");
    // "- item" / "* item" bullets -> "• item"
    t = t.replace(/^([ \t]*)[-*][ \t]+/gm, "$1• ");
    // ```lang fence -> plain ``` (WhatsApp monospace)
    t = t.replace(/^[ \t]*```[a-zA-Z0-9_+-]+[ \t]*$/gm, "```");
    // Collapse excess blank lines and trailing spaces
    t = t.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n");
    return t.trim();
}

function sanitizeAiText(text) {
    if (!text) return text;
    const cleaned = stripModelArtifacts(text);
    if (!cleaned) return null;
    if (LEAKED_TOOL_TAG_REGEX.test(cleaned)) return null;
    return toWhatsAppFormat(cleaned);
}

const AI_MODEL_DEFAULT = "deepseek-v4.1-flash";
function aiModel(config) {
    return (typeof config !== "undefined" && config.DEEPSEEK_MODEL) || AI_MODEL_DEFAULT;
}

// Auto web-search fallback: when the model answered a clearly live/outside-
// world question WITHOUT calling web_search itself, search here and let the
// model rewrite the answer from fresh results — still one WhatsApp message.
async function answerWithLiveSearch({ model, baseMessages, question, draft }) {
    const results = await webSearch(question, 6);
    if (!results.length) return draft;
    const context = results.map((r, i) => `[${i + 1}] ${r.title} — ${r.snippet} (${r.url})`).join("\n");
    const data = await groq.groqChatWithFallback({
        model,
        messages: [
            ...baseMessages,
            ...(draft ? [{ role: "assistant", content: draft }] : []),
            {
                role: "user",
                content:
                    `Live web search results (${new Date().toISOString()} UTC):\n${context}\n\n` +
                    "Ab in results ko use karke user ke pichhle sawaal ka final, accurate aur up-to-date jawab dein — apne alfaz mein, usi language mein jismein user ne poocha. Source ka naam zaroor batayein, aakhir mein 1-2 link. Raw snippets copy na karein.",
            },
        ],
    });
    return sanitizeAiText(data.choices?.[0]?.message?.content) || draft;
}

// Bounded agent loop: the model may call tools (real tool_calls, leaked DSML
// text or old pseudo-XML text), see the results, and either call more tools or
// write the final answer. Last round is offered no tools so it must answer.
const MAX_AI_TOOL_ROUNDS = 4;

async function chatWithTools(sock, { from, msg, config, systemPrompt, history, question }) {
    const model = aiModel(config);
    const baseMessages = [
        { role: "system", content: systemPrompt },
        ...history,
        { role: "user", content: question },
    ];
    const messages = [...baseMessages];
    let anyToolUsed = false;

    for (let round = 0; round < MAX_AI_TOOL_ROUNDS; round++) {
        const offerTools = round < MAX_AI_TOOL_ROUNDS - 1;
        const data = await groq.groqChatWithFallback({
            model,
            messages,
            ...(offerTools ? { tools: AI_TOOLS, tool_choice: "auto" } : {}),
        });
        const choiceMsg = data.choices?.[0]?.message || {};
        const rawContent = choiceMsg.content || "";
        let toolCalls = Array.isArray(choiceMsg.tool_calls) ? choiceMsg.tool_calls : [];

        // 1) DeepSeek DSML syntax leaked as text -> recover the real calls.
        if (!toolCalls.length) {
            const dsml = parseDsmlToolCalls(rawContent);
            if (dsml.length) {
                console.log(`🩹 DSML tool-call text recovered | round=${round} | calls=${dsml.map((c) => c.name).join(",")}`);
                toolCalls = dsml.map((c, i) => ({
                    id: `call_dsml_${round}_${i}`,
                    type: "function",
                    function: { name: c.name, arguments: JSON.stringify(c.args || {}) },
                }));
            }
        }
        // 2) Older pseudo-XML leak (e.g. "</function>download_media>{...}").
        if (!toolCalls.length) {
            const recovered = parseMalformedToolCall(rawContent);
            if (recovered) {
                toolCalls = [{
                    id: `call_fix_${round}_0`,
                    type: "function",
                    function: { name: recovered.name, arguments: JSON.stringify(recovered.args || {}) },
                }];
            }
        }

        if (!toolCalls.length) {
            let answer = sanitizeAiText(rawContent) || "";
            // Time-sensitive question, answered without any search — search
            // now and let the model rewrite once from fresh results.
            if (!anyToolUsed && REALTIME_INFO_REGEX.test(question || "")) {
                try {
                    answer = await answerWithLiveSearch({ model, baseMessages, question, draft: answer });
                } catch (err) {
                    console.log("auto web search fallback failed:", err.message);
                }
            }
            if (!answer) return anyToolUsed ? "✅ Ho gaya!" : "";
            return answer;
        }

        anyToolUsed = true;
        const normalizedCalls = toolCalls.map((c, i) => ({
            id: c.id || `call_${round}_${i}`,
            type: "function",
            function: {
                name: (c.function && c.function.name) || c.name || "",
                arguments:
                    typeof (c.function && c.function.arguments) === "string"
                        ? c.function.arguments
                        : JSON.stringify((c.function && c.function.arguments) || c.arguments || {}),
            },
        }));
        messages.push({ role: "assistant", content: null, tool_calls: normalizedCalls });

        let directCount = 0;
        for (const call of normalizedCalls) {
            let argsObj = {};
            try { argsObj = JSON.parse(call.function.arguments || "{}"); } catch { /* empty args */ }
            let r;
            try {
                r = await runAiTool(sock, { from, msg, config }, call.function.name, argsObj);
            } catch (err) {
                r = `Tool chalane mein error aaya: ${err.message}`;
            }
            const isDirect = !!(r && typeof r === "object" && r.direct);
            if (isDirect) directCount++;
            const resultText = r && typeof r === "object" ? r.text : String(r || "");
            messages.push({ tool_call_id: call.id, role: "tool", name: call.function.name, content: resultText });
        }

        // Every tool already delivered its own WhatsApp message (image, voice,
        // file, download, weather...) — an extra AI confirmation was the
        // double-reply bug. Stop here: the user already got the answer.
        if (directCount === normalizedCalls.length) return null;
    }
    return "✅ Ho gaya!";
}

// Fetches an Internet Archive item's file list and finds the actual PDF
// file inside it (archive.org "details" pages don't give a direct file —
// you have to read the item's metadata to find the real filename first).
async function fetchArchivePdf(identifier) {
    const res = await fetch(`https://archive.org/metadata/${encodeURIComponent(identifier)}`);
    const data = await res.json();
    const files = data?.files || [];
    const pdfFile = files.find((f) => (f.format || "").toLowerCase().includes("pdf") || (f.name || "").toLowerCase().endsWith(".pdf"));
    if (!pdfFile) throw new Error("Is item mein koi PDF file nahi mili.");

    const sizeBytes = parseInt(pdfFile.size, 10) || 0;
    if (sizeBytes > 60 * 1024 * 1024) {
        const link = `https://archive.org/download/${identifier}/${encodeURIComponent(pdfFile.name)}`;
        const err = new Error(`PDF bohat badi hai (${(sizeBytes / (1024 * 1024)).toFixed(0)}MB) seedha bhejne ke liye. Manually download karein:\n${link}`);
        err.tooLarge = true;
        throw err;
    }

    const fileUrl = `https://archive.org/download/${identifier}/${encodeURIComponent(pdfFile.name)}`;
    const fileRes = await fetch(fileUrl);
    if (!fileRes.ok) throw new Error("PDF download nahi ho saki.");
    const arrayBuffer = await fileRes.arrayBuffer();
    return { buffer: Buffer.from(arrayBuffer), fileName: pdfFile.name };
}

// Generic downloader for Instagram/Facebook/Twitter — cobalt.tools's free
// public API was shut down, so this now reuses yt-dlp (already bundled &
// working reliably for the .yt command) which natively supports these
// platforms too. Downloads straight to a temp file and sends it as a
// WhatsApp video message.
async function genericVideoDownload(sock, { from, msg, url, label, emoji }) {
    const { spawn } = require("child_process");
    const os = require("os");

    const jobId = `dl_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const tmpDir = os.tmpdir();
    const outTemplate = path.join(tmpDir, `${jobId}.%(ext)s`);

    await sock.sendMessage(from, { text: "⏳ Downloading..." });

    const args = [
        "-f", "best[ext=mp4]/best",
        "-o", outTemplate,
        "--no-playlist",
        "--geo-bypass",
        "--no-check-certificates",
    ];
    if (hasCookiesFile()) args.push("--cookies", config.COOKIES_PATH || path.join(__dirname, "cookies.txt"));
    args.push(url);

    const yt = await binaries.ensureYtDlp();
    if (!yt) throw new Error("yt-dlp available nahi — server par download block ho raha hai.");
    await new Promise((resolve, reject) => {
        const proc = spawn(yt.command, [...yt.args, ...args], { env: binaries.childEnv() });
        let stderr = "";
        proc.stderr.on("data", (d) => (stderr += d.toString()));
        proc.on("error", (err) => reject(new Error(`yt-dlp not found or failed to start: ${err.message}`)));
        proc.on("close", (code) => {
            if (code === 0) resolve();
            else reject(new Error(stderr.slice(-500) || `yt-dlp exited with code ${code}`));
        });
    });

    const matchFile = fs.readdirSync(tmpDir).find((f) => f.startsWith(jobId));
    if (!matchFile) throw new Error("Download finished but file was not found.");
    const filePath = path.join(tmpDir, matchFile);
    const size = fs.statSync(filePath).size;
    if (size > MAX_WHATSAPP_MEDIA_BYTES) {
        fs.unlink(filePath, () => {});
        throw new Error(`Video bohat badi hai (${(size / (1024 * 1024)).toFixed(1)}MB) — WhatsApp limit 16MB hai.`);
    }
    const buffer = fs.readFileSync(filePath);
    await sock.sendMessage(from, { video: buffer, caption: `${emoji} ${label}`, mimetype: "video/mp4" }, { quoted: msg });
    fs.unlink(filePath, () => {});
}

// Free, no-API-key translation fallback (MyMemory) — used only if the
// AgentRouter backend is unavailable/exhausted. Good enough for short text.
const LANG_CODE_MAP = {
    english: "en", eng: "en", en: "en",
    urdu: "ur", ur: "ur",
    arabic: "ar", ar: "ar",
    hindi: "hi", hi: "hi",
    french: "fr", fr: "fr",
    spanish: "es", es: "es",
    german: "de", de: "de",
    chinese: "zh", zh: "zh",
    punjabi: "pa", pa: "pa",
    turkish: "tr", tr: "tr",
    russian: "ru", ru: "ru",
    japanese: "ja", ja: "ja",
    korean: "ko", ko: "ko",
    italian: "it", it: "it",
    portuguese: "pt", pt: "pt",
    bengali: "bn", bn: "bn",
    persian: "fa", farsi: "fa", fa: "fa",
};

async function translateFallback(text, targetLang) {
    const code = LANG_CODE_MAP[targetLang.toLowerCase()] || targetLang.toLowerCase().slice(0, 2);
    const res = await fetch(
        `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=auto|${code}`
    );
    const data = await res.json();
    return data?.responseData?.translatedText || null;
}

// ============================================
// Document generators (PDF + PowerPoint slides)
// ============================================
async function aiGenerateText(systemPrompt, userPrompt) {
    const data = await groq.groqChatWithFallback({
        model: config.DEEPSEEK_MODEL || "deepseek-v4.1-flash",
        messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
        ],
    });
    return (data?.choices?.[0]?.message?.content || "").trim();
}

function extractJsonObject(text) {
    if (!text) return null;
    let t = text.replace(/```json/gi, "```").trim();
    const fence = t.match(/```([\s\S]*?)```/);
    if (fence) t = fence[1].trim();
    const first = t.indexOf("{");
    const last = t.lastIndexOf("}");
    if (first === -1 || last <= first) return null;
    try {
        return JSON.parse(t.slice(first, last + 1));
    } catch {
        return null;
    }
}

function safeFileStem(topic) {
    const stem = String(topic || "document").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    return stem || "document";
}

// .makepdf / .pdf <topic> / AI make_pdf tool
async function makePdfFromTopic(sock, { from, msg, config, topic }) {
    if (!topic) {
        await sock.sendMessage(from, { text: "❓ Kis topic ka PDF banana hai? Example: *.makepdf Pakistan ki history*" }, { quoted: msg });
        return { ok: false, error: "topic missing" };
    }
    if (groq.getKeys().length === 0) {
        await sock.sendMessage(from, { text: "⚠️ API key set nahi hai." }, { quoted: msg });
        return { ok: false, error: "API key set nahi hai" };
    }
    await sock.sendMessage(from, { text: "📄 PDF bana raha hoon, thoda wait karein..." }, { quoted: msg });
    try {
        const systemPrompt =
            "You are a professional document writer. Write a complete, well-structured document about the user's topic. " +
            "Write in Roman Urdu (Latin script) or English - NEVER use Urdu/Arabic/Hindi script, because the PDF font only supports Latin letters. " +
            "Format strictly as plain text lines: first line '# Title', section headings on their own line starting with '## ', bullet points starting with '- ', and short paragraphs. " +
            "No markdown bold, no tables, no links. Length: 700-1200 words, detailed and accurate.";
        let raw = await aiGenerateText(systemPrompt, "Topic: " + topic);
        if (!raw) throw new Error("AI se content nahi mila.");
        // PDFKit's built-in fonts are Latin-only. If the model slipped into
        // Urdu/Arabic script, the PDF would render blank boxes — convert once.
        if (/[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/.test(raw)) {
            console.log("📄 PDF content had Urdu/Arabic script — converting to Roman Urdu");
            const fixed = await aiGenerateText(
                "Rewrite the following document in Roman Urdu (Latin script only, no Urdu/Arabic letters). Keep the exact same structure: first line '# Title', '## ' headings, '- ' bullets, short paragraphs. Return only the document.",
                raw
            );
            if (fixed && !/[\u0600-\u06FF]/.test(fixed)) raw = fixed;
            else raw = raw.replace(/[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]+/g, "");
        }
        const titleMatch = raw.match(/^#\s*(.+)$/m);
        const title = (titleMatch ? titleMatch[1] : topic).replace(/[*_#]/g, "").trim().slice(0, 90);
        const body = raw.replace(/^#\s*.+$/m, "").trim();
        const buffer = await docgen.buildPdfBuffer({
            title,
            subtitle: "Tasmee Advanced WhatsApp Assistant · " + getPakistanDateTimeString(),
            body,
        });
        const fileName = safeFileStem(title) + ".pdf";
        const sent = await sock.sendMessage(from, {
            document: buffer,
            mimetype: "application/pdf",
            fileName,
            caption: "📄 *" + title + "*",
        }, { quoted: msg });
        console.log(`📄 PDF sent | file=${fileName} | bytes=${buffer.length} | id=${sent?.key?.id || "?"}`);
        return { ok: true, fileName, bytes: buffer.length, id: sent?.key?.id };
    } catch (err) {
        console.log("❌ PDF banane mein error:", err.message);
        await sock.sendMessage(from, { text: "❌ PDF nahi ban saki: " + err.message }, { quoted: msg });
        return { ok: false, error: err.message };
    }
}

// .slides <topic> / AI make_slides tool
async function makeSlidesFromTopic(sock, { from, msg, config, topic }) {
    if (!topic) {
        await sock.sendMessage(from, { text: "❓ Kis topic ki slides banani hain? Example: *.slides Artificial Intelligence*" }, { quoted: msg });
        return { ok: false, error: "topic missing" };
    }
    if (groq.getKeys().length === 0) {
        await sock.sendMessage(from, { text: "⚠️ API key set nahi hai." }, { quoted: msg });
        return { ok: false, error: "API key set nahi hai" };
    }
    await sock.sendMessage(from, { text: "📊 Slides bana raha hoon, thoda wait karein..." }, { quoted: msg });
    try {
        const systemPrompt =
            "You are a presentation designer. Return ONLY valid JSON (no markdown, no commentary) with this exact shape: " +
            '{"title":"Deck title","subtitle":"one line subtitle","slides":[{"title":"Slide title","bullets":["point 1","point 2","point 3"]}]}. ' +
            "Create 7 to 10 slides, each with 3 to 5 short bullets (max 12 words each). " +
            "Write in Roman Urdu (Latin script) or English - NEVER use Urdu/Arabic/Hindi script. " +
            "Make the content accurate, structured and presentation-ready.";
        const raw = await aiGenerateText(systemPrompt, "Presentation topic: " + topic);
        const data = extractJsonObject(raw);
        if (!data || !Array.isArray(data.slides) || data.slides.length === 0) {
            throw new Error("Slides ka data sahi format mein nahi mila, dobara try karein.");
        }
        const title = String(data.title || topic).slice(0, 90);
        const buffer = await docgen.buildSlidesBuffer({
            title,
            subtitle: String(data.subtitle || "Tasmee Advanced WhatsApp Assistant").slice(0, 120),
            slides: data.slides.slice(0, 14),
        });
        const fileName = safeFileStem(title) + ".pptx";
        const sent = await sock.sendMessage(from, {
            document: buffer,
            mimetype: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            fileName,
            caption: "📊 *" + title + "* — " + data.slides.length + " slides",
        }, { quoted: msg });
        console.log(`📊 Slides sent | file=${fileName} | bytes=${buffer.length} | id=${sent?.key?.id || "?"}`);
        return { ok: true, fileName, bytes: buffer.length, id: sent?.key?.id };
    } catch (err) {
        console.log("❌ Slides banane mein error:", err.message);
        await sock.sendMessage(from, { text: "❌ Slides nahi ban sakin: " + err.message }, { quoted: msg });
        return { ok: false, error: err.message };
    }
}

// .word / .docx <topic> — AI writes the content, docgen packs a real .docx.
async function makeWordFromTopic(sock, { from, msg, config, topic }) {
    if (!topic) {
        await sock.sendMessage(from, { text: "❓ Kis topic ki Word file banani hai? Example: *.word Pakistan ki history*" }, { quoted: msg });
        return { ok: false, error: "topic missing" };
    }
    if (groq.getKeys().length === 0) {
        await sock.sendMessage(from, { text: "⚠️ API key set nahi hai." }, { quoted: msg });
        return { ok: false, error: "API key set nahi hai" };
    }
    await sock.sendMessage(from, { text: "📝 Word file bana raha hoon, thoda wait karein..." }, { quoted: msg });
    try {
        const systemPrompt =
            "You are a professional document writer. Write a complete, well-structured document about the user's topic. " +
            "Write in Roman Urdu (Latin script) or English. " +
            "Format strictly as plain text lines: first line '# Title', section headings on their own line starting with '## ', bullet points starting with '- ', and short paragraphs. " +
            "No markdown bold, no tables, no links. Length: 700-1200 words, detailed and accurate.";
        const raw = await aiGenerateText(systemPrompt, "Topic: " + topic);
        if (!raw) throw new Error("AI se content nahi mila.");
        const titleMatch = raw.match(/^#\s*(.+)$/m);
        const title = (titleMatch ? titleMatch[1] : topic).replace(/[*_#]/g, "").trim().slice(0, 90);
        const body = raw.replace(/^#\s*.+$/m, "").trim();
        const buffer = await docgen.buildDocxBuffer({
            title,
            subtitle: "Tasmee Advanced WhatsApp Assistant · " + getPakistanDateTimeString(),
            body,
        });
        const fileName = safeFileStem(title) + ".docx";
        const sent = await sock.sendMessage(from, {
            document: buffer,
            mimetype: docgen.DOCX_MIME,
            fileName,
            caption: "📝 *" + title + "*",
        }, { quoted: msg });
        console.log(`📝 Word sent | file=${fileName} | bytes=${buffer.length} | id=${sent?.key?.id || "?"}`);
        return { ok: true, fileName, bytes: buffer.length, id: sent?.key?.id };
    } catch (err) {
        console.log("❌ Word banane mein error:", err.message);
        await sock.sendMessage(from, { text: "❌ Word file nahi ban saki: " + err.message }, { quoted: msg });
        return { ok: false, error: err.message };
    }
}

// Maps whatever the user typed ("word", "docx", "ppt", "pdf", "txt") to a
// docgen target kind. Returns null when nothing recognisable was given.
function parseConvertTarget(text) {
    const t = String(text || "").toLowerCase();
    if (/\b(word|docx|doc|ms\s*word)\b/.test(t)) return "docx";
    if (/\b(ppt|pptx|slides?|powerpoint|power\s*point|presentation)\b/.test(t)) return "pptx";
    if (/\b(pdf)\b/.test(t)) return "pdf";
    if (/\b(txt|text)\b/.test(t)) return "txt";
    return null;
}

const CONVERT_TARGET_LABEL = { docx: "Word (.docx)", pdf: "PDF", pptx: "PowerPoint (.pptx)", txt: "Text (.txt)" };

// .convert <word|pdf|ppt|txt> on a document (caption or reply) → converts it.
async function convertDocumentFlow(sock, { from, msg, config, target }) {
    const targetMsg = getTargetDocumentMessage(msg);
    if (!targetMsg) {
        await sock.sendMessage(from, {
            text: "📄 Convert karne ke liye PDF/Word/PPT bhejein aur us pe *.convert word* / *.convert pdf* / *.convert ppt* / *.convert txt* likhein (ya document ke caption mein likhein).",
        }, { quoted: msg });
        return { ok: false, error: "koi document nahi mila" };
    }
    const toKind = parseConvertTarget(target);
    if (!toKind) {
        await sock.sendMessage(from, { text: "❓ Kis format mein convert karna hai? Options: *word*, *pdf*, *ppt*, *txt*" }, { quoted: msg });
        return { ok: false, error: "target format missing" };
    }
    const doc = targetMsg.message.documentMessage || {};
    const fromKind = docgen.detectDocumentKind(doc.mimetype, doc.fileName);
    if (!fromKind) {
        await sock.sendMessage(from, { text: "❌ Ye document type samajh nahi aaya (sirf PDF, DOCX, PPTX, XLSX, TXT)." }, { quoted: msg });
        return { ok: false, error: "unsupported source" };
    }
    if (fromKind === "zip") {
        await sock.sendMessage(from, { text: "📦 ZIP ko direct convert nahi kiya ja sakta — ZIP ke andar wali PDF/Word/Excel file bhejein, usay convert kar dunga." }, { quoted: msg });
        return { ok: false, error: "zip not convertible" };
    }
    if (fromKind === toKind) {
        await sock.sendMessage(from, { text: `ℹ️ Ye file pehle se hi ${CONVERT_TARGET_LABEL[toKind]} hai.` }, { quoted: msg });
        return { ok: false, error: "already same format" };
    }
    try {
        await sock.sendMessage(from, { text: `🔄 ${fromKind.toUpperCase()} → ${CONVERT_TARGET_LABEL[toKind]} convert kar raha hoon...` }, { quoted: msg });
        const buffer = await downloadMediaMessage(targetMsg, "buffer", {});
        const baseName = String(doc.fileName || "document").replace(/\.[^.]+$/, "");
        const out = await docgen.convertDocument({ buffer, fromKind, toKind, title: baseName });
        const sent = await sock.sendMessage(from, {
            document: out.buffer,
            mimetype: out.mime,
            fileName: out.fileName,
            caption: `✅ ${fromKind.toUpperCase()} → ${CONVERT_TARGET_LABEL[toKind]}`,
        }, { quoted: msg });
        console.log(`🔄 Converted | ${fromKind}->${toKind} | file=${out.fileName} | bytes=${out.buffer.length} | id=${sent?.key?.id || "?"}`);
        return { ok: true, fileName: out.fileName, bytes: out.buffer.length, id: sent?.key?.id };
    } catch (err) {
        console.log("❌ Convert error:", err.message);
        await sock.sendMessage(from, { text: "❌ Convert nahi ho saka: " + err.message }, { quoted: msg });
        return { ok: false, error: err.message };
    }
}

// Menu categories (old layout restored). Every command is listed by name;
// any command added later but not listed here is auto-appended under "MORE".
const MENU_CATEGORIES = {
    "🤖 AI & SMART": ["ai", "search", "translate", "shayari", "joke", "quote", "learn"],
    "📥 DOWNLOAD": ["yt", "audio", "video", "tiktok", "pinterest", "instagram", "facebook", "twitter", "statusdl", "pdfsearch"],
    "🎨 MEDIA": ["sticker", "toimg", "tts", "text", "image", "analyze", "imgurl"],
    "🕌 ISLAMIC": ["prayertimes", "qibla", "hijri", "quran", "hadith", "dua", "tasbeeh", "asmaulhusna", "sehriiftar", "azaan"],
    "📚 EDUCATION": ["pdf", "pdfsummary", "homework", "ocr"],
    "📄 DOCUMENTS": ["makepdf", "slides", "word", "convert"],
    "🌦️ LIVE INFO": ["weather", "news", "cricket", "petrol", "gold", "currency", "define"],
    "🎉 FUN": ["truthordare", "compatibility", "riddle", "poll"],
    "🛠️ UTILITY": ["qr", "calc", "remind", "clearchat"],
    "👥 GROUP TOOLS": ["tagall", "kick", "antilink", "antidelete", "antiviewonce", "antibadword"],
    "👑 OWNER": ["ban", "unban", "banlist", "block", "unblock", "sudo", "delsudo", "listsudo", "mode", "autoread", "broadcast", "restart"],
    "⚙️ SETTINGS": [
        "welcome", "goodbye", "setwelcome", "setgoodbye",
        "editpath", "recording", "autotyping", "online", "autoreact", "anticall",
        "anticallmsg", "adminaction", "statuslike", "prefix", "botname", "ownername",
        "ownernumber", "description", "stickername", "settings",
    ],
    "🏠 MAIN": ["ping", "help", "alive", "owner", "repo", "developer"],
};

const allCommands = [
    {
        name: "ping",
        aliases: ["p"],
        description: "Check if the bot is online",
        async execute(sock, { from }) {
            const start = Date.now();
            await sock.sendMessage(from, { text: "🏓 Pinging..." });
            const latency = Date.now() - start;
            await sock.sendMessage(from, { text: `🏓 Pong! ${latency}ms` });
        },
    },
    {
        name: "help",
        aliases: ["menu"],
        description: "Show all available commands",
        async execute(sock, { from, config, allCommands }) {
            const uptimeSec = Math.floor(process.uptime());
            const mins = Math.floor(uptimeSec / 60);
            const secs = uptimeSec % 60;

            const categories = MENU_CATEGORIES;

            let menu = `◢◤◢◤◢◤◢◤◢◤◢◤◢◤◢◤◢◤◢◤\n`;
            menu += `　　⟦ SYSTEM ONLINE ⟧\n`;
            menu += `◢◤◢◤◢◤◢◤◢◤◢◤◢◤◢◤◢◤◢◤\n\n`;
            menu += `🤖 *${config.BOT_NAME || "Tasmee-Ai-Bot"}*\n`;
            menu += `⚡ Tasmee Advanced WhatsApp Assistant\n\n`;
            menu += `┌─────────────────────\n`;
            menu += `│ 👑 ᴏᴡɴᴇʀ    : ${config.OWNER_NAME || "Tasmee"}\n`;
            menu += `│ 📜 ᴄᴏᴍᴍᴀɴᴅs : ${allCommands.length}\n`;
            menu += `│ ⏱️ ᴜᴘᴛɪᴍᴇ   : ${mins}m ${secs}s\n`;
            menu += `│ ⚙️ ᴍᴏᴅᴇ     : ${config.MODE || "public"}\n`;
            menu += `│ 🧠 ᴀɪ      : Tasmee Advanced WhatsApp Assistant\n`;
            menu += `│ 📦 ᴘʀᴇғɪx   : "${config.PREFIX || "."}"\n`;
            menu += `│ 📱 ᴏᴡɴᴇʀ    : wa.me/${config.OWNER_NUMBER || "N/A"}\n`;
            menu += `└─────────────────────`;

            const prefix = config.PREFIX || ".";
            for (const [category, cmdNames] of Object.entries(categories)) {
                menu += `\n\n╭━━━ ${category} ━━━╮`;
                for (const cmdName of cmdNames) {
                    const cmd = allCommands.find((c) => c.name === cmdName);
                    if (!cmd) continue;
                    const aliasText = cmd.aliases && cmd.aliases.length ? ` (${cmd.aliases.map((a) => `${prefix}${a}`).join(", ")})` : "";
                    menu += `\n  ➤ ${prefix}${cmd.name}${aliasText}`;
                }
                menu += `\n╰${"━".repeat(category.length + 8)}╯`;
            }

            menu += `\n\n◢◤◢◤◢◤◢◤◢◤◢◤◢◤◢◤◢◤◢◤`;
            menu += `\n🤝 Tasmee Advanced WhatsApp Assistant — 24/7 aapki madad ke liye!`;
            menu += `\n💬 Har command se pehle *${prefix}* zaroor lagayein (jaise ${prefix}yt, ${prefix}weather).`;
            menu += `\n©️ ᴘᴏᴡᴇʀᴇᴅ ʙʏ ${config.OWNER_NAME || "Tasmee ul Hasnain"}`;

            if (config.MENU_IMAGE_URL) {
                await sock.sendMessage(from, {
                    image: { url: config.MENU_IMAGE_URL },
                    caption: menu,
                }).catch(async () => {
                    await sock.sendMessage(from, { text: menu });
                });
            } else {
                await sock.sendMessage(from, { text: menu });
            }
        },
    },
    {
        name: "tts",
        aliases: ["speak"],
        description: "Convert text to voice. Usage: .tts <text>",
        async execute(sock, { from, args, msg }) {
            const text = args.join(" ");
            if (!text) {
                await sock.sendMessage(from, { text: "❓ Please provide text. Example: *.tts Hello world*" });
                return;
            }
            try {
                await sock.sendPresenceUpdate("recording", from).catch(() => {});
                const speech = await synthesizeSpeech(text);
                await sock.sendMessage(from, { audio: speech, mimetype: speech.mimetype || "audio/ogg; codecs=opus", ptt: speech.ptt !== false }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ TTS failed: ${err.message}` });
            }
        },
    },
    {
        name: "alive",
        aliases: [],
        description: "Check if bot is alive with uptime + system info",
        async execute(sock, { from, config }) {
            const uptimeSec = Math.floor(process.uptime());
            const hrs = Math.floor(uptimeSec / 3600);
            const mins = Math.floor((uptimeSec % 3600) / 60);
            const secs = uptimeSec % 60;
            const memMB = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
            const text =
                `⚡ *${config.BOT_NAME || "Tasmee-Ai-Bot"}* — ONLINE\n\n` +
                `🟢 Status: Active & Running\n` +
                `⏱️ Uptime: ${hrs}h ${mins}m ${secs}s\n` +
                `🧠 AI Engine: Tasmee Advanced WhatsApp Assistant\n` +
                `💾 Memory: ${memMB} MB\n` +
                `📦 Node.js: ${process.version}\n` +
                `🏷️ Version: 2.0 — Advanced\n\n` +
                `_Sab systems normal — kuch bhi pooch sakte hain!_`;
            const content = config.MENU_IMAGE_URL
                ? { image: { url: config.MENU_IMAGE_URL }, caption: text }
                : { text };
            await sock.sendMessage(from, content).catch(async () => {
                await sock.sendMessage(from, { text });
            });
        },
    },
    {
        name: "owner",
        aliases: [],
        description: "Show the bot owner's contact",
        async execute(sock, { from, config }) {
            const number = (config.OWNER_NUMBER || "").replace(/[^0-9]/g, "");
            const ownerName = config.OWNER_NAME || "Tasmee";
            if (!number) {
                await sock.sendMessage(from, { text: `👑 Owner: ${ownerName}` });
                return;
            }
            const vcard =
                `BEGIN:VCARD\n` +
                `VERSION:3.0\n` +
                `FN:${ownerName}\n` +
                `TEL;type=CELL;type=VOICE;waid=${number}:+${number}\n` +
                `END:VCARD`;
            await sock.sendMessage(from, {
                contacts: { displayName: ownerName, contacts: [{ vcard }] },
            });
        },
    },
    {
        name: "repo",
        aliases: ["github", "sc", "script"],
        description: "Show the bot's source code repository",
        async execute(sock, { from, config }) {
            await sock.sendMessage(from, {
                text: `📂 Source code: ${config.REPO || "https://github.com/Tasmee321/Tasmee-Ai-Bot"}`,
            });
        },
    },
    {
        name: "goodbye",
        aliases: [],
        description: "Turn goodbye messages on/off",
        async execute(sock, { from, args, config }) {
            const choice = args[0]?.toLowerCase();
            if (choice !== "on" && choice !== "off") {
                await sock.sendMessage(from, {
                    text: `Goodbye messages use the same setting as welcome.\nCurrent status: *${config.WELCOME === "true" || config.WELCOME === true ? "ON" : "OFF"}*\n\nUsage: *.goodbye on* or *.goodbye off*`,
                });
                return;
            }
            updateConfig(config, "WELCOME", choice === "on" ? "true" : "false");
            await sock.sendMessage(from, { text: `✅ Goodbye messages are now *${choice.toUpperCase()}*.` });
        },
    },
    {
        name: "mode",
        aliases: [],
        description: "Set bot mode. Usage: .mode public/private",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) {
                await sock.sendMessage(from, { text: "❌ Only the owner can use this command." });
                return;
            }
            const choice = args[0]?.toLowerCase();
            if (choice !== "public" && choice !== "private") {
                await sock.sendMessage(from, {
                    text: `Current mode: *${config.MODE || "public"}*\n\nUsage: *.mode public* or *.mode private*`,
                });
                return;
            }
            updateConfig(config, "MODE", choice);
            await sock.sendMessage(from, { text: `✅ Bot mode set to *${choice}*.` });
        },
    },
    {
        name: "restart",
        aliases: ["reboot"],
        description: "Owner only: bot ko restart karta hai (PM2 se). Usage: .restart",
        async execute(sock, { from, msg, config }) {
            if (!isOwner(msg, config)) {
                await sock.sendMessage(from, { text: "❌ Sirf owner ye command use kar sakta hai." });
                return;
            }
            await sock.sendMessage(from, { text: "🔄 Bot restart ho raha hai, thori dair mein wapis online aa jayega..." }, { quoted: msg });
            const { exec } = require("child_process");
            // Prefer pm2 (production). If pm2 isn't managing this process (e.g.
            // running with plain `node index.js` in dev), fall back to just
            // exiting — nodemon/manual restart would be needed in that case.
            exec("pm2 restart Tasmee-Ai-Bot", (err) => {
                if (err) {
                    console.log("⚠️ pm2 restart failed, exiting process instead:", err.message);
                    setTimeout(() => process.exit(0), 1000);
                }
            });
        },
    },
    {
        name: "autoread",
        aliases: [],
        description: "Toggle auto-read for all messages",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) {
                await sock.sendMessage(from, { text: "❌ Only the owner can use this command." });
                return;
            }
            const choice = args[0]?.toLowerCase();
            if (choice !== "on" && choice !== "off") {
                await sock.sendMessage(from, {
                    text: `Current status: *${config.READ_MESSAGE === "true" ? "ON" : "OFF"}*\n\nUsage: *.autoread on/off*`,
                });
                return;
            }
            updateConfig(config, "READ_MESSAGE", choice === "on" ? "true" : "false");
            await sock.sendMessage(from, { text: `✅ Auto-read is now *${choice.toUpperCase()}*.` });
        },
    },
    {
        name: "ban",
        aliases: [],
        description: "Ban a user from using the bot",
        async execute(sock, { from, args, msg, config }) {
            if (!isOwner(msg, config)) {
                await sock.sendMessage(from, { text: "❌ Only the owner can use this command." });
                return;
            }
            const mentioned = msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.[0];
            const target = mentioned || (args[0] ? `${args[0].replace(/[^0-9]/g, "")}@s.whatsapp.net` : null);
            if (!target) {
                await sock.sendMessage(from, { text: "❌ Mention a user or provide a number to ban." });
                return;
            }
            const banned = loadJSON("./data/banned.json", []);
            if (!banned.includes(target)) banned.push(target);
            saveJSON("./data/banned.json", banned);
            await sock.sendMessage(from, { text: `🚫 Banned: ${target.split("@")[0]}` });
        },
    },
    {
        name: "unban",
        aliases: [],
        description: "Unban a user",
        async execute(sock, { from, args, msg, config }) {
            if (!isOwner(msg, config)) {
                await sock.sendMessage(from, { text: "❌ Only the owner can use this command." });
                return;
            }
            const mentioned = msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.[0];
            const target = mentioned || (args[0] ? `${args[0].replace(/[^0-9]/g, "")}@s.whatsapp.net` : null);
            if (!target) {
                await sock.sendMessage(from, { text: "❌ Mention a user or provide a number to unban." });
                return;
            }
            let banned = loadJSON("./data/banned.json", []);
            banned = banned.filter((j) => j !== target);
            saveJSON("./data/banned.json", banned);
            await sock.sendMessage(from, { text: `✅ Unbanned: ${target.split("@")[0]}` });
        },
    },
    {
        name: "banlist",
        aliases: [],
        description: "Show list of banned users",
        async execute(sock, { from }) {
            const banned = loadJSON("./data/banned.json", []);
            if (banned.length === 0) {
                await sock.sendMessage(from, { text: "✅ No banned users." });
                return;
            }
            const list = banned.map((j) => `• ${j.split("@")[0]}`).join("\n");
            await sock.sendMessage(from, { text: `🚫 Banned users:\n${list}` });
        },
    },
    {
        name: "sudo",
        aliases: [],
        description: "Add a trusted sudo user",
        async execute(sock, { from, args, msg, config }) {
            if (!isOwner(msg, config)) {
                await sock.sendMessage(from, { text: "❌ Only the owner can use this command." });
                return;
            }
            const mentioned = msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.[0];
            const target = mentioned || (args[0] ? `${args[0].replace(/[^0-9]/g, "")}@s.whatsapp.net` : null);
            if (!target) {
                await sock.sendMessage(from, { text: "❌ Mention a user or provide a number." });
                return;
            }
            const sudoList = loadJSON("./data/sudo.json", []);
            if (!sudoList.includes(target)) sudoList.push(target);
            saveJSON("./data/sudo.json", sudoList);
            await sock.sendMessage(from, { text: `✅ Added as sudo: ${target.split("@")[0]}` });
        },
    },
    {
        name: "delsudo",
        aliases: [],
        description: "Remove a sudo user",
        async execute(sock, { from, args, msg, config }) {
            if (!isOwner(msg, config)) {
                await sock.sendMessage(from, { text: "❌ Only the owner can use this command." });
                return;
            }
            const mentioned = msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.[0];
            const target = mentioned || (args[0] ? `${args[0].replace(/[^0-9]/g, "")}@s.whatsapp.net` : null);
            let sudoList = loadJSON("./data/sudo.json", []);
            sudoList = sudoList.filter((j) => j !== target);
            saveJSON("./data/sudo.json", sudoList);
            await sock.sendMessage(from, { text: `✅ Removed sudo access.` });
        },
    },
    {
        name: "listsudo",
        aliases: [],
        description: "Show list of sudo users",
        async execute(sock, { from }) {
            const sudoList = loadJSON("./data/sudo.json", []);
            if (sudoList.length === 0) {
                await sock.sendMessage(from, { text: "No sudo users set." });
                return;
            }
            const list = sudoList.map((j) => `• ${j.split("@")[0]}`).join("\n");
            await sock.sendMessage(from, { text: `👤 Sudo users:\n${list}` });
        },
    },
    {
        name: "antilink",
        aliases: [],
        description: "Toggle auto-removal of group links",
        async execute(sock, { from, args, isGroup, config }) {
            if (!isGroup) {
                await sock.sendMessage(from, { text: "❌ This command only works in groups." });
                return;
            }
            const choice = args[0]?.toLowerCase();
            if (choice !== "on" && choice !== "off") {
                await sock.sendMessage(from, { text: `Usage: *.antilink on* or *.antilink off*` });
                return;
            }
            const settings = loadJSON("./data/antilink.json", {});
            settings[from] = choice === "on";
            saveJSON("./data/antilink.json", settings);
            await sock.sendMessage(from, { text: `✅ Anti-link is now *${choice.toUpperCase()}* for this group.` });
        },
    },
    {
        name: "settings",
        aliases: [],
        description: "Show current bot settings",
        async execute(sock, { from, config }) {
            const text = `⚙️ *Current Settings*\n\n` +
                `Bot Name: ${config.BOT_NAME}\n` +
                `Owner: ${config.OWNER_NAME}\n` +
                `Prefix: ${config.PREFIX}\n` +
                `Mode: ${config.MODE || "public"}\n` +
                `Welcome/Goodbye: ${config.WELCOME === "true" || config.WELCOME === true ? "ON" : "OFF"}\n` +
                `Auto-read: ${config.READ_MESSAGE === "true" ? "ON" : "OFF"}`;
            await sock.sendMessage(from, { text });
        },
    },
    {
        name: "block",
        aliases: [],
        description: "Block a user",
        async execute(sock, { from, args, msg, config }) {
            if (!isOwner(msg, config)) {
                await sock.sendMessage(from, { text: "❌ Only the owner can use this command." });
                return;
            }
            const mentioned = msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.[0];
            const target = mentioned || (args[0] ? `${args[0].replace(/[^0-9]/g, "")}@s.whatsapp.net` : null);
            if (!target) {
                await sock.sendMessage(from, { text: "❌ Mention a user or provide a number." });
                return;
            }
            await sock.updateBlockStatus(target, "block");
            await sock.sendMessage(from, { text: `🚫 Blocked: ${target.split("@")[0]}` });
        },
    },
    {
        name: "unblock",
        aliases: [],
        description: "Unblock a user",
        async execute(sock, { from, args, msg, config }) {
            if (!isOwner(msg, config)) {
                await sock.sendMessage(from, { text: "❌ Only the owner can use this command." });
                return;
            }
            const mentioned = msg.message.extendedTextMessage?.contextInfo?.mentionedJid?.[0];
            const target = mentioned || (args[0] ? `${args[0].replace(/[^0-9]/g, "")}@s.whatsapp.net` : null);
            if (!target) {
                await sock.sendMessage(from, { text: "❌ Mention a user or provide a number." });
                return;
            }
            await sock.updateBlockStatus(target, "unblock");
            await sock.sendMessage(from, { text: `✅ Unblocked: ${target.split("@")[0]}` });
        },
    },
    {
        name: "tiktok",
        aliases: ["tt"],
        description: "Download a TikTok video",
        async execute(sock, { from, args, msg }) {
            const url = args[0];
            if (!url || !url.includes("tiktok.com")) {
                await sock.sendMessage(from, { text: "❌ Please provide a valid TikTok link." });
                return;
            }
            await sock.sendMessage(from, { text: "⏳ Downloading..." });

            // Primary: tikwm's free API (fast, no watermark). It occasionally
            // returns an empty/non-JSON body (rate-limited or briefly down),
            // which used to crash with a raw "Unexpected end of JSON input" —
            // now caught cleanly and falls back to yt-dlp instead.
            try {
                const res = await fetch(`https://tikwm.com/api/?url=${encodeURIComponent(url)}`);
                if (!res.ok) throw new Error(`tikwm status ${res.status}`);
                const raw = await res.text();
                let data;
                try {
                    data = JSON.parse(raw);
                } catch {
                    throw new Error("tikwm returned an invalid/empty response");
                }
                const videoUrl = data?.data?.play;
                if (!videoUrl) throw new Error(data?.msg || "Could not fetch video.");
                await sock.sendMessage(from, { video: { url: videoUrl }, caption: "🎵 TikTok" }, { quoted: msg });
                return;
            } catch (err) {
                console.log("TikTok tikwm failed, falling back to yt-dlp:", err.message);
            }

            // Fallback: yt-dlp also supports TikTok directly.
            try {
                await genericVideoDownload(sock, { from, msg, url, label: "TikTok video", emoji: "🎵" });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ Failed: ${err.message}` });
            }
        },
    },
    {
        name: "prefix",
        aliases: [],
        description: "Change command prefix",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            if (!args[0]) return sock.sendMessage(from, { text: `Current prefix: *${config.PREFIX}*` });
            updateConfig(config, "PREFIX", args[0]);
            await sock.sendMessage(from, { text: `✅ Prefix changed to: *${args[0]}*` });
        },
    },
    {
        name: "botname",
        aliases: [],
        description: "Change bot name",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const name = args.join(" ");
            if (!name) return sock.sendMessage(from, { text: `Current bot name: *${config.BOT_NAME}*` });
            updateConfig(config, "BOT_NAME", name);
            await sock.sendMessage(from, { text: `✅ Bot name changed to: *${name}*` });
        },
    },
    {
        name: "ownername",
        aliases: [],
        description: "Change owner name",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const name = args.join(" ");
            if (!name) return sock.sendMessage(from, { text: `Current owner name: *${config.OWNER_NAME}*` });
            updateConfig(config, "OWNER_NAME", name);
            await sock.sendMessage(from, { text: `✅ Owner name changed to: *${name}*` });
        },
    },
    {
        name: "ownernumber",
        aliases: [],
        description: "Change owner number",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const number = args[0]?.replace(/[^0-9]/g, "");
            if (!number) return sock.sendMessage(from, { text: `Current owner number: *${config.OWNER_NUMBER}*` });
            updateConfig(config, "OWNER_NUMBER", number);
            await sock.sendMessage(from, { text: `✅ Owner number updated.` });
        },
    },
    {
        name: "description",
        aliases: [],
        description: "Change bot description",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const desc = args.join(" ");
            if (!desc) return sock.sendMessage(from, { text: `Current description: *${config.DESCRIPTION}*` });
            updateConfig(config, "DESCRIPTION", desc);
            await sock.sendMessage(from, { text: `✅ Description updated.` });
        },
    },
    {
        name: "stickername",
        aliases: [],
        description: "Change sticker pack name",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const name = args.join(" ");
            if (!name) return sock.sendMessage(from, { text: `Current sticker name: *${config.STICKER_NAME}*` });
            updateConfig(config, "STICKER_NAME", name);
            await sock.sendMessage(from, { text: `✅ Sticker pack name updated.` });
        },
    },
    {
        name: "setwelcome",
        aliases: [],
        description: "Set welcome message",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const text = args.join(" ");
            if (!text) return sock.sendMessage(from, { text: `Current: *${config.WELCOME_MSG || "(default)"}*` });
            updateConfig(config, "WELCOME_MSG", text);
            await sock.sendMessage(from, { text: `✅ Welcome message updated.` });
        },
    },
    {
        name: "setgoodbye",
        aliases: [],
        description: "Set goodbye message",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const text = args.join(" ");
            if (!text) return sock.sendMessage(from, { text: `Current: *${config.GOODBYE_MSG || "(default)"}*` });
            updateConfig(config, "GOODBYE_MSG", text);
            await sock.sendMessage(from, { text: `✅ Goodbye message updated.` });
        },
    },
    {
        name: "broadcast",
        aliases: ["bc"],
        description: "Owner-only: send a message to every group the bot is in",
        async execute(sock, { from, args, text, msg, config }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const message = text.slice(text.indexOf(args[0])).trim();
            if (!message) return sock.sendMessage(from, { text: "Usage: .broadcast <message>" });

            const groups = await sock.groupFetchAllParticipating().catch(() => ({}));
            const groupIds = Object.keys(groups);
            if (groupIds.length === 0) return sock.sendMessage(from, { text: "⚠️ Bot kisi group mein nahi hai." });

            await sock.sendMessage(from, { text: `📢 Broadcasting to ${groupIds.length} group(s)...` });
            let sent = 0;
            for (const gid of groupIds) {
                const ok = await sock.sendMessage(gid, { text: `📢 *Announcement*\n\n${message}` }).then(() => true).catch(() => false);
                if (ok) sent++;
                await new Promise((r) => setTimeout(r, 1500)); // small delay to avoid spam-flagging
            }
            await sock.sendMessage(from, { text: `✅ Broadcast bhej diya ${sent}/${groupIds.length} group(s) mein.` });
        },
    },
    {
        name: "antibadword",
        aliases: ["antibad"],
        description: "Toggle auto-deleting messages with bad words (edit data/badwords.json to set the word list)",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const choice = args[0]?.toLowerCase();
            if (choice !== "on" && choice !== "off") {
                return sock.sendMessage(from, { text: `Current: *${config.ANTI_BAD_WORD === "true" ? "ON" : "OFF"}*\n\nUsage: .antibadword on/off\nWord list: data/badwords.json (empty by default — add words there).` });
            }
            updateConfig(config, "ANTI_BAD_WORD", choice === "on" ? "true" : "false");
            await sock.sendMessage(from, { text: `✅ Anti bad-word is now *${choice.toUpperCase()}*.` });
        },
    },
    {
        name: "antiviewonce",
        aliases: ["antivv", "vv"],
        description: "Toggle auto-revealing view-once photos/videos/voice notes",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const choice = args[0]?.toLowerCase();
            if (choice !== "on" && choice !== "off") return sock.sendMessage(from, { text: `Current: *${config.ANTI_VV === "true" ? "ON" : "OFF"}*` });
            updateConfig(config, "ANTI_VV", choice === "on" ? "true" : "false");
            await sock.sendMessage(from, { text: `✅ Anti view-once is now *${choice.toUpperCase()}*.` });
        },
    },
    {
        name: "antidelete",
        aliases: [],
        description: "Toggle deleted messages",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const choice = args[0]?.toLowerCase();
            if (choice !== "on" && choice !== "off") return sock.sendMessage(from, { text: `Current: *${config.ANTI_DELETE === "true" ? "ON" : "OFF"}*` });
            updateConfig(config, "ANTI_DELETE", choice === "on" ? "true" : "false");
            await sock.sendMessage(from, { text: `✅ Anti-delete is now *${choice.toUpperCase()}*.` });
        },
    },
    {
        name: "editpath",
        aliases: ["delpath"],
        description: "Where deleted messages go",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const choice = args[0]?.toLowerCase();
            if (choice !== "same" && choice !== "inbox") return sock.sendMessage(from, { text: `Current: *${config.ANTI_DEL_PATH || "inbox"}*` });
            updateConfig(config, "ANTI_DEL_PATH", choice);
            await sock.sendMessage(from, { text: `✅ Deleted messages go to: *${choice}*` });
        },
    },
    {
        name: "recording",
        aliases: [],
        description: "Toggle recording indicator",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const choice = args[0]?.toLowerCase();
            if (choice !== "on" && choice !== "off") return sock.sendMessage(from, { text: `Current: *${config.AUTO_RECORDING === "true" ? "ON" : "OFF"}*` });
            updateConfig(config, "AUTO_RECORDING", choice === "on" ? "true" : "false");
            await sock.sendMessage(from, { text: `✅ Recording indicator is now *${choice.toUpperCase()}*.` });
        },
    },
    {
        name: "autotyping",
        aliases: [],
        description: "Toggle typing indicator",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const choice = args[0]?.toLowerCase();
            if (choice !== "on" && choice !== "off") return sock.sendMessage(from, { text: `Current: *${config.AUTO_TYPING === "true" ? "ON" : "OFF"}*` });
            updateConfig(config, "AUTO_TYPING", choice === "on" ? "true" : "false");
            await sock.sendMessage(from, { text: `✅ Auto-typing is now *${choice.toUpperCase()}*.` });
        },
    },
    {
        name: "online",
        aliases: [],
        description: "Toggle always-online mode",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const choice = args[0]?.toLowerCase();
            if (choice !== "on" && choice !== "off") return sock.sendMessage(from, { text: `Current: *${config.ALWAYS_ONLINE === "true" ? "ON" : "OFF"}*` });
            updateConfig(config, "ALWAYS_ONLINE", choice === "on" ? "true" : "false");
            await sock.sendMessage(from, { text: `✅ Always-online is now *${choice.toUpperCase()}*.` });
        },
    },
    {
        name: "autoreact",
        aliases: [],
        description: "Toggle auto-reacting",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const choice = args[0]?.toLowerCase();
            if (choice !== "on" && choice !== "off") return sock.sendMessage(from, { text: `Current: *${config.AUTO_REACT === "true" ? "ON" : "OFF"}*` });
            updateConfig(config, "AUTO_REACT", choice === "on" ? "true" : "false");
            await sock.sendMessage(from, { text: `✅ Auto-react is now *${choice.toUpperCase()}*.` });
        },
    },
    {
        name: "anticall",
        aliases: [],
        description: "Toggle rejecting incoming calls",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const choice = args[0]?.toLowerCase();
            if (choice !== "on" && choice !== "off") return sock.sendMessage(from, { text: `Current: *${config.ANTI_CALL === "true" ? "ON" : "OFF"}*` });
            updateConfig(config, "ANTI_CALL", choice === "on" ? "true" : "false");
            await sock.sendMessage(from, { text: `✅ Anti-call is now *${choice.toUpperCase()}*.` });
        },
    },
    {
        name: "anticallmsg",
        aliases: [],
        description: "Set rejected call message",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const text = args.join(" ");
            if (!text) return sock.sendMessage(from, { text: `Current: *${config.REJECT_MSG || "(default)"}*` });
            updateConfig(config, "REJECT_MSG", text);
            await sock.sendMessage(from, { text: `✅ Anti-call message updated.` });
        },
    },
    {
        name: "adminaction",
        aliases: [],
        description: "Toggle admin notifications",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const choice = args[0]?.toLowerCase();
            if (choice !== "on" && choice !== "off") return sock.sendMessage(from, { text: `Current: *${config.ADMIN_ACTION === "true" ? "ON" : "OFF"}*` });
            updateConfig(config, "ADMIN_ACTION", choice === "on" ? "true" : "false");
            await sock.sendMessage(from, { text: `✅ Admin notifications are now *${choice.toUpperCase()}*.` });
        },
    },
    {
        name: "statuslike",
        aliases: [],
        description: "Toggle auto-liking statuses",
        async execute(sock, { from, args, config, msg }) {
            if (!isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Owner only." });
            const choice = args[0]?.toLowerCase();
            if (choice !== "on" && choice !== "off") return sock.sendMessage(from, { text: `Current: *${config.AUTO_STATUS_REACT === "true" ? "ON" : "OFF"}*` });
            updateConfig(config, "AUTO_STATUS_REACT", choice === "on" ? "true" : "false");
            await sock.sendMessage(from, { text: `✅ Status auto-like is now *${choice.toUpperCase()}*.` });
        },
    },
    {
        name: "ai",
        aliases: ["ask"],
        description: "Ask the AI a question. Usage: .ai <your question>",
        async execute(sock, { from, args, config, msg }) {
            const question = args.join(" ");
            if (!question) {
                await sock.sendMessage(from, {
                    text: `❓ Please ask something. Example: *${config.PREFIX || "."}ai What is the capital of Pakistan?*`,
                });
                return;
            }

            // Urgent-contact shortcut: skip the AI call and hand out the
            // owner's personal number right away if clearly asked/urgent.
            if (URGENT_CONTACT_REGEX.test(question)) {
                await sock.sendMessage(from, {
                    text: `📞 Ji zaroor, aap seedha baat kar sakte hain:\n*${OWNER_PERSONAL_NAME}*\n${OWNER_PERSONAL_NUMBER} (wa.me/923423899407)`,
                });
                return;
            }

            if (groq.getKeys().length === 0) {
                await sock.sendMessage(from, { text: "⚠️ API key not set in config." });
                return;
            }

            // Typing indicator instead of a separate "Thinking..." message —
            // one question, one answer, no extra chatter.
            await sock.sendPresenceUpdate("composing", from).catch(() => {});

            try {
                const { name, history } = memory.getContext(from);
                // chatWithTools gives the AI a real web_search tool it can call
                // itself when needed, so skip the blunt proactive regex-search.
                let systemPrompt = await buildSystemPrompt(config.AI_PERSONA, question, false);
                if (name) systemPrompt += `\n\nThe user's name in this chat is "${name}" — you were told this earlier, use it naturally when it fits.`;

                const answer = await chatWithTools(sock, { from, msg, config, systemPrompt, history, question });
                // null = a tool already sent its own WhatsApp message (image,
                // voice, file, download...) — no second confirmation text.
                if (answer === null) return;
                if (!answer) throw new Error("Sorry, I couldn't generate a response.");

                await sock.sendMessage(from, { text: answer });
                memory.remember(from, question, answer);
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ AI error: ${err.message}` });
            }
        },
    },
    {
        name: "yt",
        aliases: ["youtube", "ytmp3", "ytmp4"],
        description: "Download YouTube audio/video",
        async execute(sock, { from, args, text, msg, config }) {
            const explicitVideo = /\bvideo\b/i.test(text) || text.includes("ytmp4");
            const explicitAudio = /\baudio\b/i.test(text) || text.includes("ytmp3");
            const cleanArgs = args.filter((a) => !/^(audio|video)$/i.test(a));
            const query = cleanArgs.join(" ");

            if (!query) {
                await sock.sendMessage(from, {
                    text: "❌ Please provide a YouTube link or a song/video name.\nExample: *.yt Attention Charlie Puth*",
                });
                return;
            }

            await startYtFlow(sock, {
                from,
                msg,
                query,
                wantsVideo: explicitVideo ? true : explicitAudio ? false : null,
                config,
            });
        },
    },
    {
        name: "audio",
        aliases: ["song", "gana"],
        description: "Gana/audio download karein (search se number chun kar). Usage: .audio <song name>",
        async execute(sock, { from, args, msg, config }) {
            const query = args.join(" ").trim();
            if (!query) {
                await sock.sendMessage(from, { text: "❌ Gana ka naam ya YouTube link dein.\nExample: *.audio Attention Charlie Puth*" }, { quoted: msg });
                return;
            }
            await startYtFlow(sock, { from, msg, query, wantsVideo: false, config });
        },
    },
    {
        name: "video",
        aliases: ["vid"],
        description: "Video download karein (search se number chun kar). Usage: .video <name/link>",
        async execute(sock, { from, args, msg, config }) {
            const query = args.join(" ").trim();
            if (!query) {
                await sock.sendMessage(from, { text: "❌ Video ka naam ya YouTube link dein.\nExample: *.video Attention Charlie Puth*" }, { quoted: msg });
                return;
            }
            await startYtFlow(sock, { from, msg, query, wantsVideo: true, config });
        },
    },
    {
        name: "welcome",
        aliases: [],
        description: "Turn welcome/goodbye messages on or off",
        async execute(sock, { from, args, config }) {
            const choice = args[0]?.toLowerCase();
            if (choice !== "on" && choice !== "off") {
                await sock.sendMessage(from, {
                    text: `Current status: *${config.WELCOME === "true" || config.WELCOME === true ? "ON" : "OFF"}*\n\nUsage: *.welcome on* or *.welcome off*`,
                });
                return;
            }
            updateConfig(config, "WELCOME", choice === "on" ? "true" : "false");
            await sock.sendMessage(from, { text: `✅ Welcome/goodbye messages are now *${choice.toUpperCase()}*.` });
        },
    },
    {
        name: "sticker",
        aliases: ["s", "stiker"],
        description: "Convert an image to a sticker",
        async execute(sock, { from, msg }) {
            const quoted = msg.message.extendedTextMessage?.contextInfo?.quotedMessage;
            const targetMsg = quoted ? { message: quoted, key: msg.key } : msg;
            const hasImage = targetMsg.message?.imageMessage;

            if (!hasImage) {
                await sock.sendMessage(from, { text: "❌ Please send or reply to an image with *.sticker*." });
                return;
            }

            try {
                const buffer = await downloadMediaMessage(targetMsg, "buffer", {});
                const webpBuffer = await sharp(buffer)
                    .resize(512, 512, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
                    .webp()
                    .toBuffer();
                await sock.sendMessage(from, { sticker: webpBuffer });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ Sticker conversion failed: ${err.message}` });
            }
        },
    },
    {
        name: "analyze",
        aliases: ["describe", "imgai", "vision"],
        description: "Photo bhejein ya kisi photo pe reply karein, AI usay describe/explain karega. Usage: .analyze [sawal]",
        async execute(sock, { from, args, msg }) {
            const targetMsg = getTargetImageMessage(msg);
            if (!targetMsg) {
                await sock.sendMessage(from, { text: "❌ Photo bhejein ya kisi photo pe reply karke *.analyze* likhein." }, { quoted: msg });
                return;
            }
            if (groq.getKeys().length === 0) return sock.sendMessage(from, { text: "⚠️ API key not set." });
            const question = args.join(" ").trim();
            const prompt = question
                ? `Is image ke bare mein Roman Urdu/English mix mein jawab dein: ${question}`
                : "Is image mein kya hai, tafseel se Roman Urdu mein bataein — jo bhi dikh raha hai (objects, log, text, context) sab cover karein.";
            try {
                await sock.sendMessage(from, { text: "🔎 Image analyze kar raha hoon..." }, { quoted: msg });
                const buffer = await downloadMediaMessage(targetMsg, "buffer", {});
                const base64 = buffer.toString("base64");
                const data = await groq.groqVisionChat(base64, prompt);
                const reply = data.choices?.[0]?.message?.content;
                await sock.sendMessage(from, { text: reply || "❌ Image analyze nahi ho saki." }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "ocr",
        aliases: ["imgtotext", "readimg"],
        description: "Photo mein likha hua text nikalein. Usage: .ocr (photo pe reply ya sath bhejein)",
        async execute(sock, { from, msg }) {
            const targetMsg = getTargetImageMessage(msg);
            if (!targetMsg) {
                await sock.sendMessage(from, { text: "❌ Photo bhejein ya kisi photo pe reply karke *.ocr* likhein." }, { quoted: msg });
                return;
            }
            if (groq.getKeys().length === 0) return sock.sendMessage(from, { text: "⚠️ API key not set." });
            try {
                await sock.sendMessage(from, { text: "🔎 Text nikal raha hoon..." }, { quoted: msg });
                const buffer = await downloadMediaMessage(targetMsg, "buffer", {});
                const base64 = buffer.toString("base64");
                const data = await groq.groqVisionChat(
                    base64,
                    "Extract ALL text visible in this image exactly as written, preserving line breaks. Reply with ONLY the extracted text, nothing else. If there is no text, say 'Koi text nahi mila.'"
                );
                const reply = data.choices?.[0]?.message?.content;
                await sock.sendMessage(from, { text: `📝 *Extracted Text:*\n\n${reply || "Koi text nahi mila."}` }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "imgurl",
        aliases: ["img2url", "imagelink"],
        description: "Photo ko upload karke seedha shareable link dein. Usage: .imgurl (photo pe reply ya sath bhejein)",
        async execute(sock, { from, msg }) {
            const targetMsg = getTargetImageMessage(msg);
            if (!targetMsg) {
                await sock.sendMessage(from, { text: "❌ Photo bhejein ya kisi photo pe reply karke *.imgurl* likhein." }, { quoted: msg });
                return;
            }
            try {
                await sock.sendMessage(from, { text: "⏳ Upload ho raha hai..." }, { quoted: msg });
                const buffer = await downloadMediaMessage(targetMsg, "buffer", {});
                const form = new FormData();
                form.append("reqtype", "fileupload");
                form.append("fileToUpload", new Blob([buffer]), "image.jpg");
                const res = await fetch("https://catbox.moe/user/api.php", { method: "POST", body: form });
                const link = (await res.text()).trim();
                if (!link.startsWith("http")) throw new Error("Upload service se link nahi mila.");
                await sock.sendMessage(from, { text: `🔗 *Link:* ${link}` }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ Upload nahi ho saka: ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "text",
        aliases: ["stylish", "name"],
        description: "Turn a name/word into a stylish image. Usage: .text <name>",
        async execute(sock, { from, args, msg }) {
            const raw = args.join(" ").trim();
            if (!raw) {
                await sock.sendMessage(from, { text: "❓ Please provide a name/word. Example: *.text Shahzad*" });
                return;
            }
            if (raw.length > 24) {
                await sock.sendMessage(from, { text: "❌ Please keep it under 24 characters for a clean-looking image." });
                return;
            }

            // Escape XML special chars so the name can't break the SVG.
            const safeText = raw
                .replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;")
                .replace(/"/g, "&quot;");

            // Pick a font size that shrinks for longer names so it still fits.
            const width = 900;
            const height = 500;
            let fontSize = 110;
            if (raw.length > 8) fontSize = 90;
            if (raw.length > 12) fontSize = 70;
            if (raw.length > 18) fontSize = 55;

            // Random-ish but deterministic-per-word gradient pick, so the
            // same name always looks the same but different names differ.
            const palettes = [
                ["#ff6a00", "#ee0979"],
                ["#00c6ff", "#0072ff"],
                ["#f7971e", "#ffd200"],
                ["#8e2de2", "#4a00e0"],
                ["#11998e", "#38ef7d"],
                ["#fc466b", "#3f5efb"],
            ];
            let seed = 0;
            for (const ch of raw) seed += ch.charCodeAt(0);
            const [colorA, colorB] = palettes[seed % palettes.length];

            const svg = `
<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0f0c29"/>
      <stop offset="50%" stop-color="#302b63"/>
      <stop offset="100%" stop-color="#24243e"/>
    </linearGradient>
    <linearGradient id="textGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${colorA}"/>
      <stop offset="100%" stop-color="${colorB}"/>
    </linearGradient>
    <filter id="glow" x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur stdDeviation="10" result="blur"/>
      <feMerge>
        <feMergeNode in="blur"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#bgGrad)"/>
  <rect x="20" y="20" width="${width - 40}" height="${height - 40}" fill="none" stroke="url(#textGrad)" stroke-width="4" rx="24"/>
  <text x="50%" y="52%" font-family="Georgia, 'DejaVu Serif', serif" font-weight="bold" font-size="${fontSize}"
        fill="url(#textGrad)" stroke="#ffffff" stroke-width="1.5" text-anchor="middle" dominant-baseline="middle"
        filter="url(#glow)">${safeText}</text>
  <text x="50%" y="90%" font-family="Arial, sans-serif" font-size="18" fill="#ffffffaa" text-anchor="middle">Tasmee-Ai-Bot</text>
</svg>`.trim();

            try {
                const pngBuffer = await sharp(Buffer.from(svg)).png().toBuffer();
                await sock.sendMessage(from, { image: pngBuffer, caption: `✨ *${raw}*` }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ Couldn't generate the image: ${err.message}` });
            }
        },
    },
    {
        name: "image",
        aliases: ["img", "imagine", "generate", "photo"],
        description: "Real photo dhoondein (na mile to AI image banayein). Usage: .image <cheez ka naam>",
        async execute(sock, { from, args, msg }) {
            const prompt = args.join(" ").trim();
            if (!prompt) {
                module.exports.pendingImage.set(from, Date.now());
                setTimeout(() => {
                    const ts = module.exports.pendingImage.get(from);
                    if (ts && Date.now() - ts >= 120000) module.exports.pendingImage.delete(from);
                }, 120000);
                await sock.sendMessage(from, {
                    text: "🖼️ Zaroor! Kis cheez ki image chahiye? Naam bata dein.",
                }, { quoted: msg });
                return;
            }
            await fetchOrGenerateImage(sock, from, msg, prompt);
        },
    },
    {
        name: "weather",
        aliases: ["mausam", "temperature"],
        description: "Kisi bhi shehar ka live mausam. Usage: .weather <city>",
        async execute(sock, { from, args, msg }) {
            const city = args.join(" ").trim() || "Faisalabad";
            try {
                const geoRes = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en&format=json`);
                const geoData = await geoRes.json();
                const place = geoData.results?.[0];
                if (!place) {
                    await sock.sendMessage(from, { text: `❌ "${city}" nahi mila. Sahi shehar ka naam try karein.` }, { quoted: msg });
                    return;
                }
                const wRes = await fetch(
                    `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m&timezone=auto`
                );
                const wData = await wRes.json();
                const c = wData.current;
                if (!c) throw new Error("Weather data mojood nahi.");
                const desc = describeWeatherCode(c.weather_code);
                const location = `${place.name}${place.admin1 ? ", " + place.admin1 : ""}, ${place.country}`;
                const text =
                    `📍 *${location}*\n\n${desc}\n` +
                    `🌡️ Temperature: ${c.temperature_2m}°C (feels like ${c.apparent_temperature}°C)\n` +
                    `💧 Humidity: ${c.relative_humidity_2m}%\n` +
                    `💨 Hawa: ${c.wind_speed_10m} km/h\n\n` +
                    `🕒 ${getPakistanDateTimeString()}`;
                await sock.sendMessage(from, { text }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ Mausam ka data nahi mil saka: ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "news",
        aliases: ["khabrain", "khabar"],
        description: "Latest news headlines. Usage: .news [topic]",
        async execute(sock, { from, args, msg }) {
            const topic = args.join(" ").trim();
            const rssUrl = topic
                ? `https://news.google.com/rss/search?q=${encodeURIComponent(topic)}&hl=en-PK&gl=PK&ceid=PK:en`
                : `https://news.google.com/rss?hl=en-PK&gl=PK&ceid=PK:en`;
            try {
                const res = await fetch(rssUrl);
                const xml = await res.text();
                const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 6);
                if (items.length === 0) {
                    await sock.sendMessage(from, { text: "❌ Abhi news nahi mil saki, thori dair baad try karein." }, { quoted: msg });
                    return;
                }
                const decode = (s) =>
                    (s || "")
                        .replace(/&#39;/g, "'")
                        .replace(/&quot;/g, '"')
                        .replace(/&amp;/g, "&")
                        .replace(/&lt;/g, "<")
                        .replace(/&gt;/g, ">")
                        .trim();
                const lines = items.map((m, i) => {
                    const block = m[1];
                    const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/title>/);
                    const linkMatch = block.match(/<link>(.*?)<\/link>/);
                    const title = decode(titleMatch?.[1]);
                    const link = linkMatch?.[1] || "";
                    return `${i + 1}. *${title}*\n${link}`;
                });
                const header = topic ? `📰 *News: ${topic}*` : `📰 *Aaj ki Top Headlines*`;
                await sock.sendMessage(from, { text: `${header}\n\n${lines.join("\n\n")}` }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ News fetch nahi ho saki: ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "pinterest",
        aliases: ["pin", "pins"],
        description: "Pinterest se pictures download karein. Usage: .pinterest <query>",
        async execute(sock, { from, args, msg }) {
            const query = args.join(" ").trim();
            if (!query) {
                await sock.sendMessage(from, { text: "❓ Kis cheez ki image chahiye? Example: *.pinterest sunset wallpaper*" }, { quoted: msg });
                return;
            }
            await sock.sendMessage(from, { text: `📌 "${query}" search kar raha hoon...` }, { quoted: msg });
            try {
                const unique = await pinterestImageSearch(query, 4);

                if (unique.length === 0) {
                    await sock.sendMessage(from, { text: "❌ Koi image nahi mili, dusra keyword try karein." }, { quoted: msg });
                    return;
                }

                let sent = 0;
                for (const imgUrl of unique) {
                    try {
                        const imgRes = await fetch(imgUrl);
                        if (!imgRes.ok) continue;
                        const buffer = Buffer.from(await imgRes.arrayBuffer());
                        await sock.sendMessage(from, { image: buffer, caption: `📌 ${query}` });
                        sent++;
                    } catch {
                        // skip broken image, try the next one
                    }
                }
                if (sent === 0) {
                    await sock.sendMessage(from, { text: "❌ Images mil to gayin lekin download nahi ho sakin, dobara try karein." }, { quoted: msg });
                }
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ Pinterest se images nahi mil sakin: ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "search",
        aliases: ["google", "websearch"],
        description: "Live web se jawab dhoondein. Usage: .search <sawaal>",
        async execute(sock, { from, args, config, msg }) {
            const query = args.join(" ").trim();
            if (!query) {
                await sock.sendMessage(from, { text: "❓ Kya search karna hai? Example: *.search aaj USD to PKR rate*" }, { quoted: msg });
                return;
            }

            await sock.sendMessage(from, { text: "🔎 Web par search kar raha hoon..." }, { quoted: msg });
            const results = await webSearch(query, 5);
            if (results.length === 0) {
                await sock.sendMessage(from, { text: "❌ Web search se kuch nahi mila, dobara try karein." }, { quoted: msg });
                return;
            }

            if (groq.getKeys().length === 0) {
                const list = results.map((r, i) => `${i + 1}. *${r.title}*\n${r.snippet}\n${r.url}`).join("\n\n");
                await sock.sendMessage(from, { text: `🔎 *Results:*\n\n${list}` }, { quoted: msg });
                return;
            }

            try {
                const context = results.map((r, i) => `[${i + 1}] ${r.title} — ${r.snippet} (${r.url})`).join("\n");
                const systemPrompt =
                    `Aaj ki tareekh: ${getPakistanDateTimeString()}. Neeche live web search results diye gaye hain — inhe apne alfaz mein use karke, Roman Urdu mein, seedha aur mukhtasar jawab dein. Aakhir mein 1-2 source links bhi de dein.\n\n${context}`;
                const data = await groq.groqChatWithFallback({
                    model: (typeof config !== "undefined" && config.DEEPSEEK_MODEL) || "deepseek-v4.1-flash",
                    messages: [
                        { role: "system", content: systemPrompt },
                        { role: "user", content: query },
                    ],
                });
                const answer = data.choices?.[0]?.message?.content;
                if (answer) {
                    await sock.sendMessage(from, { text: `🔎 ${answer}` }, { quoted: msg });
                } else {
                    throw new Error("AI se jawab nahi mila");
                }
            } catch (err) {
                const list = results.map((r, i) => `${i + 1}. *${r.title}*\n${r.snippet}\n${r.url}`).join("\n\n");
                await sock.sendMessage(from, { text: `🔎 *Results:*\n\n${list}` }, { quoted: msg });
            }
        },
    },
    {
        name: "developer",
        aliases: ["dev", "bug", "report", "support"],
        description: "Bug report ya madad ke liye developer se contact karein",
        async execute(sock, { from, msg }) {
            await sock.sendMessage(from, {
                text:
                    `🛠️ Koi bug mila ya koi command kaam nahi kar raha?\n` +
                    `Developer ko seedha message karein:\n` +
                    `👨‍💻 *Tasmee ul Hasnain*\n` +
                    `📞 wa.me/923423899407`,
            }, { quoted: msg });
        },
    },

    // ============================================
    // Islamic / prayer utilities
    // ============================================
    {
        name: "prayertimes",
        aliases: ["namaz", "salah"],
        description: "Namaz ke aaj ke timings. Usage: .namaz <city>",
        async execute(sock, { from, args, msg }) {
            const city = args.join(" ").trim() || "Faisalabad";
            try {
                const res = await fetch(`https://api.aladhan.com/v1/timingsByCity?city=${encodeURIComponent(city)}&country=Pakistan&method=1`);
                const data = await res.json();
                const t = data?.data?.timings;
                if (!t) throw new Error("Timings nahi mile.");
                const text =
                    `🕌 *Namaz Timings — ${city}*\n\n` +
                    `🌅 Fajr: ${t.Fajr}\n` +
                    `☀️ Zuhr: ${t.Dhuhr}\n` +
                    `🌤️ Asr: ${t.Asr}\n` +
                    `🌇 Maghrib: ${t.Maghrib}\n` +
                    `🌙 Isha: ${t.Isha}\n\n` +
                    `📅 ${data.data.date?.readable || ""}`;
                await sock.sendMessage(from, { text }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ Namaz timings nahi mil sake: ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "qibla",
        aliases: [],
        description: "Qibla ki direction. Usage: .qibla <city>",
        async execute(sock, { from, args, msg }) {
            const city = args.join(" ").trim() || "Faisalabad";
            try {
                const geoRes = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en&format=json`);
                const geoData = await geoRes.json();
                const place = geoData.results?.[0];
                if (!place) throw new Error(`"${city}" nahi mila.`);
                const qRes = await fetch(`https://api.aladhan.com/v1/qibla/${place.latitude}/${place.longitude}`);
                const qData = await qRes.json();
                const direction = qData?.data?.direction;
                if (direction === undefined) throw new Error("Qibla direction nahi mili.");
                await sock.sendMessage(from, {
                    text: `🕋 *Qibla Direction — ${place.name}*\n\n📐 ${direction.toFixed(1)}° (North se, clockwise)\n\nCompass app mein ye angle set karein.`,
                }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "hijri",
        aliases: ["islamicdate"],
        description: "Aaj ki Hijri/Islamic tareekh",
        async execute(sock, { from, msg }) {
            try {
                const now = new Date();
                const dd = String(now.getDate()).padStart(2, "0");
                const mm = String(now.getMonth() + 1).padStart(2, "0");
                const yyyy = now.getFullYear();
                const res = await fetch(`https://api.aladhan.com/v1/gToH?date=${dd}-${mm}-${yyyy}`);
                const data = await res.json();
                const h = data?.data?.hijri;
                if (!h) throw new Error("Hijri date nahi mili.");
                await sock.sendMessage(from, {
                    text: `📅 *Aaj ki Islamic Tareekh*\n\n${h.day} ${h.month?.en} ${h.year} AH\n(${h.weekday?.en})`,
                }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },

    {
        name: "quran",
        aliases: ["surah"],
        description: "Surah/ayat parhein Urdu tarjuma ke sath. Usage: .quran <surah number ya naam> [ayat number]",
        async execute(sock, { from, args, msg }) {
            const raw = args.join(" ").trim();
            if (!raw) {
                await sock.sendMessage(from, { text: "❓ Surah number ya naam dein.\nExample: *.quran 1* (Al-Fatiha) ya *.quran 2 255* (Ayat-ul-Kursi)" }, { quoted: msg });
                return;
            }
            const parts = raw.split(/\s+/);
            const surahNum = parts[0];
            const ayatNum = parts[1];
            try {
                if (ayatNum) {
                    const res = await fetch(`https://api.alquran.cloud/v1/ayah/${surahNum}:${ayatNum}/editions/quran-uthmani,ur.jalandhry`);
                    const data = await res.json();
                    const arabic = data?.data?.[0]?.text;
                    const urdu = data?.data?.[1]?.text;
                    const surahName = data?.data?.[0]?.surah?.englishName;
                    if (!arabic) throw new Error("Ayat nahi mili.");
                    await sock.sendMessage(from, {
                        text: `📖 *${surahName} — Ayat ${ayatNum}*\n\n${arabic}\n\n*Tarjuma:* ${urdu || ""}`,
                    }, { quoted: msg });
                } else {
                    const res = await fetch(`https://api.alquran.cloud/v1/surah/${encodeURIComponent(surahNum)}`);
                    const data = await res.json();
                    const s = data?.data;
                    if (!s) throw new Error("Surah nahi mili.");
                    const ayats = (s.ayahs || []).length;
                    await sock.sendMessage(from, {
                        text: `📖 *Surah ${s.englishName} (${s.name})*\n\n🔢 Number: ${s.number}\n📝 Ayaats: ${ayats}\n📍 ${s.revelationType}\n\nKisi khaas ayat ke liye: *.quran ${s.number} <ayat number>*`,
                    }, { quoted: msg });
                }
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "hadith",
        aliases: [],
        description: "Random Hadith. Usage: .hadith [bukhari/muslim/tirmidhi]",
        async execute(sock, { from, args, msg }) {
            const book = (args[0] || "bukhari").toLowerCase();
            try {
                const res = await fetch(`https://random-hadith-generator.vercel.app/${encodeURIComponent(book)}/random`);
                const data = await res.json();
                const h = data?.data;
                const text = h?.hadith_english || h?.text || h?.hadith;
                if (!text) throw new Error("Hadith nahi mili, dusri book try karein (bukhari/muslim/tirmidhi).");
                await sock.sendMessage(from, {
                    text: `📿 *Hadith — ${h.book || book}*\n\n${text}\n\n${h.refno ? `Reference: ${h.refno}` : ""}`,
                }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "dua",
        aliases: ["duaa"],
        description: "Roz marra ki duayen. Usage: .dua [number] (khali chodne par list milegi)",
        async execute(sock, { from, args, msg }) {
            const num = parseInt(args[0], 10);
            if (!num || num < 1 || num > DUAS.length) {
                let list = `🤲 *Dua List* — number bhejein (.dua <number>)\n\n`;
                DUAS.forEach((d, i) => (list += `${i + 1}. ${d.title}\n`));
                await sock.sendMessage(from, { text: list }, { quoted: msg });
                return;
            }
            const d = DUAS[num - 1];
            await sock.sendMessage(from, {
                text: `🤲 *${d.title}*\n\n${d.arabic}\n\n_${d.translit}_\n\n📖 Meaning: ${d.meaning}`,
            }, { quoted: msg });
        },
    },
    {
        name: "tasbeeh",
        aliases: ["tasbih", "zikr"],
        description: "Tasbeeh counter. Usage: .tasbeeh [count] | .tasbeeh reset | .tasbeeh SubhanAllah",
        async execute(sock, { from, args, msg }) {
            const arg = (args[0] || "").toLowerCase();
            if (arg === "reset") {
                const t = islamicdb.resetTasbeeh(from);
                await sock.sendMessage(from, { text: `🔄 Tasbeeh reset ho gayi.\n\n📿 *${t.label}*: 0` }, { quoted: msg });
                return;
            }
            if (arg && isNaN(parseInt(arg, 10))) {
                // treat as a new zikr label, e.g. ".tasbeeh Alhamdulillah"
                const label = args.join(" ");
                const t = islamicdb.bumpTasbeeh(from, 0, label);
                await sock.sendMessage(from, { text: `📿 Zikr set: *${t.label}*\nCount: ${t.count}\n\nAb *.tasbeeh* likh kar count barhayein.` }, { quoted: msg });
                return;
            }
            const by = arg ? parseInt(arg, 10) : 1;
            const t = islamicdb.bumpTasbeeh(from, by);
            await sock.sendMessage(from, { text: `📿 *${t.label}*: ${t.count}` }, { quoted: msg });
        },
    },
    {
        name: "asmaulhusna",
        aliases: ["99names", "allahnames"],
        description: "Allah ke 99 naam. Usage: .asmaulhusna [1-99]",
        async execute(sock, { from, args, msg }) {
            const num = parseInt(args[0], 10);
            if (num && num >= 1 && num <= ASMA_UL_HUSNA.length) {
                const [name, meaning] = ASMA_UL_HUSNA[num - 1];
                await sock.sendMessage(from, { text: `✨ *${num}. ${name}*\n\n${meaning}` }, { quoted: msg });
                return;
            }
            const idx = Math.floor(Math.random() * ASMA_UL_HUSNA.length);
            const [name, meaning] = ASMA_UL_HUSNA[idx];
            await sock.sendMessage(from, {
                text: `✨ *${idx + 1}. ${name}*\n\n${meaning}\n\nPoori list ke liye number dein: *.asmaulhusna 1* se *.asmaulhusna 99* tak.`,
            }, { quoted: msg });
        },
    },
    {
        name: "sehriiftar",
        aliases: ["sehri", "iftar"],
        description: "Sehri/Iftar timings. Usage: .sehriiftar <city>",
        async execute(sock, { from, args, msg }) {
            const city = args.join(" ").trim() || "Faisalabad";
            try {
                const res = await fetch(`https://api.aladhan.com/v1/timingsByCity?city=${encodeURIComponent(city)}&country=Pakistan&method=1`);
                const data = await res.json();
                const t = data?.data?.timings;
                if (!t) throw new Error("Timings nahi mile.");
                await sock.sendMessage(from, {
                    text: `🌙 *Sehri/Iftar — ${city}*\n\n🌅 Sehri (Fajr se pehle): ${t.Fajr}\n🌇 Iftar (Maghrib): ${t.Maghrib}\n\n📅 ${data.data.date?.readable || ""}`,
                }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "azaan",
        aliases: ["azaanreminder"],
        description: "Namaz waqt pe automatic reminder. Usage: .azaan on <city> | .azaan off",
        async execute(sock, { from, args, msg }) {
            const choice = (args[0] || "").toLowerCase();
            if (choice === "off") {
                islamicdb.unsubscribeAzaan(from);
                await sock.sendMessage(from, { text: "🔕 Azaan reminder band kar diya gaya." }, { quoted: msg });
                return;
            }
            if (choice === "on") {
                const city = args.slice(1).join(" ").trim() || "Faisalabad";
                islamicdb.subscribeAzaan(from, city);
                await sock.sendMessage(from, {
                    text: `🔔 Azaan reminder ON kar diya (*${city}*).\nHar namaz ke waqt par yahan reminder aayega.\n\nBand karne ke liye: *.azaan off*`,
                }, { quoted: msg });
                return;
            }
            await sock.sendMessage(from, { text: "Usage:\n*.azaan on <city>* — reminder chalu karein\n*.azaan off* — reminder band karein" }, { quoted: msg });
        },
    },

    {
        name: "pdfsearch",
        aliases: ["bookfind", "findbook"],
        description: "Free PDF/books dhoondein — number chunte hi seedha PDF file mil jayegi. Usage: .pdfsearch <topic>",
        async execute(sock, { from, args, msg }) {
            const query = args.join(" ").trim();
            if (!query) {
                await sock.sendMessage(from, { text: "❌ Kis topic/book ki PDF chahiye?\nExample: *.pdfsearch calculus basics*" }, { quoted: msg });
                return;
            }
            try {
                await sock.sendMessage(from, { text: `🔎 "${query}" dhoond raha hoon...` }, { quoted: msg });
                // Fetch more candidates than we need (15) and ask archive.org
                // for each item's available derivative formats (fl[]=format),
                // then only keep/show the ones that actually have a PDF —
                // otherwise users were picking a result that turned out to be
                // Djvu/EPUB-only and getting "no PDF found in this item".
                const url = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(query)}+AND+mediatype:texts&fl[]=identifier&fl[]=title&fl[]=format&rows=15&output=json`;
                const res = await fetch(url);
                const data = await res.json();
                const allDocs = data?.response?.docs || [];
                const docs = allDocs
                    .filter((d) => {
                        const formats = Array.isArray(d.format) ? d.format : d.format ? [d.format] : [];
                        return formats.some((f) => /pdf/i.test(f));
                    })
                    .slice(0, 5);
                if (!docs.length) {
                    await sock.sendMessage(from, { text: `❌ "${query}" ke liye koi PDF available nahi mili.` }, { quoted: msg });
                    return;
                }
                let list = `📚 *"${query}"* ke top results:\n\n`;
                docs.forEach((d, i) => {
                    list += `${i + 1}️⃣ ${d.title}\n`;
                });
                list += `\nReply karein *1-${docs.length}* — us book ki PDF seedha yahan bhej di jayegi.`;

                module.exports.pendingPdfChoice.set(from, { results: docs.map((d) => ({ identifier: d.identifier, title: d.title })) });
                await sock.sendMessage(from, { text: list }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "pdf",
        aliases: ["pdfask", "pdfqa"],
        description: "PDF bhejein ya kisi PDF pe reply karke sawal poochein; ya naya PDF banane ke liye .pdf <topic> likhein.",
        async execute(sock, { from, args, msg, config }) {
            const targetMsg = getTargetDocumentMessage(msg);
            if (!targetMsg) {
                const topic = args.join(" ").trim();
                if (!topic) {
                    await sock.sendMessage(from, { text: "❌ PDF bhejein ya kisi PDF pe reply karke *.pdf <sawal>* likhein — ya naya PDF banane ke liye *.pdf <topic>* likhein." }, { quoted: msg });
                    return;
                }
                await makePdfFromTopic(sock, { from, msg, config, topic });
                return;
            }
            if (groq.getKeys().length === 0) return sock.sendMessage(from, { text: "⚠️ API key not set." });
            const question = args.join(" ").trim() || "Is PDF ka short summary do.";
            try {
                await sock.sendMessage(from, { text: "📄 PDF padh raha hoon..." }, { quoted: msg });
                const buffer = await downloadMediaMessage(targetMsg, "buffer", {});
                const text = await extractPdfText(buffer);
                if (!text.trim()) throw new Error("PDF se text nahi nikal saka (scanned/image PDF ho sakti hai).");
                const trimmed = text.slice(0, 15000);
                const data = await groq.groqChatWithFallback({
                    model: (typeof config !== "undefined" && config.DEEPSEEK_MODEL) || "deepseek-v4.1-flash",
                    messages: [
                        { role: "system", content: "You are a helpful assistant answering questions about a document. Answer in Roman Urdu/English mix, clearly and concisely, using only the provided document text." },
                        { role: "user", content: `Document content:\n\n${trimmed}\n\nQuestion: ${question}` },
                    ],
                });
                const reply = data.choices?.[0]?.message?.content;
                await sock.sendMessage(from, { text: reply || "❌ Jawab nahi mil saka." }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "pdfsummary",
        aliases: ["summarizepdf"],
        description: "Poori PDF ka summary. Usage: kisi PDF pe reply karke .pdfsummary likhein",
        async execute(sock, { from, msg }) {
            const targetMsg = getTargetDocumentMessage(msg);
            if (!targetMsg) {
                await sock.sendMessage(from, { text: "❌ Kisi PDF pe reply karke *.pdfsummary* likhein." }, { quoted: msg });
                return;
            }
            if (groq.getKeys().length === 0) return sock.sendMessage(from, { text: "⚠️ API key not set." });
            try {
                await sock.sendMessage(from, { text: "📄 Summary bana raha hoon..." }, { quoted: msg });
                const buffer = await downloadMediaMessage(targetMsg, "buffer", {});
                const text = await extractPdfText(buffer);
                if (!text.trim()) throw new Error("PDF se text nahi nikal saka (scanned/image PDF ho sakti hai).");
                const trimmed = text.slice(0, 20000);
                const data = await groq.groqChatWithFallback({
                    model: (typeof config !== "undefined" && config.DEEPSEEK_MODEL) || "deepseek-v4.1-flash",
                    messages: [
                        { role: "system", content: "Summarize the given document clearly in Roman Urdu, covering all main points in bullet points where useful. Keep it concise but complete." },
                        { role: "user", content: trimmed },
                    ],
                });
                const reply = data.choices?.[0]?.message?.content;
                await sock.sendMessage(from, { text: `📄 *Summary:*\n\n${reply || "Summary nahi ban saki."}` }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "homework",
        aliases: ["solve", "assignment"],
        description: "Homework/sawal step-by-step solve karwayein (text ya photo). Usage: .homework <sawal>",
        async execute(sock, { from, args, msg }) {
            if (groq.getKeys().length === 0) return sock.sendMessage(from, { text: "⚠️ API key not set." });
            const question = args.join(" ").trim();
            const targetMsg = getTargetImageMessage(msg);
            try {
                if (targetMsg) {
                    await sock.sendMessage(from, { text: "📚 Sawal solve kar raha hoon..." }, { quoted: msg });
                    const buffer = await downloadMediaMessage(targetMsg, "buffer", {});
                    const base64 = buffer.toString("base64");
                    const prompt = `You are a patient tutor. Solve the question(s) shown in this image step-by-step, explaining clearly in Roman Urdu/English mix so a student understands the working, not just the final answer.${question ? ` Extra context from student: ${question}` : ""}`;
                    const data = await groq.groqVisionChat(base64, prompt);
                    const reply = data.choices?.[0]?.message?.content;
                    await sock.sendMessage(from, { text: reply || "❌ Solve nahi ho saka." }, { quoted: msg });
                    return;
                }
                if (!question) {
                    await sock.sendMessage(from, { text: "❌ Sawal likhein ya sawal ki photo bhejein/reply karein.\nExample: *.homework 2x + 5 = 15 ka hal karein*" }, { quoted: msg });
                    return;
                }
                const data = await groq.groqChatWithFallback({
                    model: (typeof config !== "undefined" && config.DEEPSEEK_MODEL) || "deepseek-v4.1-flash",
                    messages: [
                        { role: "system", content: "You are a patient tutor. Solve the student's question step-by-step, explaining the working clearly in Roman Urdu/English mix, not just the final answer." },
                        { role: "user", content: question },
                    ],
                });
                const reply = data.choices?.[0]?.message?.content;
                await sock.sendMessage(from, { text: reply || "❌ Solve nahi ho saka." }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },

    // ============================================
    // Group management
    // ============================================
    {
        name: "tagall",
        aliases: ["everyone"],
        description: "Group ke sab members ko tag karein (admin only). Usage: .tagall [message]",
        async execute(sock, { from, args, isGroup, msg, config }) {
            if (!isGroup) return sock.sendMessage(from, { text: "❌ Sirf groups mein kaam karta hai." });
            const senderJid = msg.key.participant || from;
            const meta = await sock.groupMetadata(from).catch(() => null);
            if (!meta) return sock.sendMessage(from, { text: "❌ Group info nahi mil saki." });
            const senderParticipant = meta.participants.find((p) => p.id === senderJid);
            const senderIsAdmin = senderParticipant?.admin === "admin" || senderParticipant?.admin === "superadmin";
            if (!senderIsAdmin && !isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Sirf group admins ye command use kar sakte hain." });

            const message = args.join(" ").trim() || "📢 Attention everyone!";
            const mentions = meta.participants.map((p) => p.id);
            const mentionText = mentions.map((id) => `@${id.split("@")[0]}`).join(" ");
            await sock.sendMessage(from, { text: `${message}\n\n${mentionText}`, mentions });
        },
    },
    {
        name: "kick",
        aliases: ["remove"],
        description: "Group se member remove karein (admin only, reply karein us member ke message pe)",
        async execute(sock, { from, args, isGroup, msg, config }) {
            if (!isGroup) return sock.sendMessage(from, { text: "❌ Sirf groups mein kaam karta hai." });
            const senderJid = msg.key.participant || from;
            const meta = await sock.groupMetadata(from).catch(() => null);
            if (!meta) return sock.sendMessage(from, { text: "❌ Group info nahi mil saki." });
            const senderParticipant = meta.participants.find((p) => p.id === senderJid);
            const senderIsAdmin = senderParticipant?.admin === "admin" || senderParticipant?.admin === "superadmin";
            if (!senderIsAdmin && !isOwner(msg, config)) return sock.sendMessage(from, { text: "❌ Sirf group admins ye command use kar sakte hain." });

            let targetJid = msg.message?.extendedTextMessage?.contextInfo?.participant;
            if (!targetJid && args[0]) targetJid = args[0].replace(/[^0-9]/g, "") + "@s.whatsapp.net";
            if (!targetJid) return sock.sendMessage(from, { text: "❓ Kis ko remove karna hai? Us ke message pe reply karein ya number dein." });

            try {
                await sock.groupParticipantsUpdate(from, [targetJid], "remove");
                await sock.sendMessage(from, { text: `✅ Member remove kar diya.` });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ Remove nahi ho saka (bot ko group admin banayein): ${err.message}` });
            }
        },
    },

    // ============================================
    // AI-assisted utilities
    // ============================================
    {
        name: "clearchat",
        aliases: ["resetai", "forget"],
        description: "Is chat ki AI memory reset karein",
        async execute(sock, { from, msg }) {
            memory.forget(from);
            await sock.sendMessage(from, { text: "🧹 AI memory clear kar di is chat ki — naye sirey se baat karte hain!" }, { quoted: msg });
        },
    },
    {
        name: "translate",
        aliases: ["tr"],
        description: "Text translate karein. Usage: .translate <language> <text>",
        async execute(sock, { from, args, msg }) {
            const targetLang = args[0];
            const text = args.slice(1).join(" ");
            if (!targetLang || !text) {
                return sock.sendMessage(from, {
                    text:
                        `🌐 *Translate Usage:*\n\n` +
                        `*.translate <language> <text>*\n\n` +
                        `*Example:*\n` +
                        `.translate english mera naam ali hai\n` +
                        `.translate urdu my name is ali\n` +
                        `.translate arabic kaisay ho\n\n` +
                        `*Supported languages (naam se likhein):*\n` +
                        `english, urdu, arabic, hindi, french, spanish, german, chinese, punjabi, turkish, russian, japanese, korean, italian, portuguese, bengali, persian\n\n` +
                        `(In ke ilawa bhi koi language likhoge to AI try karega samajhne ka.)`,
                }, { quoted: msg });
            }

            // Primary: AgentRouter DeepSeek V4.1 Flash (understands Roman Urdu).
            // Fallback: free MyMemory API (no key needed) if every key fails.
            try {
                if (groq.getKeys().length > 0) {
                    const data = await groq.groqChatWithFallback({
                        model: (typeof config !== "undefined" && config.DEEPSEEK_MODEL) || "deepseek-v4.1-flash",
                        messages: [
                            { role: "system", content: `Translate the user's text into ${targetLang}. Reply with ONLY the translation, nothing else — no notes, no quotes, no explanation.` },
                            { role: "user", content: text },
                        ],
                    });
                    const translated = data.choices?.[0]?.message?.content?.trim();
                    if (translated) {
                        await sock.sendMessage(from, { text: `🌐 ${translated}` }, { quoted: msg });
                        return;
                    }
                }
                throw new Error("AgentRouter translation empty");
            } catch (err) {
                console.log("⚠️ AgentRouter translate failed, using free fallback API:", err.message);
                try {
                    const translated = await translateFallback(text, targetLang);
                    if (!translated) throw new Error("empty");
                    await sock.sendMessage(from, { text: `🌐 ${translated}` }, { quoted: msg });
                } catch (err2) {
                    await sock.sendMessage(from, { text: "❌ Translate nahi ho saka, thori dair baad try karein." }, { quoted: msg });
                }
            }
        },
    },
    {
        name: "shayari",
        aliases: ["poetry"],
        description: "AI se Urdu shayari. Usage: .shayari [topic]",
        async execute(sock, { from, args, msg }) {
            if (groq.getKeys().length === 0) return sock.sendMessage(from, { text: "⚠️ API key not set." });
            const topic = args.join(" ").trim() || "mohabbat";
            try {
                const data = await groq.groqChatWithFallback({
                    model: (typeof config !== "undefined" && config.DEEPSEEK_MODEL) || "deepseek-v4.1-flash",
                    messages: [
                        { role: "system", content: "You write short, beautiful 2-4 line Urdu shayari in Roman Urdu script. Reply with ONLY the shayari, nothing else." },
                        { role: "user", content: `Shayari likho "${topic}" ke topic par.` },
                    ],
                });
                const shayari = data.choices?.[0]?.message?.content;
                await sock.sendMessage(from, { text: `✨ ${shayari || "Shayari nahi ban saki."}` }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "joke",
        aliases: ["lateefa"],
        description: "Ek random joke",
        async execute(sock, { from, msg }) {
            if (groq.getKeys().length === 0) return sock.sendMessage(from, { text: "⚠️ API key not set." });
            try {
                const data = await groq.groqChatWithFallback({
                    model: (typeof config !== "undefined" && config.DEEPSEEK_MODEL) || "deepseek-v4.1-flash",
                    messages: [
                        { role: "system", content: "Tell one short, clean, funny joke in Roman Urdu/English mix. Reply with ONLY the joke." },
                        { role: "user", content: "Ek joke sunao." },
                    ],
                });
                const joke = data.choices?.[0]?.message?.content;
                await sock.sendMessage(from, { text: `😂 ${joke || "Joke nahi soch saka abhi."}` }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "quote",
        aliases: ["motivation"],
        description: "Motivational ya Islamic quote",
        async execute(sock, { from, msg }) {
            if (groq.getKeys().length === 0) return sock.sendMessage(from, { text: "⚠️ API key not set." });
            try {
                const data = await groq.groqChatWithFallback({
                    model: (typeof config !== "undefined" && config.DEEPSEEK_MODEL) || "deepseek-v4.1-flash",
                    messages: [
                        { role: "system", content: "Share one short motivational quote (Islamic wisdom or general life advice) in Roman Urdu or English. Reply with ONLY the quote." },
                        { role: "user", content: "Aaj ka ek quote do." },
                    ],
                });
                const quote = data.choices?.[0]?.message?.content;
                await sock.sendMessage(from, { text: `💭 ${quote || "Quote nahi mil saka."}` }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },

    // ============================================
    // Fun / entertainment
    // ============================================
    {
        name: "truthordare",
        aliases: ["tod"],
        description: "Truth ya dare khelein. Usage: .truthordare [truth|dare]",
        async execute(sock, { from, args, msg }) {
            const truths = [
                "Aapki sabse embarrassing memory kya hai?",
                "Kisi se jhoot bola ho recently, kya tha?",
                "Aapka crush kaun hai (ya tha)?",
                "Aapki sabse buri aadat kya hai?",
            ];
            const dares = [
                "Apni akhri message zor se parh kar sunayein.",
                "Ek minute tak bina hansay rahein.",
                "Group ke kisi member ko abhi ek compliment dein.",
                "Apni voice mein ek gaana ga kar bhejein.",
            ];
            const choice = args[0]?.toLowerCase();
            const pick =
                choice === "dare" ? dares[Math.floor(Math.random() * dares.length)]
                : choice === "truth" ? truths[Math.floor(Math.random() * truths.length)]
                : Math.random() > 0.5 ? `TRUTH: ${truths[Math.floor(Math.random() * truths.length)]}`
                : `DARE: ${dares[Math.floor(Math.random() * dares.length)]}`;
            await sock.sendMessage(from, { text: `🎲 ${pick}` }, { quoted: msg });
        },
    },
    {
        name: "compatibility",
        aliases: ["lovemeter"],
        description: "Fun love compatibility (sirf timepass!). Usage: .compatibility <naam1> <naam2>",
        async execute(sock, { from, args, msg }) {
            if (args.length < 2) return sock.sendMessage(from, { text: "Usage: .compatibility Ali Sara" });
            const [name1, name2] = args;
            const combined = (name1 + name2).toLowerCase();
            let hash = 0;
            for (let i = 0; i < combined.length; i++) hash = (hash * 31 + combined.charCodeAt(i)) % 101;
            const bar = "█".repeat(Math.round(hash / 10)) + "░".repeat(10 - Math.round(hash / 10));
            await sock.sendMessage(from, { text: `💘 *${name1} + ${name2}*\n\n${bar} ${hash}%\n\n(Sirf timepass ke liye! 😄)` }, { quoted: msg });
        },
    },
    {
        name: "riddle",
        aliases: ["paheli"],
        description: "Ek random riddle/paheli",
        async execute(sock, { from, msg }) {
            const riddles = [
                { q: "Woh kya cheez hai jo bolti hai lekin muh nahi hai?", a: "Echo (Awaz ki goonj)" },
                { q: "Jo cheez jitni zyada nikaali jaye, utna bara gaddha ban jata hai. Kya hai wo?", a: "Kuwan (Well)" },
                { q: "Do behnain hain, ek dusri ko dekhti nahi. Kaun hain?", a: "Aankhein" },
                { q: "Woh kya hai jo raat ko aata hai bina bulaye, aur din mein chala jata hai bina kahe?", a: "Sitaray" },
            ];
            const pick = riddles[Math.floor(Math.random() * riddles.length)];
            await sock.sendMessage(from, { text: `🧩 *Paheli:*\n${pick.q}\n\n_Jawab: reply karein ".riddle answer" — ya khud sochein!_` }, { quoted: msg });
        },
    },

    // ============================================
    // Utilities
    // ============================================
    {
        name: "currency",
        aliases: ["convert", "exchangerate"],
        description: "Currency convert karein. Usage: .currency <amount> <from> <to>",
        async execute(sock, { from, args, msg }) {
            const [amountStr, fromCur, toCur] = args;
            const amount = parseFloat(amountStr);
            if (!amount || !fromCur || !toCur) return sock.sendMessage(from, { text: "Usage: .currency 100 USD PKR" });
            try {
                const res = await fetch(`https://api.exchangerate-api.com/v4/latest/${fromCur.toUpperCase()}`);
                const data = await res.json();
                const rate = data?.rates?.[toCur.toUpperCase()];
                if (!rate) throw new Error("Currency code galat hai ya rate nahi mila.");
                const result = (amount * rate).toFixed(2);
                await sock.sendMessage(from, { text: `💱 ${amount} ${fromCur.toUpperCase()} = *${result} ${toCur.toUpperCase()}*` }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "qr",
        aliases: ["qrcode"],
        description: "QR code banayein. Usage: .qr <text/link>",
        async execute(sock, { from, args, msg }) {
            const text = args.join(" ").trim();
            if (!text) return sock.sendMessage(from, { text: "Usage: .qr <text ya link>" });
            const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=400x400&data=${encodeURIComponent(text)}`;
            await sock.sendMessage(from, { image: { url: qrUrl }, caption: `📱 QR Code: ${text}` }, { quoted: msg });
        },
    },
    {
        name: "calc",
        aliases: ["calculate"],
        description: "Calculator. Usage: .calc 25*4+10",
        async execute(sock, { from, args, msg }) {
            const expr = args.join(" ");
            if (!expr) return sock.sendMessage(from, { text: "Usage: .calc 25*4+10" });
            if (!/^[0-9+\-*/().\s%]+$/.test(expr)) {
                return sock.sendMessage(from, { text: "❌ Sirf numbers aur + - * / ( ) use karein." }, { quoted: msg });
            }
            try {
                const result = Function(`"use strict"; return (${expr})`)();
                await sock.sendMessage(from, { text: `🧮 ${expr} = *${result}*` }, { quoted: msg });
            } catch {
                await sock.sendMessage(from, { text: "❌ Expression samajh nahi aayi." }, { quoted: msg });
            }
        },
    },
    {
        name: "remind",
        aliases: ["reminder"],
        description: "Reminder set karein. Usage: .remind <minutes> <message>",
        async execute(sock, { from, args, msg }) {
            const minutes = parseFloat(args[0]);
            const message = args.slice(1).join(" ");
            if (!minutes || minutes <= 0 || !message) return sock.sendMessage(from, { text: "Usage: .remind 30 namaz ka waqt ho gaya" });
            if (minutes > 1440) return sock.sendMessage(from, { text: "❌ Max 1440 minutes (24 ghante) tak ka reminder set kar sakte hain." });
            await sock.sendMessage(from, { text: `⏰ Theek hai, ${minutes} minute mein yaad dila dunga: "${message}"` }, { quoted: msg });
            setTimeout(() => {
                sock.sendMessage(from, { text: `⏰ *Reminder:* ${message}` }).catch(() => {});
            }, minutes * 60 * 1000);
        },
    },
    {
        name: "poll",
        aliases: ["vote"],
        description: "Poll banayein. Usage: .poll Question | Option1 | Option2",
        async execute(sock, { from, text, msg }) {
            const body = text.slice(text.indexOf(" ") + 1);
            const parts = body.split("|").map((p) => p.trim()).filter(Boolean);
            if (parts.length < 3) return sock.sendMessage(from, { text: "Usage: .poll Question | Option1 | Option2\nExample: .poll Lunch kahan karein? | Pizza | Biryani | BBQ" }, { quoted: msg });
            const [question, ...options] = parts;
            await sock.sendMessage(from, { poll: { name: question, values: options.slice(0, 12), selectableCount: 1 } });
        },
    },
    {
        name: "define",
        aliases: ["dictionary", "meaning"],
        description: "English word ka meaning. Usage: .define <word>",
        async execute(sock, { from, args, msg }) {
            const word = args[0];
            if (!word) return sock.sendMessage(from, { text: "Usage: .define <word>" });
            try {
                const res = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`);
                const data = await res.json();
                if (!Array.isArray(data)) throw new Error("Word nahi mila.");
                const entry = data[0];
                const meaning = entry.meanings?.[0];
                const def = meaning?.definitions?.[0];
                const text = `📖 *${entry.word}* (${meaning?.partOfSpeech || ""})\n\n${def?.definition || "Definition nahi mili."}` +
                    (def?.example ? `\n\n_Example: ${def.example}_` : "");
                await sock.sendMessage(from, { text }, { quoted: msg });
            } catch {
                await sock.sendMessage(from, { text: `❌ "${word}" ka meaning nahi mila.` }, { quoted: msg });
            }
        },
    },
    {
        name: "toimg",
        aliases: ["take"],
        description: "Sticker ko wapas image mein convert karein (sticker pe reply karein)",
        async execute(sock, { from, msg }) {
            const quoted = msg.message.extendedTextMessage?.contextInfo?.quotedMessage;
            const targetMsg = quoted ? { message: quoted, key: msg.key } : msg;
            if (!targetMsg.message?.stickerMessage) return sock.sendMessage(from, { text: "❌ Kisi sticker pe reply karein *.toimg* ke sath." });
            try {
                const buffer = await downloadMediaMessage(targetMsg, "buffer", {});
                await sock.sendMessage(from, { image: buffer, caption: "✅ Converted!" }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ Convert nahi ho saka: ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "statusdl",
        aliases: ["savestatus"],
        description: "Kisi forward hui status ko save karein — us message pe reply karein",
        async execute(sock, { from, msg }) {
            const quoted = msg.message.extendedTextMessage?.contextInfo?.quotedMessage;
            if (!quoted) return sock.sendMessage(from, { text: "❓ Status wale message pe reply karein *.statusdl* ke sath." });
            const targetMsg = { message: quoted, key: msg.key };
            try {
                const buffer = await downloadMediaMessage(targetMsg, "buffer", {});
                if (quoted.imageMessage) {
                    await sock.sendMessage(from, { image: buffer, caption: "✅ Status saved!" }, { quoted: msg });
                } else if (quoted.videoMessage) {
                    await sock.sendMessage(from, { video: buffer, caption: "✅ Status saved!" }, { quoted: msg });
                } else {
                    await sock.sendMessage(from, { text: "❌ Ye media type support nahi hoti." }, { quoted: msg });
                }
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ Save nahi ho saka: ${err.message}` }, { quoted: msg });
            }
        },
    },

    // ============================================
    // Social media downloaders (best-effort — please test these live;
    // third-party download APIs occasionally change their response format)
    // ============================================
    {
        name: "instagram",
        aliases: ["ig", "insta"],
        description: "Instagram reel/post download karein. Usage: .instagram <link>",
        async execute(sock, { from, args, msg, config }) {
            const url = args[0];
            if (!url || !url.includes("instagram.com")) return sock.sendMessage(from, { text: "❌ Valid Instagram link dein." });
            try {
                await genericVideoDownload(sock, { from, msg, url, label: "Instagram", emoji: "📸" });
            } catch (err) {
                console.log("❌ Instagram download error:", err.message);
                if (isOwner(msg, config)) {
                    await sock.sendMessage(from, { text: `❌ Failed: ${err.message}` }, { quoted: msg });
                } else {
                    await sock.sendMessage(from, { text: "❌ Ye download nahi ho saka (post private ho sakta hai ya login chahiye). Public reel/post ka link try karein." }, { quoted: msg });
                }
            }
        },
    },
    {
        name: "facebook",
        aliases: ["fb"],
        description: "Facebook video download karein. Usage: .facebook <link>",
        async execute(sock, { from, args, msg, config }) {
            const url = args[0];
            if (!url || (!url.includes("facebook.com") && !url.includes("fb.watch"))) return sock.sendMessage(from, { text: "❌ Valid Facebook link dein." });
            try {
                await genericVideoDownload(sock, { from, msg, url, label: "Facebook", emoji: "📘" });
            } catch (err) {
                console.log("❌ Facebook download error:", err.message);
                if (isOwner(msg, config)) {
                    await sock.sendMessage(from, { text: `❌ Failed: ${err.message}` }, { quoted: msg });
                } else {
                    await sock.sendMessage(from, { text: "❌ Ye download nahi ho saka. Public video ka link try karein." }, { quoted: msg });
                }
            }
        },
    },
    {
        name: "twitter",
        aliases: ["x"],
        description: "Twitter/X video download karein. Usage: .twitter <link>",
        async execute(sock, { from, args, msg, config }) {
            const url = args[0];
            if (!url || (!url.includes("twitter.com") && !url.includes("x.com"))) return sock.sendMessage(from, { text: "❌ Valid Twitter/X link dein." });
            try {
                await genericVideoDownload(sock, { from, msg, url, label: "Twitter/X", emoji: "🐦" });
            } catch (err) {
                console.log("❌ Twitter download error:", err.message);
                if (isOwner(msg, config)) {
                    await sock.sendMessage(from, { text: `❌ Failed: ${err.message}` }, { quoted: msg });
                } else {
                    await sock.sendMessage(from, { text: "❌ Ye download nahi ho saka. Public tweet video ka link try karein." }, { quoted: msg });
                }
            }
        },
    },

    // ============================================
    // Informative (news-based, no AI tokens spent)
    // ============================================
    {
        name: "cricket",
        aliases: ["score"],
        description: "Latest cricket score/news",
        async execute(sock, { from, args, msg }) {
            const query = args.join(" ").trim() || "Pakistan cricket score";
            try {
                const res = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-PK&gl=PK&ceid=PK:en`);
                const xml = await res.text();
                const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 5);
                if (items.length === 0) return sock.sendMessage(from, { text: "❌ Koi score/news nahi mili." }, { quoted: msg });
                const decode = (s) => (s || "").replace(/<!\[CDATA\[/g, "").replace(/\]\]>/g, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
                const lines = items.map((m) => `🏏 ${decode(m[1].match(/<title>(.*?)<\/title>/)?.[1] || "")}`);
                await sock.sendMessage(from, { text: `🏏 *Cricket Updates*\n\n${lines.join("\n\n")}` }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "petrol",
        aliases: ["fuelprice"],
        description: "Pakistan mein aaj ki petrol/diesel price news",
        async execute(sock, { from, msg }) {
            try {
                const res = await fetch(`https://news.google.com/rss/search?q=petrol+price+pakistan&hl=en-PK&gl=PK&ceid=PK:en`);
                const xml = await res.text();
                const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 4);
                const decode = (s) => (s || "").replace(/<!\[CDATA\[/g, "").replace(/\]\]>/g, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
                const lines = items.map((m) => `⛽ ${decode(m[1].match(/<title>(.*?)<\/title>/)?.[1] || "")}`);
                await sock.sendMessage(from, { text: `⛽ *Petrol Price Updates*\n\n${lines.join("\n\n") || "Nahi mili."}\n\n_(Ye news headlines hain — exact rate confirm kar lein.)_` }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "gold",
        aliases: ["goldrate"],
        description: "Pakistan mein aaj ka gold rate news",
        async execute(sock, { from, msg }) {
            try {
                const res = await fetch(`https://news.google.com/rss/search?q=gold+rate+pakistan+today&hl=en-PK&gl=PK&ceid=PK:en`);
                const xml = await res.text();
                const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 4);
                const decode = (s) => (s || "").replace(/<!\[CDATA\[/g, "").replace(/\]\]>/g, "").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
                const lines = items.map((m) => `🪙 ${decode(m[1].match(/<title>(.*?)<\/title>/)?.[1] || "")}`);
                await sock.sendMessage(from, { text: `🪙 *Gold Rate Updates*\n\n${lines.join("\n\n") || "Nahi mila."}\n\n_(Ye news headlines hain — exact rate confirm kar lein.)_` }, { quoted: msg });
            } catch (err) {
                await sock.sendMessage(from, { text: `❌ ${err.message}` }, { quoted: msg });
            }
        },
    },
    {
        name: "makepdf",
        aliases: ["newpdf", "createpdf", "pdfbanao"],
        description: "Kisi bhi topic ka naya PDF banata hai. Usage: .makepdf <topic>",
        async execute(sock, { from, args, msg, config }) {
            const topic = args.join(" ").trim();
            if (!topic) {
                await sock.sendMessage(from, { text: "❓ Kis topic ka PDF banana hai? Example: *.makepdf Pakistan ki history*" }, { quoted: msg });
                return;
            }
            await makePdfFromTopic(sock, { from, msg, config, topic });
        },
    },
    {
        name: "slides",
        aliases: ["ppt", "presentation", "slide"],
        description: "Kisi bhi topic ki PowerPoint slides (.pptx) banata hai. Usage: .slides <topic>",
        async execute(sock, { from, args, msg, config }) {
            const topic = args.join(" ").trim();
            if (!topic) {
                await sock.sendMessage(from, { text: "❓ Kis topic ki slides banani hain? Example: *.slides Artificial Intelligence*" }, { quoted: msg });
                return;
            }
            await makeSlidesFromTopic(sock, { from, msg, config, topic });
        },
    },
    {
        name: "word",
        aliases: ["docx", "makeword"],
        description: "Kisi bhi topic ki Microsoft Word file (.docx) banata hai. Usage: .word <topic>",
        async execute(sock, { from, args, msg, config }) {
            const topic = args.join(" ").trim();
            if (!topic) {
                await sock.sendMessage(from, { text: "❓ Kis topic ki Word file banani hai? Example: *.word Pakistan ki history*" }, { quoted: msg });
                return;
            }
            await makeWordFromTopic(sock, { from, msg, config, topic });
        },
    },
    {
        name: "convert",
        aliases: ["conv", "toformat"],
        description: "PDF/Word/PPT/TXT ko doosri format mein convert karta hai. Document reply karein ya caption mein likhein: .convert word | pdf | ppt | txt",
        async execute(sock, { from, args, msg, config }) {
            const target = args.join(" ").trim() || (msg.message?.documentMessage?.caption || "");
            await convertDocumentFlow(sock, { from, msg, config, target });
        },
    },
    {
        name: "learn",
        aliases: ["teach", "seekh"],
        description: "Bot ko koi baat/rule sikhayein jo wo aage yaad rakhe. Usage: .learn <baat> (owner ki note sab ke liye, baqi ki apne liye)",
        async execute(sock, { from, args, msg, config }) {
            const note = args.join(" ").trim();
            if (!note) {
                await sock.sendMessage(from, { text: "🧠 Bot ko kya sikhana hai? Example: *.learn hamesha jawab chhota aur Roman Urdu mein dena*" }, { quoted: msg });
                return;
            }
            const owner = isOwner(msg, config);
            const ok = memory.learnNote(from, note, owner);
            if (ok) {
                const stats = memory.getLearnedStats();
                await sock.sendMessage(from, {
                    text: `🧠 Sikh liya! ${owner ? "(sab users ke liye)" : "(sirf aapke liye)"}\n📌 "${note.slice(0, 200)}"\n📊 Total lessons: ${stats.lessons} personal + ${stats.global} global`,
                }, { quoted: msg });
            } else {
                await sock.sendMessage(from, { text: "ℹ️ Ye baat pehle se sikhi hui hai." }, { quoted: msg });
            }
        },
    },
];

// Fallback: never let a command vanish from the menu if it wasn't categorised.
{
    const listed = new Set(Object.values(MENU_CATEGORIES).flat());
    const leftover = allCommands.map((c) => c.name).filter((n) => !listed.has(n));
    if (leftover.length) MENU_CATEGORIES["📦 MORE"] = leftover;
}

module.exports = allCommands;
module.exports.pendingYt = new Map();
module.exports.pendingYtChoice = new Map();
module.exports.pendingPdfChoice = new Map();
module.exports.fetchArchivePdf = fetchArchivePdf;
module.exports.pendingImage = new Map();
module.exports.downloadYt = downloadYt;
module.exports.isOwner = isOwner;
module.exports.synthesizeSpeech = synthesizeSpeech;
module.exports.startYtFlow = startYtFlow;
module.exports.searchYoutubeTop5 = searchYoutubeTop5;
module.exports.generateAndSendImage = generateAndSendImage;
module.exports.fetchOrGenerateImage = fetchOrGenerateImage;
module.exports.webSearch = webSearch;
module.exports.buildSystemPrompt = buildSystemPrompt;
module.exports.getPakistanDateTimeString = getPakistanDateTimeString;
module.exports.chatWithTools = chatWithTools;
module.exports.AI_TOOLS = AI_TOOLS;
module.exports.runAiTool = runAiTool;
module.exports.MENU_CATEGORIES = MENU_CATEGORIES;
module.exports.sanitizeAiText = sanitizeAiText;
module.exports.extractPdfText = extractPdfText;
module.exports.makePdfFromTopic = makePdfFromTopic;
module.exports.makeSlidesFromTopic = makeSlidesFromTopic;
module.exports.makeWordFromTopic = makeWordFromTopic;
module.exports.convertDocumentFlow = convertDocumentFlow;
module.exports.parseConvertTarget = parseConvertTarget;
