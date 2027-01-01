// ============================================
// Tasmee-Ai-Bot - Main File
// Auto-loads all commands from /commands folder
// To add a new command: just drop a new .js file in /commands
// ============================================

const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    downloadMediaMessage,
} = require("@whiskeysockets/baileys");

const { Boom } = require("@hapi/boom");
const readline = require("readline");
const pino = require("pino");
const fs = require("fs");
const path = require("path");
const os = require("os");

const config = require("./config");
const memory = require("./lib/memory");
const groq = require("./lib/groq");
const binaries = require("./lib/binaries");

// Boot-time diagnostic for the voice-reply engine: runs one real Urdu-script
// synthesis through Edge neural TTS -> ffmpeg opus so the runtime logs show
// whether voice replies can be produced on this host (and which engine won).
async function runTtsSelfTest() {
    const t0 = Date.now();
    try {
        const tts = require("./lib/tts");
        const buf = await tts.synthesizeSpeech("السلام علیکم، یہ آواز کا ٹیسٹ ہے۔");
        console.log(`🎙️ TTS selftest | OK | bytes=${buf.length} | mime=${buf.mimetype} | ms=${Date.now() - t0}`);
    } catch (err) {
        console.log(`🎙️ TTS selftest | FAIL | ${String(err && err.message || err).slice(0, 300)} | ms=${Date.now() - t0}`);
    }
}

// Boot-time diagnostic (runs once after WhatsApp connects): verifies yt-dlp
// (with the TMPDIR redirect for noexec hosts) and the pure-HTTP YouTube
// search, logging the outcome so failures are visible in runtime logs.
async function runYtSelfTest() {
    try {
        const youtube = require("./lib/youtube");
        console.log(`🧪 YT selftest | tmpdir=${binaries.getExecTmpDir()} | platform=${process.platform}`);
        const yt = await binaries.ensureYtDlp();
        console.log("🧪 YT selftest | yt-dlp:", yt ? `${yt.command} ${yt.args.join(" ")}` : "UNAVAILABLE");
        // Real downloads pass --cookies when cookies.txt exists (see
        // buildYtdlpArgs in commands.js). Mirror that here so the selftest
        // tells the truth about cookie-based downloads.
        const ckPath = config.COOKIES_PATH || path.join(__dirname, "cookies.txt");
        let ckOk = false;
        try { ckOk = fs.existsSync(ckPath) && fs.statSync(ckPath).size > 0; } catch {}
        console.log("🧪 YT selftest | cookies.txt:", ckOk ? `present (${fs.statSync(ckPath).size} bytes)` : "missing");
        const cArgs = yt && ckOk ? [...yt.args, "--cookies", ckPath] : (yt ? yt.args : []);
        if (yt) {
            const r = await binaries.runCheck(
                yt.command,
                [...cArgs, "--simulate", "--no-playlist", "--print", "%(title)s | %(format_id)s", "https://www.youtube.com/watch?v=y3RhoAQXJ8I"],
                45000
            );
            console.log("🧪 YT selftest | yt-dlp simulate:", r.ok ? `OK ${r.out.trim().slice(0, 120)}` : `FAIL ${String(r.detail).slice(0, 300)}`);
            if (!r.ok) {
                const wlines = String(r.err || "").split("\n").filter((l) => /WARNING|ERROR|jsc|pot/i.test(l)).slice(0, 8).join(" || ");
                console.log("🧪 YT selftest | simulate warn:", wlines.slice(0, 900));
            }
            // Datacenter IPs: YouTube wants a PO token for most clients. Ask
            // yt-dlp to also list formats that have no PO token attached.
            const rp = await binaries.runCheck(
                yt.command,
                [...cArgs, "--simulate", "--no-playlist", "--extractor-args", "youtube:player_client=web;formats=missing_pot", "--print", "%(title)s | %(format_id)s", "https://www.youtube.com/watch?v=y3RhoAQXJ8I"],
                45000
            );
            console.log("🧪 YT selftest | missing_pot simulate:", rp.ok ? `OK ${rp.out.trim().slice(0, 120)}` : `FAIL ${String(rp.detail).replace(/\s+/g, " ").slice(-300)}`);
            // Diagnostic: which video formats did YouTube actually hand out?
            const rf = await binaries.runCheck(
                yt.command,
                [...cArgs, "--no-playlist", "--no-warnings", "--extractor-args", "youtube:player_client=web", "-F", "https://www.youtube.com/watch?v=y3RhoAQXJ8I"],
                45000
            );
            const fmtLines = String(rf.out || "").split("\n").filter((l) => /^\s*\d+\s+\S+/.test(l)).slice(0, 6).join(" ; ");
            console.log("🧪 YT selftest | web formats:", rf.ok ? `${fmtLines.slice(0, 400) || "(none listed)"}` : `FAIL ${String(rf.detail).replace(/\s+/g, " ").slice(-200)}`);
        }
        try {
            const t0 = Date.now();
            const res = await youtube.searchYouTube("moonrise", 1);
            console.log(`🧪 YT selftest | http search: OK ${res.length} in ${Date.now() - t0}ms -> ${String(res[0]?.title || "").slice(0, 60)}`);
        } catch (e) {
            console.log("🧪 YT selftest | http search FAIL:", e.message);
        }
        // Which yt-dlp player clients pass YouTube's bot check from THIS server IP?
        if (yt) {
            const clients = ["tv", "web", "android", "ios"];
            for (const pc of clients) {
                const r = await binaries.runCheck(
                    yt.command,
                    [...cArgs, "--simulate", "--no-warnings", "--no-playlist", "--extractor-args", `youtube:player_client=${pc}`, "--print", "%(title)s | %(format_id)s", "https://www.youtube.com/watch?v=y3RhoAQXJ8I"],
                    30000
                );
                console.log(`🧪 YT selftest | client ${pc}:`, r.ok ? `OK ${r.out.trim().slice(0, 80)}` : `FAIL ${String(r.detail).replace(/\s+/g, " ").slice(-140)}`);
            }
        }
        // Real end-to-end download through "tv" (the only client that returned
        // usable formats with cookies in the 19:04Z runtime log) — proves
        // whether audio download + ffmpeg extraction works on this host.
        if (yt) {
            const stDir = binaries.getExecTmpDir();
            const stOut = path.join(stDir, "selftest_yt.%(ext)s");
            // Same --ffmpeg-location the real download path passes: npm skips
            // the installer's postinstall chmod on Hostinger, getFfmpegPath()
            // re-chmods it before handing the dir to yt-dlp.
            const ff = binaries.getFfmpegPath();
            const ffArgs = ff && ff !== "ffmpeg" ? ["--ffmpeg-location", path.dirname(ff)] : [];
            console.log("🧪 YT selftest | ffmpeg:", ff || "NOT FOUND");
            const r = await binaries.runCheck(
                yt.command,
                [...cArgs, ...ffArgs, "--no-playlist", "--no-warnings", "--extractor-args", "youtube:player_client=tv", "-f", "bestaudio/best", "-x", "--audio-format", "mp3", "--audio-quality", "0", "-o", stOut, "https://www.youtube.com/watch?v=y3RhoAQXJ8I"],
                150000
            );
            let got = "";
            try {
                got = fs.readdirSync(stDir).filter((f) => f.startsWith("selftest_yt")).map((f) => `${f}:${fs.statSync(path.join(stDir, f)).size}`).join(",");
            } catch {}
            console.log("🧪 YT selftest | cookies tv real download:", r.ok ? `OK ${got}` : `FAIL ${String(r.detail).replace(/\s+/g, " ").slice(-220)}`);
            try {
                for (const f of fs.readdirSync(stDir)) if (f.startsWith("selftest_yt")) fs.unlinkSync(path.join(stDir, f));
            } catch {}
        }
        try {
            const t0 = Date.now();
            const s = await youtube.resolveStreams("y3RhoAQXJ8I");
            console.log(`🧪 YT selftest | http resolve: OK via ${s.source} in ${Date.now() - t0}ms | audio=${!!s.audio} video=${!!s.video} vo=${!!s.videoOnly}`);
        } catch (e) {
            console.log("🧪 YT selftest | http resolve FAIL:", e.message);
        }
    } catch (e) {
        console.log("🧪 YT selftest error:", e.message);
    }
}

// ============================================
// Crash-safety net. Without this, a single unhandled promise rejection
// anywhere (even deep inside a dependency, not our own code) kills the
// whole Node process — PM2 then restarts it, which can interrupt an
// in-progress write to the session/ auth files and corrupt them. That
// corruption is what actually causes real "Bad MAC" / session errors
// later on, not just noise from them. This makes sure the process only
// ever dies on purpose, never by accident.
// ============================================
process.on("unhandledRejection", (reason) => {
    console.log("⚠️ Unhandled promise rejection (ignored, bot keeps running):", reason?.message || reason);
});
process.on("uncaughtException", (err) => {
    console.log("⚠️ Uncaught exception (ignored, bot keeps running):", err?.message || err);
});

// ============================================
// libsignal (the low-level crypto lib Baileys uses under the hood) logs
// "Session error: Bad MAC" straight to the console itself, bypassing the
// pino logger we pass to makeWASocket (set to "silent" below) entirely —
// so it can't be turned off through Baileys' own options.
//
// This specific error is normal, expected noise in any Baileys bot: it
// fires whenever an incoming message's encryption session is out of sync
// (missed messages while offline, sender reinstalled WhatsApp, a big
// group's key state drifting, etc.), and Baileys/libsignal recover from
// it automatically by requesting a fresh prekey bundle — that's what the
// "Closing open session in favor of incoming prekey bundle" line means.
// It does NOT mean the bot crashed or that messages stopped working.
//
// We only filter this one known-benign pattern so it stops drowning out
// real errors in `pm2 logs --err` — everything else still prints as-is.
// ============================================
const NOISY_LIBSIGNAL_PATTERNS = [/^Session error:Error: Bad MAC/, /^Failed to decrypt message with any known session/];
const originalConsoleLog = console.log;
const originalConsoleError = console.error;
const filterNoisyLog = (original) => (...args) => {
    const first = typeof args[0] === "string" ? args[0] : "";
    if (NOISY_LIBSIGNAL_PATTERNS.some((re) => re.test(first))) return;
    original(...args);
};
console.log = filterNoisyLog(originalConsoleLog);
console.error = filterNoisyLog(originalConsoleError);

const SESSION_FOLDER = "./session";
const PREFIX = config.PREFIX || ".";

// Personal number to hand out when someone urgently needs to reach the
// owner directly (not through the bot). Used by the "urgent contact"
// keyword check below.
const OWNER_PERSONAL_NUMBER = "03423899407";
const OWNER_PERSONAL_NAME = "Tasmee ul Hasnain";

// Matches messages (Roman Urdu + English) where the user is either asking
// urgently to reach the owner, OR directly asking for the owner's
// name/number, e.g. "tasmee se baat karni hai", "zaroori baat", "urgent",
// "owner ka number do", "tasmee ka naam kya hai".
const URGENT_CONTACT_REGEX =
    /\b(urgent|emergency)\b|\btalk\s*to\s*(the\s*)?(owner|tasmee)\b|\bcontact\s*(the\s*)?(owner|tasmee)\b|\breal\s*person\b|tasmee\s*se\s*baat|zaroor[ia]\s*(baat|kaam)|lazmi\s*baat|owner\s*se\s*baat|tasmee\s*se\s*contact|(owner|tasmee)('?s)?\s*(ka|ki)?\s*(number|naam|name)|please.*\bnumber\b|\bnumber\b.*please/i

// ============================================
// Type-based command react (always ON)
// Maps a command's canonical name -> emoji to react with.
// Uses command.name (not the alias typed by the user), so
// .ai (and its alias .ask) map to the same "ai" entry.
// Add more entries here any time you add a new command.
// ============================================
const TYPE_REACT_MAP = {
    ai: "🤖",
    yt: "🎵",
    tiktok: "🎬",
    sticker: "🖼️",
    tts: "🗣️",
    help: "📜",
    image: "🎨",
    weather: "🌦️",
    news: "📰",
    pinterest: "📌",
    search: "🔎",
};
const DEFAULT_COMMAND_REACT = "✅"; // used for commands not listed above

// In-memory store for antidelete feature (keeps last 500 messages)
const messageStore = new Map();
// Per-sender cooldown for AI auto-chat replies — stops one chatty user/group
// from burning the whole day's AgentRouter token budget by themselves.
const aiCooldown = new Map();
const AI_COOLDOWN_MS = 8000;

// ============================================
// Session backup — every few hours, copy the live `session` folder into
// `session_backups/<timestamp>/`, keeping only the last 5. If the live
// session ever gets corrupted, one of these can be copied back over
// `session/` as a recovery attempt instead of always needing a full re-scan.
// ============================================
const SESSION_DIR = path.join(__dirname, "session");
const SESSION_BACKUP_ROOT = path.join(__dirname, "session_backups");
const SESSION_BACKUP_INTERVAL_MS = 6 * 60 * 60 * 1000; // every 6 hours
const SESSION_BACKUPS_TO_KEEP = 5;

function backupSession() {
    try {
        if (!fs.existsSync(SESSION_DIR)) return;
        if (!fs.existsSync(SESSION_BACKUP_ROOT)) fs.mkdirSync(SESSION_BACKUP_ROOT, { recursive: true });

        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const dest = path.join(SESSION_BACKUP_ROOT, stamp);
        fs.cpSync(SESSION_DIR, dest, { recursive: true });

        const backups = fs.readdirSync(SESSION_BACKUP_ROOT).sort();
        while (backups.length > SESSION_BACKUPS_TO_KEEP) {
            const oldest = backups.shift();
            fs.rmSync(path.join(SESSION_BACKUP_ROOT, oldest), { recursive: true, force: true });
        }
        console.log(`💾 Session backed up (${stamp})`);
    } catch (err) {
        console.log("⚠️ Session backup failed:", err.message);
    }
}
function rememberMessage(key, content) {
    messageStore.set(key, content);
    if (messageStore.size > 500) {
        const oldestKey = messageStore.keys().next().value;
        messageStore.delete(oldestKey);
    }
}

// ============================================
// Natural-language intent detection (no "." prefix needed)
// Lets people just ask normally — "mujhe ek gana chahiye" or
// "voice note bana do" — and the bot ACTUALLY runs the real
// download / TTS command instead of just talking about it.
// Each is a simple two-step ask -> act flow, mirroring how a
// person would naturally ask a follow-up question.
// ============================================
const pendingSongRequest = new Map(); // from -> timestamp
const pendingTTSRequest = new Map(); // from -> timestamp
const pendingDocRequest = new Map(); // from -> { kind: "pdf"|"slides", ts }

// How much of a document's extracted text goes to the model in one go.
// ~24k chars ≈ 6-7k tokens: a whole report/chapter fits, with room left for
// the system prompt and chat history inside the model's context window.
const DOC_READ_MAX_CHARS = 24000;
const QUOTED_DOC_MAX_CHARS = 12000;
const PENDING_INTENT_TTL = 2 * 60 * 1000; // 2 minutes

function setPending(map, id) {
    map.set(id, Date.now());
    setTimeout(() => {
        const ts = map.get(id);
        if (ts && Date.now() - ts >= PENDING_INTENT_TTL) map.delete(id);
    }, PENDING_INTENT_TTL);
}

function consumePending(map, id) {
    const ts = map.get(id);
    if (!ts) return false;
    map.delete(id);
    if (Date.now() - ts > PENDING_INTENT_TTL) return false;
    return true;
}

const DOWNLOAD_TOPIC_REGEX = /\b(song|gana|gaana|track|music|video)\b/i;
const WANT_REGEX = /\b(chahiye|chaiye|chahye|chahiy|do|bhejo|send|download|dedo|kardo)\b/i;
function isDownloadRequest(text) {
    return DOWNLOAD_TOPIC_REGEX.test(text) && WANT_REGEX.test(text);
}

// If a natural-language download request already includes the actual
// song/video name in the same message (e.g. "song download moonrise",
// "moonrise gana bhej do"), strip out the trigger/filler words and use
// whatever's left as the search query directly — instead of asking
// "which song?" again when the user already told us.
const DOWNLOAD_FILLER_WORDS_REGEX =
    /\b(song|gana|gaana|track|music|video|chahiye|chaiye|chahye|chahiy|do|bhejo|send|download|dedo|kardo|krdo|krado|karo|kro|karain|karain|kar|koi|please|plz|mujhe|muje|ek|ka|ki|ke|se|mein|mai)\b/gi;
function extractDownloadQuery(text) {
    return text
        .replace(DOWNLOAD_FILLER_WORDS_REGEX, " ")
        .replace(/[.]{2,}/g, " ") // trailing "..." ellipsis some people type
        .replace(/\s+/g, " ")
        .trim();
}

const TTS_TOPIC_REGEX = /\bvoice\s*note\b|\bawaaz\s*mein\b|\bbol\s*kar\s*sunao\b|\bpadh\s*kar\s*sunao\b/i;
const TTS_ACTION_REGEX = /\b(bana|bnao|bnado|bna|karo|kardo|bhejo|chahiye|chaiye)\b/i;
function isTtsRequest(text) {
    return TTS_TOPIC_REGEX.test(text) && TTS_ACTION_REGEX.test(text);
}

const IMAGE_TOPIC_REGEX = /\b(image|img|photo|pic|picture|tasveer|wallpaper)\b/i;
const IMAGE_ACTION_REGEX = /\b(bana|bnao|bnado|bna|banado|generate|create|chahiye|chaiye|do|bhejo|dedo)\b/i;
function isImageRequest(text) {
    return IMAGE_TOPIC_REGEX.test(text) && IMAGE_ACTION_REGEX.test(text);
}

// Words that only carry the "make me an image" intent, not the subject.
const IMAGE_FILLER_WORDS = new Set([
    "image", "img", "photo", "pic", "picture", "tasveer", "wallpaper", "bana", "bnao", "bnado", "bna",
    "banado", "banao", "bnana", "banwana", "generate", "create", "chahiye", "chaiye", "chahye", "do", "bhejo",
    "bhej", "dedo", "de", "dijiye", "den", "dein", "please", "plz", "pls", "mujhe", "mjhe", "muje", "mujhay",
    "mera", "meri", "mere", "mujhy", "ek", "aik", "ik", "ka", "ki", "ke", "ko", "k", "liye", "ai", "se",
    "kar", "karo", "kro", "krdo", "kardo", "aur", "send", "me", "for", "of", "a", "an", "the", "koi", "kuch",
    "zara", "na", "draw", "make", "want", "need", "i", "to", "si", "sa", "wala", "wali", "wale", "jaisi",
    "jaisa", "jaise", "ye", "yeh", "hai", "hain", "hoon", "hun", "ho", "raha", "rahi", "rha", "rhi", "abhi",
]);
// Roman-Urdu subjects -> English, so the regex fallback still searches for
// something meaningful ("larki ki pic" -> "girl", not "larki").
const IMAGE_SUBJECT_MAP = {
    larki: "girl", larkiyan: "girls", larka: "boy", larke: "boys", baccha: "child", bacche: "children",
    billi: "cat", billiyan: "cats", kutta: "dog", kutte: "dogs", janwar: "animals", phool: "flowers",
    phoolon: "flowers", gari: "car", gaari: "car", bike: "motorcycle", pahad: "mountains",
    paharon: "mountains", samundar: "ocean", darya: "river", chand: "moon", suraj: "sun", sitara: "star",
    sitare: "stars", aasman: "sky", barish: "rain", barf: "snow", ghar: "house", sheher: "city",
    gaon: "village", bazaar: "market", khana: "food", chai: "tea", cake: "cake", ghori: "horse",
    sher: "lion", hathi: "elephant", mor: "peacock", titli: "butterfly", machli: "fish", parinda: "bird",
    parinday: "birds", eid: "Eid", ramzan: "Ramadan", jashn: "celebration", shaadi: "wedding",
};
// Pulls the subject out of "mujhe cat ki image bana do" -> "cat". Empty when
// the message is only the request with no subject, so we ask a follow-up.
function extractImagePrompt(text) {
    const words = String(text || "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .split(/\s+/)
        .filter(Boolean);
    const kept = words.filter((w) => !IMAGE_FILLER_WORDS.has(w) && w.length > 1);
    return kept.map((w) => IMAGE_SUBJECT_MAP[w] || w).join(" ").trim();
}

// Turns a natural image request ("Mjhe ik new year wali picture bna k do",
// "Larki ki pic bna k do") into ONE short English search/generation prompt
// using the model itself — the same way a frontier model would rewrite it.
// Falls back to the cleaned regex subject if the model call fails.
async function buildImagePrompt(text) {
    const fallback = extractImagePrompt(text);
    try {
        const data = await groq.groqChatWithFallback({
            model: config.DEEPSEEK_MODEL || "deepseek-v4.1-flash",
            reasoning_effort: "low",
            messages: [
                {
                    role: "system",
                    content:
                        "You rewrite a WhatsApp image request into ONE short English image prompt (max 14 words) for a photo search / image generator. " +
                        "Keep the exact subject, setting, mood and any details the user asked for. Never add people the user did not ask for. " +
                        "Output ONLY the prompt text — no quotes, no labels, no explanation.",
                },
                { role: "user", content: String(text || "") },
            ],
        });
        const p = String(data?.choices?.[0]?.message?.content || "")
            .replace(/[\r\n]+/g, " ")
            .replace(/^[\s"'`*]+|[\s"'`*]+$/g, "")
            .trim()
            .slice(0, 160);
        if (p.length >= 3 && /[a-zA-Z]/.test(p)) return p;
    } catch (err) {
        console.log("Image prompt rewrite failed, using regex subject:", err.message);
    }
    return fallback;
}

const WEATHER_TOPIC_REGEX = /\b(mausam|weather|temperature)\b/i;
const WEATHER_QUESTION_REGEX = /\b(kaisa|kesa|kya|how|what|batao|btao|btio)\b/i;
function isWeatherRequest(text) {
    return WEATHER_TOPIC_REGEX.test(text) && WEATHER_QUESTION_REGEX.test(text);
}

// Natural-language "menu" asks — no dot prefix needed. "menu", "menu bhejo",
// "commands batao", "kya kya kar sakte ho", "what can you do" etc. all fire
// the real .menu command so the sender gets the same full list.
const MENU_WORD_REGEX =
    /^(?:please\s+|plz\s+|bro\s+|bhai\s+|yaar\s+)?(?:menu|help|commands?|command\s*list)(?:\s+(?:bhejo|bhej\s*do|dikhao|dikha\s*do|show|send|batao|btao|do|kro|karo))?[\s.!?]*$/i;
const MENU_CAPABILITY_REGEX =
    /\b(kya\s*kya\s*kar\s*sakte|kya\s*kar\s*sakte\s*ho|kya\s*kya\s*hai|tumhare\s+paas\s+kya\s+kya|kaunse\s+commands|konsi\s+commands|list\s+of\s+commands|what\s+can\s+you\s+do|what\s+are\s+your\s+commands)\b/i;
function isMenuRequest(text) {
    const t = String(text || "").trim();
    return MENU_WORD_REGEX.test(t) || MENU_CAPABILITY_REGEX.test(t);
}

// ============================================
// Natural "pdf bana do" / "slides bhej do" / "ppt chahiye" intent.
// Returns { kind, topic } or null. Topic may be "" when the user only said
// "pdf bhejo" — caller then asks for the topic (pendingDocRequest).
// ============================================
const DOC_HOWTO_REGEX = /\b(kaise|kese|how\s+to|how\s+do|kya\s+hai|what\s+is|kia\s+hai|banta|banti|banate|banana\s+seekh)\b/i;
const DOC_SLIDES_REGEX = /\b(slides?|slide|ppt|pptx|powerpoint|power\s*point|presentation)\b/i;
const DOC_WORD_REGEX = /\b(word|docx|ms\s*word|word\s*file|word\s*document)\b/i;
const DOC_PDF_REGEX = /\b(pdf|makepdf|document|dastavez)\b/i;
const DOC_WANT_REGEX = /\b(bana\s*do|banao|bana\s*kar|bana\s*ke|bana\s*de|bana|bhej\s*do|bhejo|bhej\s*de|bhej|send\s*do|send|chahiye|chahye|chaiye|likh\s*do|likho|likh|make|create|generate|de\s*do|dedo|kardo|kar\s*do)\b/i;
const DOC_TOPIC_FILLER_REGEX =
    /\b(mere\s*liye|mere\s*lie|mujhe|mujhay|muje|please|plz|pls|ek|aik|mera|meri|ek\s*aur|pdf|makepdf|document|dastavez|slides?|ppt|pptx|powerpoint|power\s*point|presentation|word|docx|ms\s*word|word\s*file|word\s*document|file|bana\s*do|banao|bana\s*kar|bana\s*ke|bana\s*de|bana|bhej\s*do|bhejo|bhej\s*de|bhej|send\s*do|send|chahiye|chahye|chaiye|likh\s*do|likho|likh|make|create|generate|de\s*do|dedo|kardo|kar\s*do|par|pe|per|ka|ki|ke|liye|ke\s*liye|on|about|topic)\b/gi;

function detectDocIntent(text) {
    const t = String(text || "").trim();
    if (!t || t.startsWith(PREFIX)) return null;
    if (DOC_HOWTO_REGEX.test(t)) return null; // "pdf kaise banate hain" is a question, not an order
    const isSlides = DOC_SLIDES_REGEX.test(t);
    const isWord = DOC_WORD_REGEX.test(t);
    const isPdf = DOC_PDF_REGEX.test(t);
    if (!isSlides && !isWord && !isPdf) return null;
    if (!DOC_WANT_REGEX.test(t)) return null;
    const kind = isSlides ? "slides" : isWord ? "word" : "pdf";
    const topic = t
        .replace(DOC_TOPIC_FILLER_REGEX, " ")
        .replace(/[.,!?;:]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    return { kind, topic };
}

// Natural "is pdf ko word mein convert karo" / "isko ppt bana do" — only
// fires when the message is about a document (direct attachment or reply)
// AND names a target format AND has a convert-style verb/preposition.
const CONVERT_VERB_REGEX =
    /\b(convert|conver|badal\s*do|badal\s*de|badlo|badal|tabdeel|change\s*karo|change|transform|turn|bana\s*do|banao|banado|kar\s*do|kardo|de\s*do|dedo|chahiye|chahye|bhej\s*do|bhejo)\b/i;
const CONVERT_TARGET_HINT = /\b(word|docx|pdf|ppt|pptx|powerpoint|slides?|presentation|txt|text)\b/i;

function detectConvertIntent(text, msg) {
    const t = String(text || "").trim();
    if (!t || t.startsWith(PREFIX)) return null;
    if (DOC_HOWTO_REGEX.test(t)) return null;
    const hasDoc =
        !!msg?.message?.documentMessage ||
        !!msg?.message?.extendedTextMessage?.contextInfo?.quotedMessage?.documentMessage;
    if (!hasDoc) return null;
    if (!CONVERT_VERB_REGEX.test(t) || !CONVERT_TARGET_HINT.test(t)) return null;
    return { target: t };
}

// ============================================
// Guard for the pending song/TTS/image "what exactly do you want?" follow-up
// flows below. Without this, ANY next message from the user — even an
// unrelated "ok thanks", a greeting, or a totally different request — was
// being blindly swallowed as if it were the song name / TTS text / image
// description, because consumePending() doesn't know what the reply text
// actually says. This checks for the obvious signs that the user has
// moved on to something else, so we can cancel the pending flow instead
// of misinterpreting their new message.
// ============================================
const CASUAL_FILLER_REGEX =
    /^(hi+|hello+|hey+|salam|assalam[o]?\s*alaikum|walaikum\s*(as)?salam|ok(ay)?|thik\s*hai|theek\s*hai|thanks|thank\s*you|shukriya|haan|han|nahi|nai|no+|yes|kya|kese\s*ho|kaisay\s*ho|kaise\s*ho|kya\s*haal\s*hai|acha|accha)[.!?\s]*$/i;

// A reply that DECLINES our own follow-up question ("no need", "forget
// it", "cancel"...) — must not be swallowed as if it were the actual song
// name / TTS text / image description, even when it also happens to allow
// trailing filler words like "song"/"gana" (e.g. "no need song" is someone
// declining, not naming a song called "no need song").
const DECLINE_REPLY_REGEX =
    /^(no\s*need|nevermind|never\s*mind|forget\s*it|cancel|skip|nahi\s*chahiye|nai\s*chahiye|nahi\s*chaiye|chodo|choro|rehne\s*do|kuch\s*nahi|bas)\b/i;

function looksLikeUnrelatedReply(text, prefix) {
    const trimmed = (text || "").trim();
    if (!trimmed) return true;
    return (
        trimmed.startsWith(prefix) || // they typed an actual command
        isWeatherRequest(trimmed) ||
        isImageRequest(trimmed) ||
        isTtsRequest(trimmed) ||
        isDownloadRequest(trimmed) || // a fresh "gana chahiye" isn't itself a song NAME
        URGENT_CONTACT_REGEX.test(trimmed) ||
        CASUAL_FILLER_REGEX.test(trimmed) ||
        DECLINE_REPLY_REGEX.test(trimmed)
    );
}

// ============================================
// Very lightweight language check for the few hardcoded follow-up prompts
// below ("which song?", "what text?", "what image?") — these fire directly
// from plain regex matches (no AI call), so they can't otherwise pick up
// on the user having said "talk in English" earlier. If the message has
// no Roman-Urdu marker words AND is plain ASCII, reply in English;
// otherwise default to Roman Urdu as before.
// ============================================
const ROMAN_URDU_MARKER_REGEX =
    /\b(hai|hy|hoon|hun|ho|kya|chahiye|chaiye|chahye|kar|karo|kardo|bhejo|dedo|mujhe|muje|nahi|nai|acha|accha|theek|thik|zaroor|wala|wali|mein|main|ka|ki|ke|se|aap|tum|kaisay|kaisa|kese|kesa|gana|gaana|tasveer|awaaz)\b/i;
function preferEnglishReply(text) {
    const trimmed = (text || "").trim();
    if (!trimmed) return false;
    const isPlainAscii = /^[\x00-\x7F]*$/.test(trimmed);
    return isPlainAscii && !ROMAN_URDU_MARKER_REGEX.test(trimmed);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const question = (text) => new Promise((resolve) => rl.question(text, resolve));

// Holds the live Baileys socket once created, so the HTTP routes below
// (used for browser-based pairing when there's no interactive terminal) can reach it.
let sockRef = null;
let latestQR = null;
let latestQRAt = 0; // ms timestamp of latestQR — the page shows how fresh the QR is

// Baileys 7.3.1 writes creds.me + creds.pairingCode the moment
// requestPairingCode() is called (socket.js), long before the phone ever
// enters the code. creds.registered is only flipped to true once pairing
// actually completes (messages-recv.js). A QR-linked session keeps
// registered=false but carries creds.me.id with no pairingCode. So:
//   registered            -> really linked (pairing-code path finished)
//   pairingCode pending   -> NOT linked, creds.me.id is provisional
//   me.id without code    -> linked via QR
function isCredsLinked(creds) {
    if (!creds) return false;
    if (creds.registered) return true;
    if (creds.pairingCode) return false;
    return Boolean(creds.me?.id);
}

// ============================================
// Reconnect guard — prevents the "reconnect storm" bug where a close
// event fires startBot() again with zero delay, spinning up a second
// socket on the SAME session while the first is still tearing down.
// WhatsApp then sees two clients on one session, treats it as a
// conflict, and kills both — which triggers another close, another
// startBot(), and so on, dozens of times per second. We fix this with:
//   1. isReconnecting flag — never allow two startBot() calls in flight.
//   2. Exponential backoff — wait longer after each consecutive failure,
//      reset back to the minimum once a connection stays open.
//   3. One backupSession interval total, not one added per reconnect.
// ============================================
let isReconnecting = false;
let reconnectAttempts = 0;
let backupIntervalHandle = null;
let reconnectTimer = null;
let qrLogged = false;
const RECONNECT_BASE_DELAY_MS = 3000; // 3s
const RECONNECT_MAX_DELAY_MS = 60000; // cap at 60s

// One pending reconnect timer at a time. Without this, a close event racing
// with a slow startBot() could stack two timers and open two sockets on the
// same session (WhatsApp "conflict" loop).
function scheduleReconnect(delay) {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startBot().catch((err) => console.log("❌ Reconnect failed:", err?.message || err));
    }, delay);
}

// ============================================
// Load all commands from commands.js
// ============================================
const commandList = require("./commands");
const commands = new Map();

for (const command of commandList) {
    if (!command.name || typeof command.execute !== "function") {
        console.log(`⚠️  Skipping a command — missing "name" or "execute" function.`);
        continue;
    }
    commands.set(command.name, command);
    if (Array.isArray(command.aliases)) {
        for (const alias of command.aliases) {
            commands.set(alias, command);
        }
    }
}

console.log(`✅ Loaded ${commandList.length} command(s), ${commands.size} total with aliases.`);

// ============================================
// Restore session from SESSION_ID env var (for server deployments like Hostinger VPS)
// If a SESSION_ID is provided and no local session/creds.json exists yet,
// decode it and write it into the session folder so useMultiFileAuthState
// picks it up automatically — no interactive pairing needed.
// ============================================
function restoreSessionFromEnv() {
    const credsPath = path.join(SESSION_FOLDER, "creds.json");
    if (fs.existsSync(credsPath)) return; // already have a session on disk

    const sessionId = config.SESSION_ID || process.env.SESSION_ID;
    if (!sessionId) return;

    try {
        if (!fs.existsSync(SESSION_FOLDER)) fs.mkdirSync(SESSION_FOLDER, { recursive: true });
        const decoded = Buffer.from(sessionId.trim(), "base64").toString("utf-8");
        JSON.parse(decoded); // validate it's proper JSON before writing
        fs.writeFileSync(credsPath, decoded);
        console.log("✅ Session restored from SESSION_ID.");
    } catch (err) {
        console.log("❌ Failed to restore session from SESSION_ID:", err.message);
    }
}

// YouTube cookies for yt-dlp, supplied through the YT_COOKIES env var
// (base64 of a Netscape cookies.txt export, or the raw text). Datacenter IPs
// get "Sign in to confirm you're not a bot" from YouTube; a logged-in
// account's cookies clear that check. Written once per start.
function materializeCookiesFromEnv() {
    const raw = (process.env.YT_COOKIES || "").trim();
    if (!raw) return;
    const dest = config.COOKIES_PATH || path.join(__dirname, "cookies.txt");
    try {
        let text = raw;
        if (!raw.includes("# Netscape") && !raw.includes(".youtube.com")) {
            text = Buffer.from(raw, "base64").toString("utf-8");
        }
        if (!text.includes("youtube.com")) {
            console.log("⚠️ YT_COOKIES set but no youtube.com cookie lines found — ignored.");
            return;
        }
        fs.writeFileSync(dest, text);
        console.log("🍪 YT_COOKIES loaded ->", dest);
    } catch (err) {
        console.log("❌ Failed to load YT_COOKIES:", err.message);
    }
}

// Cookie-Editor JSON export -> Netscape cookies.txt for yt-dlp. Only runs
// when no cookies.txt / YT_COOKIES is present, so dropping a cookies.json
// next to index.js is enough to authenticate YouTube downloads.
function materializeCookiesFromJson() {
    const dest = config.COOKIES_PATH || path.join(__dirname, "cookies.txt");
    try {
        if (fs.existsSync(dest) && fs.statSync(dest).size > 0) return;
        const src = path.join(__dirname, "cookies.json");
        if (!fs.existsSync(src)) return;
        const list = JSON.parse(fs.readFileSync(src, "utf-8"));
        if (!Array.isArray(list) || !list.length) return;
        const lines = ["# Netscape HTTP Cookie File", "# Generated from cookies.json for yt-dlp", ""];
        for (const c of list) {
            if (!c || !c.name || !c.domain) continue;
            const domain = String(c.domain);
            const includeSub = domain.startsWith(".") ? "TRUE" : "FALSE";
            const secure = c.secure ? "TRUE" : "FALSE";
            const expires = c.session ? 0 : Math.floor(Number(c.expirationDate) || 0);
            lines.push([domain, includeSub, c.path || "/", secure, expires, c.name, c.value == null ? "" : String(c.value)].join("\t"));
        }
        fs.writeFileSync(dest, lines.join("\n") + "\n");
        console.log(`🍪 cookies.json -> cookies.txt (${list.length} cookies)`);
    } catch (err) {
        console.log("❌ Failed to load cookies.json:", err.message);
    }
}

// ============================================
// Azaan reminder scheduler — checks every minute whether it's namaz time
// for any subscribed chat (.azaan on <city>) and sends a one-time reminder
// per prayer per day. Prayer times are cached per city per day so we don't
// hammer the Aladhan API every minute.
// ============================================
const islamicdbForAzaan = require("./lib/islamicdb");
const prayerTimesCache = new Map(); // "city|YYYY-MM-DD" -> timings object

function getPakistanDateKey() {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Karachi",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(new Date());
    const val = (type) => parts.find((p) => p.type === type)?.value;
    return `${val("year")}-${val("month")}-${val("day")}`;
}

async function getPrayerTimesCached(city) {
    const dateKey = getPakistanDateKey();
    const cacheKey = `${city.toLowerCase()}|${dateKey}`;
    if (prayerTimesCache.has(cacheKey)) return prayerTimesCache.get(cacheKey);
    try {
        const res = await fetch(`https://api.aladhan.com/v1/timingsByCity?city=${encodeURIComponent(city)}&country=Pakistan&method=1`);
        const data = await res.json();
        const t = data?.data?.timings || null;
        prayerTimesCache.set(cacheKey, t);
        return t;
    } catch {
        return null;
    }
}

function startAzaanScheduler() {
    setInterval(async () => {
        if (!sockRef) return;
        const subs = islamicdbForAzaan.getAzaanSubs();
        const chatIds = Object.keys(subs);
        if (!chatIds.length) return;

        const now = new Date();
        // IMPORTANT: the server (Oracle Cloud) runs in UTC, but namaz timings
        // from Aladhan are in Pakistan local time. Always compute the
        // current date/time explicitly in Asia/Karachi so reminders fire at
        // the correct real-world moment regardless of server timezone.
        const pktParts = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Karachi",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
        }).formatToParts(now);
        const partVal = (type) => pktParts.find((p) => p.type === type)?.value;
        const dateKey = `${partVal("year")}-${partVal("month")}-${partVal("day")}`;
        const hhmm = `${partVal("hour")}:${partVal("minute")}`;
        const PRAYERS = [
            ["Fajr", "🌅"],
            ["Dhuhr", "☀️"],
            ["Asr", "🌤️"],
            ["Maghrib", "🌇"],
            ["Isha", "🌙"],
        ];

        for (const chatId of chatIds) {
            const sub = subs[chatId];
            if (!sub?.city) continue;
            const timings = await getPrayerTimesCached(sub.city);
            if (!timings) continue;

            for (const [name, emoji] of PRAYERS) {
                const raw = (timings[name] || "").slice(0, 5); // "HH:MM"
                if (!raw || raw !== hhmm) continue;
                if (sub.lastSent?.[name] === dateKey) continue; // already sent today
                try {
                    await sockRef.sendMessage(chatId, {
                        text: `${emoji} *${name} ki Namaz ka waqt ho gaya hai!*\n📍 ${sub.city}\n⏰ ${raw}`,
                    });
                } catch (err) {
                    console.log(`⚠️ Azaan reminder send failed for ${chatId}:`, err.message);
                }
                islamicdbForAzaan.markAzaanSent(chatId, name, dateKey);
            }
        }
    }, 60 * 1000);
}
startAzaanScheduler();

// ============================================
// Reads the text of whichever message the incoming message is quoting
// (replying to), if any. WhatsApp/Baileys stores this under
// contextInfo.quotedMessage on the message type that was actually sent
// (extendedTextMessage for a text reply, but also image/video/audio
// messages when someone replies with a caption). Returns null if this
// message isn't a reply to anything.
// ============================================
function getQuotedText(msg) {
    const contextInfo =
        msg.message?.extendedTextMessage?.contextInfo ||
        msg.message?.imageMessage?.contextInfo ||
        msg.message?.videoMessage?.contextInfo ||
        msg.message?.audioMessage?.contextInfo ||
        msg.message?.documentMessage?.contextInfo ||
        msg.message?.buttonsResponseMessage?.contextInfo ||
        msg.message?.listResponseMessage?.contextInfo;

    const quoted = contextInfo?.quotedMessage;
    if (!quoted) return null;

    return (
        quoted.conversation ||
        quoted.extendedTextMessage?.text ||
        quoted.imageMessage?.caption ||
        quoted.videoMessage?.caption ||
        quoted.documentMessage?.caption ||
        (quoted.audioMessage ? "[voice note / audio message]" : null) ||
        (quoted.stickerMessage ? "[sticker]" : null) ||
        (quoted.imageMessage ? "[image, no caption]" : null) ||
        (quoted.videoMessage ? "[video, no caption]" : null) ||
        null
    );
}

// Full context of the message being replied to: text, and — when the quoted
// message is an image/screenshot, PDF or voice note — the actual media read
// from WhatsApp so the AI can see/read it (not just the caption).
async function readQuotedContext(msg, from) {
    const contextInfo =
        msg.message?.extendedTextMessage?.contextInfo ||
        msg.message?.imageMessage?.contextInfo ||
        msg.message?.videoMessage?.contextInfo ||
        msg.message?.audioMessage?.contextInfo ||
        msg.message?.documentMessage?.contextInfo ||
        msg.message?.buttonsResponseMessage?.contextInfo ||
        msg.message?.listResponseMessage?.contextInfo;
    const quoted = contextInfo?.quotedMessage;
    if (!quoted) return null;

    const out = { text: getQuotedText(msg), image: null, kind: "text" };
    const fakeMsg = {
        key: {
            remoteJid: from,
            id: contextInfo.stanzaId || `quoted_${Date.now()}`,
            fromMe: false,
            participant: contextInfo.participant,
        },
        message: quoted,
    };
    const imgPart = quoted.imageMessage || (quoted.documentMessage && /^image\//i.test(quoted.documentMessage.mimetype || "") ? quoted.documentMessage : null);
    try {
        if (imgPart) {
            const buffer = await downloadMediaMessage(fakeMsg, "buffer", {});
            out.image = { buffer, mime: imgPart.mimetype || "image/jpeg" };
            out.kind = "image";
            console.log(`🖼️ Quoted image read | bytes=${buffer.length} | mime=${out.image.mime}`);
        } else if (quoted.documentMessage && !/^image\//i.test(quoted.documentMessage.mimetype || "")) {
            const docgen = require("./lib/docgen");
            const qKind = docgen.detectDocumentKind(quoted.documentMessage.mimetype, quoted.documentMessage.fileName);
            if (qKind && qKind !== "doc" && qKind !== "ppt") {
                const buffer = await downloadMediaMessage(fakeMsg, "buffer", {});
                const txt = await docgen.extractDocumentText(buffer, qKind);
                if (txt && txt.trim()) out.text = txt.trim().slice(0, QUOTED_DOC_MAX_CHARS);
                out.kind = qKind;
                console.log(`📄 Quoted ${qKind.toUpperCase()} read | bytes=${buffer.length} | chars=${(out.text || "").length}`);
            }
        } else if (quoted.audioMessage) {
            const buffer = await downloadMediaMessage(fakeMsg, "buffer", {});
            const transcript = await transcribeVoice(buffer);
            if (transcript) out.text = transcript;
            out.kind = "audio";
            console.log(`🎙️ Quoted voice note read | bytes=${buffer.length} | chars=${(transcript || "").length}`);
        }
    } catch (err) {
        console.log("Quoted media read error:", err.message);
    }
    return out;
}

// WhatsApp pairing codes need the full international number, digits only.
// Accepts 03216452407, 923216452407, +92 321 6452407, 0092...
function normalizePairNumber(raw) {
    let digits = String(raw || "").replace(/\D/g, "");
    if (!digits) return "";
    if (digits.startsWith("00")) digits = digits.slice(2);
    if (digits.startsWith("0")) digits = "92" + digits.slice(1);
    else if (digits.length === 10 && digits.startsWith("3")) digits = "92" + digits;
    return digits;
}

// ============================================
// Shared AI reply helper — used for both normal text auto-chat and
// transcribed voice-note replies, so they behave identically and both
// benefit from per-chat memory (recent history + remembered name).
// Returns the answer string, or null if no API key / no answer.
// ============================================
async function getAiReply(text, from, sock, msg, opts = {}) {
    const hasGroqKey = groq.getKeys().length > 0;
    if (!hasGroqKey) return null;

    // The AgentRouter tool-calling path gives the AI a real `web_search` tool
    // it calls itself when a question needs live info, so the blunt keyword
    // auto-search is skipped there. Only the no-tool-calling path (no live
    // sock/msg) still needs the proactive injection.
    const willUseToolCalling = hasGroqKey && !!sock && !!msg;

    const { name, history, lastAction } = memory.getContext(from);
    const commandsModule = require("./commands");
    // On the tool-calling path the model runs web_search itself (plus the
    // post-hoc fallback inside chatWithTools), so the blunt keyword-driven
    // proactive search is only used for the plain no-tools path.
    let answer = null;
    // opts.searchQuestion: short user text to test for live-info keywords,
    // so an attached document's own words never trigger a random web search.
    const searchQuestion = opts && opts.searchQuestion !== undefined ? opts.searchQuestion : text;
    let systemPrompt = await commandsModule.buildSystemPrompt(config.AI_PERSONA || "", searchQuestion, !willUseToolCalling);
    // Latest-message discipline: the model was anchoring on the previous
    // answer when the new message was short ("?", "Ok", a voice transcript)
    // — so it looked like the bot replied to the old chat. Make the newest
    // message the only thing it answers; history is background only.
    systemPrompt += `\n\nLATEST MESSAGE RULE (highest priority): You are answering ONLY the user's newest message — the last user turn of this request. Earlier turns in this conversation are background context, not the question. Never re-answer, continue or repeat an earlier question, and never assume the newest message is about the previous topic unless it clearly refers to it. If the newest message is just "?", "Ok", "hmm" or similar, respond to that literally (ask what they mean) instead of continuing the old topic.`;
    if (lastAction && lastAction.summary) {
        systemPrompt += `\n\nThe last thing you (the assistant) actually sent in this chat a moment ago: [${lastAction.type}] "${lastAction.summary}". If the user now says "ye kya hai", "ye kya bheja", "isko", "isay", "yeh wala" or similar, they are talking about THIS.`;
    }
    if (name) systemPrompt += `\n\nThe user's name in this chat is "${name}" — you were told this earlier, use it naturally when it fits.`;
    // Auto-learn: style profile + past corrections for this chat (bounded).
    try {
        const styleHint = memory.getStyleHint(from);
        if (styleHint) systemPrompt += `\n\n${styleHint}`;
        const lessons = memory.getLessons(from, 4);
        if (lessons.length) {
            systemPrompt += "\n\nLessons from earlier chats (do NOT repeat these mistakes):\n" + lessons.map((l) => "- " + String(l).slice(0, 240)).join("\n").slice(0, 900);
        }
    } catch { /* learning hints are optional */ }

    // If this message is a reply to an earlier message (quoted/swipe-reply),
    // tell the AI what that earlier message said so it actually understands
    // what "yeh", "iska", "isko" etc. are pointing at instead of guessing.
    // A quoted screenshot / PDF / voice note is downloaded and read too.
    const quotedCtx = msg ? await readQuotedContext(msg, from) : null;
    const quotedText = quotedCtx?.text || null;
    if (quotedText) {
        systemPrompt += `\n\nThe user is replying directly to an earlier message in the chat. That earlier (quoted) message said: "${quotedText}"\nUse it as context to understand what the user's new message is referring to.`;
    }
    const aiInputText = quotedText ? `[Reply to: "${quotedText}"]\n${text}` : text;
    // Only the last 4 exchanges go to the model: a long tail of older turns
    // is what made short follow-ups get answered with the previous topic.
    const recentHistory = (Array.isArray(history) ? history : [])
        .filter((m) => m && typeof m.content === "string" && m.content.trim())
        .slice(-8);
    console.log(`🧠 AI reply | latest="${String(text || "").replace(/\s+/g, " ").slice(0, 90)}" | history=${recentHistory.length} | lastAction=${lastAction ? lastAction.type : "none"}`);

    // Quoted screenshot / image: the model must actually SEE it.
    if (quotedCtx?.image) {
        try {
            const visionPrompt = [
                systemPrompt.slice(0, 2500),
                "The user replied to an IMAGE (screenshot/photo) on WhatsApp. The image is attached.",
                "1) First transcribe ALL text visible in the image accurately (Urdu, English, Punjabi, numbers — keep original script).",
                "2) Then answer the user's message below using what the image shows.",
                `User's message: "${text}"`,
            ].join("\n\n");
            const data = await groq.groqVisionChat(quotedCtx.image.buffer.toString("base64"), visionPrompt, quotedCtx.image.mime);
            answer = commandsModule.sanitizeAiText(data?.choices?.[0]?.message?.content || "") || null;
            if (answer) memory.remember(from, text, answer);
            return answer;
        } catch (err) {
            console.log("Quoted image vision error:", err.message);
            // fall through to the normal text path
        }
    }

    try {
        if (hasGroqKey && sock && msg) {
            // AgentRouter path: supports tool-calling, so the AI can actually
            // trigger real commands (download, image, weather, etc.).
            answer = await commandsModule.chatWithTools(sock, {
                from,
                msg,
                config,
                systemPrompt,
                history: recentHistory,
                question: aiInputText,
            });
        } else if (hasGroqKey) {
            const data = await groq.groqChatWithFallback({
                model: (typeof config !== "undefined" && config.DEEPSEEK_MODEL) || "deepseek-v4.1-flash",
                messages: [
                    { role: "system", content: systemPrompt || "You are a helpful assistant." },
                    ...recentHistory,
                    { role: "user", content: aiInputText },
                ],
            });
            answer = data.choices?.[0]?.message?.content;
        }
    } catch (err) {
        console.log("AI reply error:", err.message);
        return null;
    }

    // Guard against leaked tool-call syntax slipping through on any path
    // (chatWithTools already sanitizes its own output; this covers the
    // plain no-tool-calling path above too).
    answer = commandsModule.sanitizeAiText(answer);

    // opts.memoryText lets callers (document/vision reads) store a short note
    // in chat history instead of a 20k-char attachment dump.
    if (answer) memory.remember(from, (opts && opts.memoryText) || text, answer);
    return answer || null;
}

// ============================================
// Speech-to-text for incoming voice notes.
// AgentRouter has no audio transcription endpoint, so lib/stt.js runs the
// chain: Groq Whisper key (optional) -> OpenAI Whisper key (optional) ->
// local Whisper via @huggingface/transformers + ffmpeg (no key needed).
// Returns the transcribed text, or null if every path failed.
// ============================================
async function transcribeVoice(buffer) {
    try {
        const stt = require("./lib/stt");
        return await stt.transcribe(buffer);
    } catch (err) {
        console.log("Transcription error:", err.message);
        return null;
    }
}

// ============================================
// Start WhatsApp Connection
// ============================================
async function startBot() {
    if (isReconnecting) {
        console.log("⏳ startBot() already in progress — skipping duplicate call.");
        return;
    }
    isReconnecting = true;
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    try {
        await startBotInner();
    } catch (err) {
        // Auth state read, fetchLatestBaileysVersion or makeWASocket can throw
        // (disk hiccup, network down). Without this catch the flag stayed true
        // forever and the bot never tried again.
        console.log("❌ startBot() failed:", err?.stack || err?.message || err);
        isReconnecting = false;
        reconnectAttempts++;
        const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** (reconnectAttempts - 1), RECONNECT_MAX_DELAY_MS);
        scheduleReconnect(delay);
    }
}

async function startBotInner() {

    // Retire the previous socket before creating a new one. A socket that is
    // still tearing down can emit a late "close" after the next one is up, and
    // its handler would then schedule yet another startBot() on top of the
    // live connection — the conflict loop that gets both sockets kicked.
    if (sockRef) {
        const stale = sockRef;
        sockRef = null;
        try { stale.ev.removeAllListeners(); } catch {}
        try { stale.end(undefined); } catch {}
    }
    // Any QR we were showing belonged to the socket we just retired.
    latestQR = null;
    latestQRAt = 0;

    restoreSessionFromEnv();
    materializeCookiesFromEnv();
    materializeCookiesFromJson();

    const { state, saveCreds } = await useMultiFileAuthState(SESSION_FOLDER);
    // A socket starting now can never finish a pairing begun on an older one.
    // If a pending pairingCode survived on disk (408 timeout, restart, crash),
    // Baileys would treat it as pendingPairing and send a registration node
    // instead of logging in — no QR is ever emitted and every attempt dies
    // with 408. Drop the stale provisional creds so this socket emits a fresh QR.
    if (!state.creds.registered && state.creds.pairingCode) {
        delete state.creds.pairingCode;
        delete state.creds.me;
        await saveCreds();
        console.log("🧹 Purana pending pairing code clear kiya — fresh QR ready.");
    }
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        auth: state,
        printQRInTerminal: false,
        logger: pino({ level: "silent" }),
    });
    sockRef = sock;

    groq.onAllKeysFailed(async (err) => {
        const ownerJid = (config.OWNER_NUMBER || "").replace(/[^0-9]/g, "") + "@s.whatsapp.net";
        await sock.sendMessage(ownerJid, {
            text: `⚠️ *AI keys exhaust ho gayi hain!*\n\nSaari AgentRouter (DeepSeek V4.1 Flash) API keys ne apni limit khatam kar di hai — AI features (\`.ai\`, auto-chat, \`.search\`) abhi kaam nahi karenge jab tak limit reset na ho ya nayi key na lag jaye.\n\nError: ${err.message}`,
        }).catch(() => {});
    });

    const isLinked = isCredsLinked(sock.authState.creds);
    if (!isLinked) {
        if (process.stdin.isTTY) {
            const phoneNumber = await question(
                "Apna WhatsApp number likhein (country code ke sath, e.g. 923001234567): "
            );
            const code = await sock.requestPairingCode(normalizePairNumber(phoneNumber));
            console.log(`\nYeh raha aapka Pairing Code: ${code}\n`);
            console.log("WhatsApp > Linked Devices > Link with phone number > yeh code enter karein.\n");
        } else {
            // No interactive terminal (PM2, systemd, Docker) and no valid
            // SESSION_ID. Don't exit — the /qr, /pair and /session HTTP
            // routes (see below) let you complete linking from a browser.
            console.log(
                "❌ No valid session found and no interactive terminal available.\n" +
                "Open http://<host>:<PORT>/qr in a browser to scan a QR code, " +
                "or /pair?number=923423899407 for a pairing code, " +
                "or set a SESSION_ID environment variable and restart."
            );
        }
    }

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", (update) => {
        // Late event from a socket that has already been replaced — ignore it,
        // otherwise its "close" would schedule a second startBot().
        if (sockRef !== sock) return;
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            latestQR = qr;
            latestQRAt = Date.now();
            // Fresh QR means the socket is healthy — don't let repeated
            // 20s QR expiries push the reconnect backoff up to 60s.
            reconnectAttempts = 0;
            if (!qrLogged) {
                qrLogged = true;
                console.log("📱 QR mil gaya — /qr (scan) ya /pair?number=923... kholo");
            }
        }

        if (connection === "close") {
            isReconnecting = false; // this attempt is over, next startBot() call may proceed
            // The QR shown so far belongs to this dead socket — never serve it.
            latestQR = null;
            latestQRAt = 0;
            const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
            const loggedOut = statusCode === DisconnectReason.loggedOut;
            console.log(
                `🔌 Connection close | code=${statusCode || "?"} | reason=${lastDisconnect?.error?.message || "unknown"}`
            );

            if (loggedOut) {
                // Session is permanently invalid (unlinked from phone, banned,
                // or replaced by another device). Reconnecting with the same
                // creds.json would just loop forever with "conflict" errors.
                // Wipe the local session so the bot falls back to fresh
                // QR/pairing-code mode instead of storming reconnects.
                console.log("🚪 Session logged out ho gaya (WhatsApp se unlink). Local session clear kar raha hoon — dobara /qr ya /pair se link karein.");
                try {
                    fs.rmSync(SESSION_FOLDER, { recursive: true, force: true });
                } catch (err) {
                    console.log("⚠️ Session folder clear karne mein error:", err.message);
                }
                reconnectAttempts = 0;
                qrLogged = false;
                scheduleReconnect(RECONNECT_BASE_DELAY_MS);
                return;
            }

            reconnectAttempts++;
            // While still unlinked (QR/pair mode), every close is just the
            // 20s QR timeout — reconnect fast so a fresh QR appears quickly.
            const stillUnlinked = !isCredsLinked(sock.authState.creds);
            if (stillUnlinked) reconnectAttempts = 0;
            const delay = stillUnlinked
                ? 1000
                : Math.min(RECONNECT_BASE_DELAY_MS * 2 ** (reconnectAttempts - 1), RECONNECT_MAX_DELAY_MS);
            console.log(`Connection band ho gayi. ${Math.round(delay / 1000)}s mein reconnect karunga (attempt ${reconnectAttempts})...`);
            scheduleReconnect(delay);
        } else if (connection === "open") {
            console.log("✅ Bot successfully connect ho gaya WhatsApp se!");
            latestQR = null;
            latestQRAt = 0;
            qrLogged = false;
            reconnectAttempts = 0; // connection is healthy again, reset backoff
            // Pairing finished — the pending code has served its purpose.
            try {
                if (sock.authState.creds.pairingCode) {
                    delete sock.authState.creds.pairingCode;
                    saveCreds().catch(() => {});
                }
            } catch {}
            if (config.ALWAYS_ONLINE === "true" || config.ALWAYS_ONLINE === true) {
                setInterval(() => {
                    sock.sendPresenceUpdate("available").catch(() => {});
                }, 30000);
            }
            backupSession();
            if (!global.__ytSelfTestDone) {
                global.__ytSelfTestDone = true;
                runYtSelfTest().catch(() => {});
            }
            if (!global.__ttsSelfTestDone) {
                global.__ttsSelfTestDone = true;
                runTtsSelfTest().catch(() => {});
            }
            if (!backupIntervalHandle) {
                // Only ever create ONE recurring backup interval, no matter how
                // many times the bot reconnects over its lifetime.
                backupIntervalHandle = setInterval(backupSession, SESSION_BACKUP_INTERVAL_MS);
            }
        }
    });

    // ============================================
    // Handle Incoming Messages -> Route to Commands
    //
    // Per-chat queue: without this, if a second message from the SAME chat
    // arrives while the first one is still mid-flight (e.g. waiting on a
    // slow Groq call, a YouTube search, a retry after a 429), both handlers
    // run concurrently and their replies can interleave/arrive out of
    // order — e.g. a reply meant for an earlier voice note landing after a
    // completely unrelated later text message. Chaining each chat's work
    // through a promise queue keyed by `from` guarantees messages from the
    // same chat are always handled one at a time, in the order they
    // arrived, while different chats still run fully in parallel.
    // ============================================
    const chatMessageQueues = new Map();
    // Monotonic per-chat counter of INCOMING messages. A handler whose seq is
    // older than the latest incoming message is "stale": the user has already
    // moved on, so its late answer must not be sent. This is what made a slow
    // voice/PDF job's reply land after a newer message and look like the bot
    // was answering the previous chat.
    const chatLatestSeq = new Map();

    sock.ev.on("messages.upsert", ({ messages }) => {
        if (sockRef !== sock) return; // stale socket — the live one handles messages
        const msg = messages[0];
        if (!msg.message) return;

        const from = msg.key.remoteJid;
        let seq = chatLatestSeq.get(from) || 0;
        if (!msg.key.fromMe) {
            seq += 1;
            chatLatestSeq.set(from, seq);
        }
        const previous = chatMessageQueues.get(from) || Promise.resolve();
        const current = previous
            .then(() => handleIncomingMessage(msg, seq))
            .catch((err) => console.log("❌ Message handler error:", err.message))
            .finally(() => {
                // Avoid an ever-growing Map: only clear the slot if nothing
                // newer queued up behind us while we were running.
                if (chatMessageQueues.get(from) === current) chatMessageQueues.delete(from);
            });
        chatMessageQueues.set(from, current);
    });

    async function handleIncomingMessage(msg, seq) {
        const from = msg.key.remoteJid;
        // True once a newer incoming message from this chat has arrived.
        // Checked right before sending an AI/voice answer so a slow answer
        // for an older message never lands on top of a newer conversation.
        const isStale = () => !msg.key.fromMe && (chatLatestSeq.get(from) || 0) > (seq || 0);

        // 🔍 DEBUG LOG — remove this once everything is confirmed working
        const debugText =
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            "[non-text message]";
        console.log(
            `📩 Message received | from: ${from} | participant: ${msg.key.participant || "(none)"} | fromMe: ${msg.key.fromMe} | text: "${debugText}"`
        );

        // Auto-read messages if enabled
        if ((config.READ_MESSAGE === "true" || config.READ_MESSAGE === true) && !msg.key.fromMe) {
            await sock.readMessages([msg.key]).catch(() => {});
        }

        // Store message content for antidelete feature
        if (config.ANTI_DELETE === "true" || config.ANTI_DELETE === true) {
            const text =
                msg.message.conversation ||
                msg.message.extendedTextMessage?.text ||
                msg.message.imageMessage?.caption ||
                msg.message.videoMessage?.caption ||
                "[Media message]";
            rememberMessage(`${from}_${msg.key.id}`, { text, sender: msg.key.participant || from });
        }

        // Handle deleted message (revocation)
        if (msg.message.protocolMessage?.type === 0) {
            if (config.ANTI_DELETE === "true" || config.ANTI_DELETE === true) {
                const revokedId = msg.message.protocolMessage.key.id;
                const stored = messageStore.get(`${from}_${revokedId}`);
                if (stored) {
                    const destination = config.ANTI_DEL_PATH === "same" ? from : (config.OWNER_NUMBER + "@s.whatsapp.net");
                    await sock.sendMessage(destination, {
                        text: `🗑️ *Deleted message detected*\n👤 From: ${stored.sender.split("@")[0]}\n💬 ${stored.text}`,
                    }).catch(() => {});
                }
            }
            return;
        }

        // Reveal "View Once" photos/videos/voice notes automatically (if enabled).
        // WhatsApp normally hides these after one open; we grab the media the
        // moment it arrives and resend it in the same chat as a normal message.
        const vvMessage =
            msg.message.viewOnceMessageV2?.message ||
            msg.message.viewOnceMessageV2Extension?.message ||
            msg.message.viewOnceMessage?.message;
        if (vvMessage && (config.ANTI_VV === "true" || config.ANTI_VV === true)) {
            try {
                const fakeMsg = { ...msg, message: vvMessage };
                const buffer = await downloadMediaMessage(fakeMsg, "buffer", {});
                const senderTag = (msg.key.participant || from).split("@")[0];
                const caption = `👁️ *View-once message revealed*\n👤 From: ${senderTag}`;
                if (vvMessage.imageMessage) {
                    await sock.sendMessage(from, { image: buffer, caption }).catch(() => {});
                } else if (vvMessage.videoMessage) {
                    await sock.sendMessage(from, { video: buffer, caption }).catch(() => {});
                } else if (vvMessage.audioMessage) {
                    await sock.sendMessage(from, { audio: buffer, mimetype: "audio/ogg; codecs=opus", ptt: true }).catch(() => {});
                    await sock.sendMessage(from, { text: caption }).catch(() => {});
                }
            } catch (err) {
                console.log("Anti-viewonce error:", err.message);
            }
        }

        // WhatsApp Status broadcasts are NOT a chat with the bot — people are
        // just posting a status update, not messaging it. The anti-delete /
        // view-once handling above is intentionally allowed to run on Status
        // content, but nothing past this point should treat someone's status
        // post as if they were talking to the bot: no voice-note replies, no
        // natural-language intent detection, no AI auto-chat, no commands.
        // Without this, the bot was replying to random people's personal
        // status updates (e.g. "dua for my father" -> bot sent an AI reply)
        // and even running tool-triggered searches off status captions.
        if (from === "status@broadcast") return;

        // Note: we no longer return early on fromMe, so commands sent from your own
        // WhatsApp (self-chat / testing) still get processed.

        // Note: the old random auto-react (config.AUTO_REACT / .autoreact command)
        // has been replaced by the type-based react below, which fires once the
        // command is identified and always reacts with an emoji that matches the
        // command's type (yt -> 🎵, ai -> 🤖, sticker -> 🖼️, etc.) instead of a
        // random emoji on every message. The .autoreact toggle command still
        // exists for the old on/off setting but no longer does anything by
        // itself; the type-based react below always runs.
        const isGroup = from.endsWith("@g.us");
        const text =
            msg.message.conversation ||
            msg.message.extendedTextMessage?.text ||
            msg.message.imageMessage?.caption ||
            msg.message.videoMessage?.caption ||
            msg.message.documentMessage?.caption ||
            "";

        // Meta-AI style group behaviour: in a group the assistant only speaks
        // when it is actually addressed — @mentioned, replied to, or called
        // by name — so it never spams normal group chatter. In private chats
        // every message is addressed to the bot.
        const botNumber = String(sock.user?.id || "").split(":")[0].split("@")[0];
        const sameBotNumber = (jid) =>
            !!botNumber && String(jid || "").split("@")[0].split(":")[0] === botNumber;
        const ctxInfo =
            msg.message.extendedTextMessage?.contextInfo ||
            msg.message.imageMessage?.contextInfo ||
            msg.message.videoMessage?.contextInfo ||
            msg.message.documentMessage?.contextInfo ||
            msg.message.audioMessage?.contextInfo ||
            {};
        const mentionedInGroup = (ctxInfo.mentionedJid || []).some(sameBotNumber);
        const repliedToBotInGroup = sameBotNumber(ctxInfo.participant);
        const calledByNameInGroup =
            /\b(tasmee\s*ai|tasmee\s*bot|ai\s*assistant)\b/i.test(text) && text.trim().length > 0;
        const addressedToBot = isGroup && (mentionedInGroup || repliedToBotInGroup || calledByNameInGroup);
        const canConverse = !isGroup || addressedToBot;

        // Commands require the prefix (e.g. "."). Anything without it falls
        // through to natural-language detection / AI auto-chat below.

        // ============================================
        // Group moderation: anti-link + anti-bad-word.
        // Both already had .antilink / .antibadword toggle commands, but
        // neither was ever actually checked anywhere — wiring that up here.
        // Skipped for group admins (they can post links/curse freely).
        // ============================================
        if (isGroup && !msg.key.fromMe && text.trim()) {
            const senderJid = msg.key.participant || from;
            let senderIsAdmin = false;
            try {
                const meta = await sock.groupMetadata(from);
                const participant = meta.participants.find((p) => p.id === senderJid);
                senderIsAdmin = participant?.admin === "admin" || participant?.admin === "superadmin";
            } catch {}

            if (!senderIsAdmin) {
                let antilinkOn = false;
                try {
                    const settings = JSON.parse(fs.readFileSync(path.join(__dirname, "data/antilink.json"), "utf8"));
                    antilinkOn = settings[from] === true;
                } catch {}
                const hasLink = /(https?:\/\/|chat\.whatsapp\.com\/|wa\.me\/)/i.test(text);
                if (antilinkOn && hasLink) {
                    await sock.sendMessage(from, { delete: msg.key }).catch(() => {});
                    await sock.sendMessage(from, {
                        text: `🔗 Links allowed nahi hain is group mein.`,
                        mentions: [senderJid],
                    }).catch(() => {});
                    return;
                }

                if (config.ANTI_BAD_WORD === "true" || config.ANTI_BAD_WORD === true) {
                    let badWords = [];
                    try {
                        badWords = JSON.parse(fs.readFileSync(path.join(__dirname, "data/badwords.json"), "utf8"));
                    } catch {
                        badWords = [];
                    }
                    const lower = text.toLowerCase();
                    const matched = badWords.some((w) => w && lower.includes(w.toLowerCase()));
                    if (matched) {
                        await sock.sendMessage(from, { delete: msg.key }).catch(() => {});
                        await sock.sendMessage(from, {
                            text: `🚫 Bad language allowed nahi hai is group mein, meherbani se dhyan rakhein.`,
                            mentions: [senderJid],
                        }).catch(() => {});
                        return;
                    }
                }
            }
        }

        // Voice notes: transcribe them and reply like a normal chat message
        // (text + a spoken reply back), private chats only.
        const voiceMessage = msg.message.audioMessage;
        if (
            voiceMessage &&
            !isGroup &&
            !msg.key.fromMe &&
            (config.CHATBOT === "on" || config.CHATBOT === "true" || config.CHATBOT === true)
        ) {
            try {
                await sock.sendPresenceUpdate("recording", from).catch(() => {});
                const buffer = await downloadMediaMessage(msg, "buffer", {});
                const transcript = await transcribeVoice(buffer);

                if (!transcript) {
                    await sock.sendMessage(from, {
                        text: "🎙️ Sorry, voice note samajh nahi aayi — thora clear bol kar dobara bhejein.",
                    }, { quoted: msg });
                    return;
                }

                const answer = await getAiReply(transcript, from, sock, msg);
                if (answer) {
                    if (isStale()) {
                        console.log(`⏭️ Voice reply skipped (stale) | from=${from} | newer message already queued | heard="${String(transcript).slice(0, 60)}"`);
                        return;
                    }
                    // Voice in -> voice out. Speak only a cleaned, length-capped
                    // version of the answer (no markdown/links/bullets read
                    // aloud). If it was cut short, the full answer follows as
                    // text right under the voice note. Fall back to plain text
                    // when TTS fails (e.g. ffmpeg missing on the host).
                    const commandsModule = require("./commands");
                    const { speechText, truncated, fullText } = commandsModule.prepareVoiceReply(answer);
                    await sock.sendPresenceUpdate("recording", from).catch(() => {});
                    let sentAsVoice = false;
                    try {
                        const speech = await commandsModule.synthesizeSpeech(speechText);
                        await sock.sendMessage(from, {
                            audio: speech,
                            mimetype: speech.mimetype || "audio/ogg; codecs=opus",
                            ptt: speech.ptt !== false,
                        }, { quoted: msg });
                        sentAsVoice = true;
                    } catch (err) {
                        console.log("Voice reply synth skipped:", err.message);
                    }
                    if (!sentAsVoice || truncated) {
                        await sock.sendPresenceUpdate("composing", from).catch(() => {});
                        await sock.sendMessage(from, { text: fullText || answer }, { quoted: msg });
                    }
                    // Transcript ("recording") goes below the voice reply so the
                    // user can read what was heard even if STT misheard a word.
                    await sock.sendMessage(from, { text: `🎙️ *Suna:* ${transcript}` }, { quoted: msg }).catch(() => {});
                    memory.setLastAction(from, { type: "voice", summary: String(answer).slice(0, 200) });
                }
            } catch (err) {
                console.log("Voice note handling error:", err.message);
            }
            return;
        }

        // Screenshots / photos: read the image (OCR + short description) and
        // reply, private chats only. A caption starting with the command
        // prefix is left for the normal command router below.
        // Screenshots/photos arrive as imageMessage, or as a document with an
        // image/* mimetype (phone "send as document" keeps the PNG lossless).
        // In groups the bot only reads them when it was addressed.
        const imageMessage = msg.message.imageMessage;
        const docImageMessage =
            !imageMessage && msg.message.documentMessage &&
            /^image\//i.test(msg.message.documentMessage.mimetype || "")
                ? msg.message.documentMessage
                : null;
        const imagePart = imageMessage || docImageMessage;
        if (
            imagePart &&
            canConverse &&
            !msg.key.fromMe &&
            !text.trim().startsWith(PREFIX) &&
            (config.CHATBOT === "on" || config.CHATBOT === "true" || config.CHATBOT === true)
        ) {
            try {
                await sock.sendPresenceUpdate("composing", from).catch(() => {});
                const buffer = await downloadMediaMessage(msg, "buffer", {});
                const base64 = buffer.toString("base64");
                const mime = imagePart.mimetype || "image/jpeg";
                const caption = (imagePart.caption || "").trim();
                console.log(`🖼️ Image read | from=${from} | mime=${mime} | bytes=${buffer.length}`);
                const prompt = [
                    "You are Tasmee Advanced WhatsApp Assistant. The user sent you this image on WhatsApp and you can see it directly — behave like a frontier multimodal model.",
                    caption
                        ? `The user's message with the image: "${caption}"`
                        : "The user sent this image with no caption.",
                    "Read ALL text in the image (Urdu, English, Punjabi, numbers — keep the original script) and understand what it shows.",
                    caption
                        ? "Answer the user's message directly using what the image shows. If the image contains text that matters for the answer, quote the important lines. Reply in the same language as the user's message (Roman Urdu if it is Roman Urdu)."
                        : "Reply naturally: say briefly what the image is, then give the important text/details visible in it (transcribe accurately if it is a screenshot or document). Reply in Roman Urdu, mixing English where natural.",
                    "WhatsApp formatting only: *bold*, bullets with •, short lines. No markdown headings, no tables, no ** double asterisks.",
                ].filter(Boolean).join("\n");
                const data = await groq.groqVisionChat(base64, prompt, mime);
                let answer = data?.choices?.[0]?.message?.content || "";
                const commandsModule = require("./commands");
                answer = commandsModule.sanitizeAiText(answer);
                if (answer) {
                    await sock.sendMessage(from, { text: answer }, { quoted: msg });
                    memory.remember(from, caption ? `[Image] ${caption}` : "[Image bheji]", answer);
                } else {
                    await sock.sendMessage(from, { text: "📷 Image mili lekin us se koi text nahi parh saka." }, { quoted: msg });
                }
            } catch (err) {
                console.log("Image read error:", err.message);
                await sock.sendMessage(from, { text: `📷 Image read nahi ho saki: ${err.message}` }, { quoted: msg }).catch(() => {});
            }
            return;
        }

        // Documents (PDF / Word / PPT / TXT) sent without a command: read the
        // actual text and reply (summarize, or answer the caption question).
        // Image-type documents are handled above by the vision block.
        const plainDocMessage =
            !imagePart && msg.message.documentMessage &&
            !/^image\//i.test(msg.message.documentMessage.mimetype || "")
                ? msg.message.documentMessage
                : null;
        if (
            plainDocMessage &&
            canConverse &&
            !msg.key.fromMe &&
            !text.trim().startsWith(PREFIX) &&
            (config.CHATBOT === "on" || config.CHATBOT === "true" || config.CHATBOT === true)
        ) {
            try {
                const docgen = require("./lib/docgen");
                const docKind = docgen.detectDocumentKind(plainDocMessage.mimetype, plainDocMessage.fileName);
                const docName = plainDocMessage.fileName || "document";
                if (docKind === "doc" || docKind === "ppt" || docKind === "xls") {
                    const newExt = docKind === "doc" ? ".docx" : docKind === "ppt" ? ".pptx" : ".xlsx";
                    await sock.sendMessage(from, {
                        text: `📄 *${docName}* purane Office format (${docKind === "xls" ? ".xls" : "." + docKind}) mein hai — ise ${newExt} ke tor par save kar ke bhejein, phir main poora parh sakunga.`,
                    }, { quoted: msg }).catch(() => {});
                    return;
                }
                if (docKind) {
                    await sock.sendPresenceUpdate("composing", from).catch(() => {});
                    const buffer = await downloadMediaMessage(msg, "buffer", {});
                    const fullText = String(await docgen.extractDocumentText(buffer, docKind) || "").trim();
                    const docText = fullText.slice(0, DOC_READ_MAX_CHARS);
                    const wasClipped = fullText.length > docText.length;
                    console.log(`📄 Document read | from=${from} | kind=${docKind} | name=${docName} | bytes=${buffer.length} | chars=${fullText.length} | sent=${docText.length}`);
                    if (!fullText) {
                        await sock.sendMessage(from, {
                            text: `📄 *${docName}* mil gayi lekin is mein text nahi hai (shayad scanned images wali PDF hai). Is ke pages ka screenshot bhejein to main parh lunga.`,
                        }, { quoted: msg }).catch(() => {});
                        return;
                    }
                    const caption = text.trim();
                    const kindLabel = docKind === "zip" ? "ZIP archive" : docKind.toUpperCase() + " document";
                    const clipNote = wasClipped
                        ? `\n[... ye document ${fullText.length} characters ka hai; yahan pehle ${docText.length} characters diye gaye hain. Agar user poore document ke bare mein pooch raha hai to bata dein ke ye hissa parha gaya hai.]`
                        : "";
                    const attachment = `[Attached ${kindLabel}: "${docName}" — extracted text below, ${fullText.length} characters.]\n<document name="${docName}">\n${docText}${clipNote}\n</document>`;
                    const ask = caption
                        ? `${attachment}\n\nUser's message: ${caption}\n\nAnswer the user's message directly using the document above — the way a frontier model answers when a file is attached. If the message asks for a summary, summarise; if it asks a question, answer from the document; if it asks to translate/extract/convert the content, do that. Reply in the same language the user wrote in (Roman Urdu stays Roman Urdu). Never say you cannot open or read files — the full text is above.`
                        : `${attachment}\n\nUser ne koi caption nahi likha — sirf document bheja hai. Respond the way a frontier model does with an attached file: say in one line what this document is, then the key points / main content clearly (sections, important numbers, names, findings), then a short bottom-line summary. Reply in Roman Urdu (English technical terms natural rehne dein) unless the document is English and a English summary reads better. Never say you cannot open or read files — the full text is above.`;
                    const answer = await getAiReply(ask, from, sock, null, {
                        memoryText: caption ? `[Document ${docName}] ${caption}` : `[Document ${docName} bheja]`,
                        searchQuestion: caption || "",
                    });
                    if (answer) {
                        await sock.sendMessage(from, { text: answer }, { quoted: msg });
                    } else {
                        await sock.sendMessage(from, { text: `📄 *${docName}* parh liya (${fullText.length} characters). Is waqt jawab generate nahi ho saka — dobara pooch lein.` }, { quoted: msg });
                    }
                }
            } catch (err) {
                console.log("Document read error:", err.message);
                await sock.sendMessage(from, { text: `📄 Document read nahi ho saka: ${err.message}` }, { quoted: msg }).catch(() => {});
            }
            return;
        }

        if (!text.startsWith(PREFIX)) {
            // Check if this is a reply picking a number from a YouTube search
            // results list (from .yt / .audio / .video / AI song requests).
            const pendingChoice = commandList.pendingYtChoice?.get(from);
            if (pendingChoice) {
                const num = parseInt(text.trim(), 10);
                if (!isNaN(num) && num >= 1 && num <= pendingChoice.results.length) {
                    commandList.pendingYtChoice.delete(from);
                    const chosen = pendingChoice.results[num - 1];
                    const target = `https://www.youtube.com/watch?v=${chosen.id}`;

                    if (pendingChoice.wantsVideo === true || pendingChoice.wantsVideo === false) {
                        await commandList.downloadYt(sock, {
                            from,
                            msg,
                            target,
                            label: chosen.title,
                            wantsVideo: pendingChoice.wantsVideo,
                            config,
                        });
                    } else {
                        commandList.pendingYt.set(from, { target, label: chosen.title });
                        await sock.sendMessage(from, {
                            text: `🎬 Download *${chosen.title}* as:\n\n1️⃣ Reply *audio*\n2️⃣ Reply *video*`,
                        });
                    }
                    return;
                }
                // Not a valid number — let it fall through so a normal
                // message/other pending flow can still be handled.
            }

            // Check if this is a reply picking a number from a PDF/book
            // search results list (.pdfsearch).
            const pendingPdf = commandList.pendingPdfChoice?.get(from);
            if (pendingPdf) {
                const num = parseInt(text.trim(), 10);
                if (!isNaN(num) && num >= 1 && num <= pendingPdf.results.length) {
                    commandList.pendingPdfChoice.delete(from);
                    const chosen = pendingPdf.results[num - 1];
                    try {
                        await sock.sendMessage(from, { text: `📥 *${chosen.title}* download ho rahi hai...` });
                        const { buffer, fileName } = await commandList.fetchArchivePdf(chosen.identifier);
                        await sock.sendMessage(from, {
                            document: buffer,
                            fileName: fileName.endsWith(".pdf") ? fileName : `${fileName}.pdf`,
                            mimetype: "application/pdf",
                            caption: `📚 ${chosen.title}`,
                        });
                    } catch (err) {
                        await sock.sendMessage(from, { text: `❌ ${err.message}` });
                    }
                    return;
                }
            }

            // Check if this is a reply to a pending "audio or video?" question
            const pending = commandList.pendingYt?.get(from);
            const choice = text.trim().toLowerCase();
            const wantsVideo =
                choice === "2" ||
                choice === "video";
            const wantsAudio =
                choice === "1" ||
                choice === "audio";
            
            if (pending && (wantsAudio || wantsVideo)) {
                commandList.pendingYt.delete(from);

                await commandList.downloadYt(sock, {
                    from,
                    msg,
                    target: pending.target,
                    label: pending.label,
                    wantsVideo,
                    config,
                });

                return;
            }

            // Follow-up to "kaisi image chahiye?" — actually generates and
            // sends the real AI image once they describe it (unless they've
            // clearly moved on to something else, e.g. a greeting or a
            // totally different request — then cancel the pending flow).
            const pendingImg = commandList.pendingImage?.get(from);
            if (pendingImg && !isGroup && !msg.key.fromMe && text.trim()) {
                commandList.pendingImage.delete(from);
                if (!looksLikeUnrelatedReply(text, PREFIX)) {
                    await commandList.fetchOrGenerateImage(sock, from, msg, text.trim());
                    return;
                }
                // else: fall through to normal handling below for this message
            }

            // Follow-up to "which song/video?" — actually starts the real
            // download flow (reuses the same .yt logic, incl. audio/video ask),
            // but only if the reply actually looks like a song/link and not
            // an unrelated message — otherwise we cancel the pending flow
            // instead of mistakenly searching YouTube for random chat.
            if (!isGroup && !msg.key.fromMe && text.trim() && pendingSongRequest.has(from)) {
                const isUnrelated = looksLikeUnrelatedReply(text, PREFIX);
                const consumed = consumePending(pendingSongRequest, from); // always clears the entry
                if (consumed && !isUnrelated) {
                    const explicitVideo = /\bvideo\b/i.test(text);
                    const explicitAudio = /\baudio\b/i.test(text);
                    await commandList.startYtFlow(sock, {
                        from,
                        msg,
                        query: text,
                        wantsVideo: explicitVideo ? true : explicitAudio ? false : null,
                        config,
                    });
                    return;
                }
                // else: unrelated reply — pending cleared, fall through to normal handling
            }

            // Follow-up to "what text should I turn into a voice note?" —
            // actually generates and sends a real voice note, unless the
            // reply looks unrelated (then cancel instead of TTS-ing it).
            if (!isGroup && !msg.key.fromMe && text.trim() && pendingTTSRequest.has(from)) {
                const isUnrelated = looksLikeUnrelatedReply(text, PREFIX);
                const consumed = consumePending(pendingTTSRequest, from); // always clears the entry
                if (consumed && !isUnrelated) {
                    try {
                        await sock.sendPresenceUpdate("recording", from).catch(() => {});
                        const speech = await commandList.synthesizeSpeech(text);
                        await sock.sendMessage(from, { audio: speech, mimetype: speech.mimetype || "audio/ogg; codecs=opus", ptt: speech.ptt !== false }, { quoted: msg });
                    } catch (err) {
                        await sock.sendMessage(from, { text: `❌ Voice note nahi ban saka: ${err.message}` }, { quoted: msg });
                    }
                    return;
                }
                // else: unrelated reply — pending cleared, fall through to normal handling
            }

            // Follow-up to "kis topic par PDF/slides banaun?" — builds and
            // sends the real document for the topic the user just typed.
            if (!isGroup && !msg.key.fromMe && text.trim() && pendingDocRequest.has(from)) {
                const entry = pendingDocRequest.get(from);
                pendingDocRequest.delete(from);
                const fresh = entry && Date.now() - entry.ts <= PENDING_INTENT_TTL;
                if (fresh && !looksLikeUnrelatedReply(text, PREFIX)) {
                    const commandsModule = require("./commands");
                    if (entry.kind === "pdf") {
                        await commandsModule.makePdfFromTopic(sock, { from, msg, config, topic: text.trim() });
                    } else if (entry.kind === "word") {
                        await commandsModule.makeWordFromTopic(sock, { from, msg, config, topic: text.trim() });
                    } else {
                        await commandsModule.makeSlidesFromTopic(sock, { from, msg, config, topic: text.trim() });
                    }
                    return;
                }
                // else: unrelated reply — pending cleared, fall through
            }

            // Natural "menu" / "help" / "kya kya kar sakte ho" -> send the
            // real .menu list instead of letting the AI summarize it.
            if (canConverse && !msg.key.fromMe && text.trim() && isMenuRequest(text)) {
                const menuCmd = commands.get("menu") || commands.get("help");
                if (menuCmd) {
                    await menuCmd.execute(sock, {
                        from,
                        isGroup,
                        args: [],
                        text,
                        msg,
                        config,
                        allCommands: commandList,
                    });
                    return;
                }
            }

            // Urgent-contact shortcut: if the user is privately asking to
            // reach the owner directly / urgently, skip the AI reply and
            // hand out the personal number right away.
            if (
                canConverse &&
                !msg.key.fromMe &&
                text.trim() &&
                URGENT_CONTACT_REGEX.test(text)
            ) {
                await sock.sendMessage(
                    from,
                    {
                        text: `📞 Ji zaroor, aap seedha baat kar sakte hain:\n*${OWNER_PERSONAL_NAME}*\n${OWNER_PERSONAL_NUMBER} (wa.me/923423899407)`,
                    },
                    { quoted: msg }
                );
                return;
            }

            // Natural "mujhe gana chahiye" / "video chahiye" style request.
            // If the name/link is already in this same message (e.g. "song
            // download moonrise"), skip asking and search directly. Only
            // ask "which one?" when nothing usable is left after stripping
            // the trigger words.
            if (canConverse && !msg.key.fromMe && text.trim() && isDownloadRequest(text)) {
                const explicitVideo = /\bvideo\b/i.test(text);
                const extractedQuery = extractDownloadQuery(text);
                if (extractedQuery.length >= 2) {
                    await commandList.startYtFlow(sock, {
                        from,
                        msg,
                        query: extractedQuery,
                        wantsVideo: explicitVideo ? true : null,
                        config,
                    });
                    return;
                }
                setPending(pendingSongRequest, from);
                await sock.sendMessage(from, {
                    text: preferEnglishReply(text)
                        ? "🎵 Sure! Which song or video do you need? Send the name or a link."
                        : "🎵 Zaroor! Konsa gana ya video chahiye? Naam ya link bhej dein.",
                }, { quoted: msg });
                return;
            }

            // Natural "voice note bana do" style request — ask for the
            // text, then actually generate it (handled by the
            // pendingTTSRequest check above).
            if (canConverse && !msg.key.fromMe && text.trim() && isTtsRequest(text)) {
                setPending(pendingTTSRequest, from);
                await sock.sendMessage(from, {
                    text: preferEnglishReply(text)
                        ? "🎙️ Sure! What text should I turn into a voice note? Type it out."
                        : "🎙️ Theek hai! Kaunsa text voice note mein chahiye? Likh dein.",
                }, { quoted: msg });
                return;
            }

            // Natural "pdf bana do" / "slides bhej do" — actually builds and
            // sends the PDF/PPTX instead of only talking about it.
            // Convert first: "is document ko word mein convert karo" is a
            // conversion order, not a request for a brand-new document.
            const convertIntent = detectConvertIntent(text, msg);
            if (canConverse && !msg.key.fromMe && text.trim() && convertIntent) {
                const commandsModule = require("./commands");
                await commandsModule.convertDocumentFlow(sock, { from, msg, config, target: convertIntent.target });
                return;
            }

            const docIntent = detectDocIntent(text);
            if (canConverse && !msg.key.fromMe && text.trim() && docIntent) {
                const commandsModule = require("./commands");
                const DOC_STOPWORDS = /^(tha|thi|the|hai|hain|ho|kar|ka|ki|ke|na|ne|ko|se|me|mein|mai|ab|to|bhi|aur|or|and|wala|wali|ek|aik|do|de|den|plz|please)$/i;
                const topic = docIntent.topic;
                if (topic && topic.length >= 2 && !DOC_STOPWORDS.test(topic)) {
                    if (docIntent.kind === "pdf") {
                        await commandsModule.makePdfFromTopic(sock, { from, msg, config, topic });
                    } else if (docIntent.kind === "word") {
                        await commandsModule.makeWordFromTopic(sock, { from, msg, config, topic });
                    } else {
                        await commandsModule.makeSlidesFromTopic(sock, { from, msg, config, topic });
                    }
                } else {
                    pendingDocRequest.set(from, { kind: docIntent.kind, ts: Date.now() });
                    setTimeout(() => {
                        const e = pendingDocRequest.get(from);
                        if (e && Date.now() - e.ts >= PENDING_INTENT_TTL) pendingDocRequest.delete(from);
                    }, PENDING_INTENT_TTL);
                    await sock.sendMessage(from, {
                        text: docIntent.kind === "pdf"
                            ? "📄 Zaroor! Kis topic par PDF banaun? Topic likh dein."
                            : docIntent.kind === "word"
                                ? "📝 Zaroor! Kis topic par Word file banaun? Topic likh dein."
                                : "📊 Zaroor! Kis topic par slides banaun? Topic likh dein.",
                    }, { quoted: msg });
                }
                return;
            }

            // Natural "image bana do" / "picture chahiye" style request —
            // ask what kind of image, then actually generate it (handled by
            // the pendingImg check above).
            if (canConverse && !msg.key.fromMe && text.trim() && isImageRequest(text)) {
                const subject = extractImagePrompt(text);
                if (subject.length >= 2) {
                    // Subject already given ("cat ki image bana do") — let the
                    // model rewrite the whole request into a clean English
                    // prompt (so "new year wali picture" doesn't turn into
                    // "new year" + a random girl photo), then send it.
                    const imagePrompt = await buildImagePrompt(text);
                    await commandList.fetchOrGenerateImage(sock, from, msg, imagePrompt || subject);
                    memory.setLastAction(from, { type: "image", summary: imagePrompt || subject });
                    return;
                }
                commandList.pendingImage.set(from, Date.now());
                setTimeout(() => {
                    const ts = commandList.pendingImage.get(from);
                    if (ts && Date.now() - ts >= PENDING_INTENT_TTL) commandList.pendingImage.delete(from);
                }, PENDING_INTENT_TTL);
                await sock.sendMessage(from, {
                    text: preferEnglishReply(text)
                        ? "🖼️ Sure! What should the image be of? Tell me what you need."
                        : "🖼️ Zaroor! Kis cheez ki image chahiye? Naam bata dein.",
                }, { quoted: msg });
                return;
            }

            // Natural "mausam kaisa hai" / "weather kya hai" style request —
            // runs the real .weather command directly.
            if (canConverse && !msg.key.fromMe && text.trim() && isWeatherRequest(text)) {
                const weatherCmd = commands.get("weather");
                if (weatherCmd) {
                    const cityMatch = text.match(/\b(?:mausam|weather|temperature)\b\s*(?:of|mein|ka|main)?\s*([a-zA-Z\u0600-\u06FF]{2,30})?/i);
                    const cityArg = cityMatch?.[1]?.trim();
                    await weatherCmd.execute(sock, { from, args: cityArg ? [cityArg] : [], msg, config });
                    return;
                }
            }

            // AI auto-chat: reply like an assistant to private messages only
            // (not groups, not your own outgoing messages, not empty text).
            // No canned "I'm an AI" intro here on purpose — the bot should
            // just chat naturally like a person. AI_PERSONA (config.js)
            // already tells the model itself to mention .menu for downloads
            // and to hand out the owner's number only if directly asked/urgent.
            if (
                canConverse &&
                !msg.key.fromMe &&
                text.trim() &&
                (config.CHATBOT === "on" || config.CHATBOT === "true" || config.CHATBOT === true)
            ) {
                const lastReply = aiCooldown.get(from) || 0;
                if (Date.now() - lastReply < AI_COOLDOWN_MS) return;
                aiCooldown.set(from, Date.now());

                const answer = await getAiReply(text, from, sock, msg);
                if (answer) {
                    if (isStale()) {
                        console.log(`⏭️ AI reply skipped (stale) | from=${from} | newer message already queued | was answering="${String(text).slice(0, 60)}"`);
                        return;
                    }
                    await sock.sendPresenceUpdate("composing", from).catch(() => {});
                    await new Promise((r) => setTimeout(r, 800));
                    await sock.sendMessage(from, { text: answer }, { quoted: msg });
                    memory.setLastAction(from, { type: "text", summary: String(answer).slice(0, 200) });
                }
            }
            return;
        }

        // Show typing/recording indicator if enabled
        try {
            if (config.AUTO_TYPING === "true" || config.AUTO_TYPING === true) {
                await sock.sendPresenceUpdate("composing", from);
            } else if (config.AUTO_RECORDING === "true" || config.AUTO_RECORDING === true) {
                await sock.sendPresenceUpdate("recording", from);
            }
        } catch {}

        const args = text.slice(PREFIX.length).trim().split(/ +/);
        const commandName = args.shift().toLowerCase();
        const command = commands.get(commandName);

        console.log(`🔎 Parsed command: "${commandName}" | found: ${!!command}`);

        if (!command) return;

        // Type-based react — always ON. Reacts with an emoji that matches the
        // command's type, using command.name so all aliases (.ai/.ask)
        // react the same way.
        if (!msg.key.fromMe) {
            const reactEmoji = TYPE_REACT_MAP[command.name] || DEFAULT_COMMAND_REACT;
            await sock.sendMessage(from, {
                react: { text: reactEmoji, key: msg.key },
            }).catch(() => {});
        }

        try {
            await command.execute(sock, {
                from,
                isGroup,
                args,
                text,
                msg,
                config,
                allCommands: commandList,
            });
        } catch (err) {
            console.log(`❌ Error running command "${commandName}":`, err.message);
            await sock.sendMessage(from, {
                text: `❌ Command mein error aaya: ${err.message}\n\n🛠️ Agar yeh problem barqarar rahe to developer ko batayein: wa.me/923423899407`,
            });
        }
    }

    // ============================================
    // Welcome / Goodbye messages
    // ============================================
    sock.ev.on("group-participants.update", async (update) => {
        if (sockRef !== sock) return;
        if (config.WELCOME !== "true" && config.WELCOME !== true) return;

        const groupMeta = await sock.groupMetadata(update.id).catch(() => null);
        const groupName = groupMeta?.subject || "the group";

        for (const participant of update.participants) {
            const name = participant.split("@")[0];

            if (update.action === "add") {
                const template = config.WELCOME_MSG || "👋 Welcome @{name} to *{group}*!";
                const finalText = template.replace("{name}", `@${name}`).replace("{group}", groupName);
                await sock.sendMessage(update.id, {
                    text: finalText,
                    mentions: [participant],
                });
            } else if (update.action === "remove") {
                const template = config.GOODBYE_MSG || "👋 @{name} left *{group}*. Goodbye!";
                const finalText = template.replace("{name}", `@${name}`).replace("{group}", groupName);
                await sock.sendMessage(update.id, {
                    text: finalText,
                    mentions: [participant],
                });
            }
        }
    });

    // ============================================
    // Anti-Call - reject incoming calls if enabled
    // ============================================
    sock.ev.on("call", async (calls) => {
        if (sockRef !== sock) return;
        if (config.ANTI_CALL !== "true" && config.ANTI_CALL !== true) return;
        for (const call of calls) {
            const callerJid = call.from;
            if (!callerJid || call.status !== "offer") continue;
            try {
                await sock.rejectCall(call.id, callerJid);
                const msgText = config.REJECT_MSG || "📵 Calls are not allowed. Your call was rejected.";
                await sock.sendMessage(callerJid, { text: msgText });
            } catch {}
        }
    });

    // ============================================
    // Admin Action notifications (promote/demote)
    // ============================================
    sock.ev.on("group-participants.update", async (update) => {
        if (sockRef !== sock) return;
        if (config.ADMIN_ACTION === "true" || config.ADMIN_ACTION === true) {
            if (update.action === "promote" || update.action === "demote") {
                const names = update.participants.map((p) => p.split("@")[0]).join(", ");
                await sock.sendMessage(update.id, {
                    text: `⚙️ ${names} was ${update.action}d.`,
                }).catch(() => {});
            }
        }
    });

    return sock;
}

// ============================================
// Minimal HTTP server bound to PORT (Hostinger VPS / Docker / PM2) for
// health checks and browser-based WhatsApp linking.
//
// When no SESSION_ID env var is set yet ("bootstrap mode"), these routes
// let you link the bot without an interactive terminal:
//   /qr                     -> live QR code (scan from WhatsApp > Linked Devices)
//   /pair?number=9234...    -> pairing code for that number
//   /session                -> once linked, the SESSION_ID string to save in .env
// They stop responding once SESSION_ID is set, so nothing stays exposed.
// Optional LINK_TOKEN env var: when set, these three routes require
// ?token=<LINK_TOKEN> — recommended on a public VPS IP.
// ============================================
const http = require("http");
const PORT = process.env.PORT || 9090;
const BOOTSTRAP_MODE = !(config.SESSION_ID || process.env.SESSION_ID);

function serveQrPage(res, linkToken, config) {
    const pairHref = `/pair?number=${encodeURIComponent(normalizePairNumber(config.OWNER_NUMBER || ""))}&token=${encodeURIComponent(linkToken)}`;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Tasmee AI - WhatsApp QR</title>
<style>
body{font-family:system-ui,Segoe UI,Arial,sans-serif;background:#0b0f14;color:#e6edf3;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;text-align:center}
h2{margin:0 0 14px;font-size:18px;font-weight:600}
#qr{width:300px;height:300px;background:#fff;border-radius:12px;padding:10px;box-sizing:border-box}
#msg{margin-top:10px;font-size:14px;opacity:.85;min-height:20px}
a{color:#58a6ff}
.hint{margin-top:8px;font-size:13px;opacity:.65;max-width:340px}
</style></head>
<body>
<h2>Tasmee Advanced WhatsApp Assistant</h2>
<img id="qr" alt="QR loading...">
<div id="msg">QR load ho raha hai...</div>
<div class="hint">Page khud har 4 second me QR refresh karta hai. WhatsApp &gt; Linked Devices &gt; Link a device se foran scan karo.</div>
<div class="hint">QR scan na ho to: <a href="${pairHref}">Pairing code se link karo</a></div>
<script>
const TOKEN = ${JSON.stringify(linkToken)};
const img = document.getElementById("qr");
const msg = document.getElementById("msg");
let busy = false;
let timer = null;
async function load() {
  if (busy) return;
  busy = true;
  try {
    const r = await fetch("/qr?png=1&token=" + encodeURIComponent(TOKEN) + "&t=" + Date.now(), { cache: "no-store" });
    const ct = r.headers.get("content-type") || "";
    if (ct.startsWith("image/")) {
      const blob = await r.blob();
      if (img.dataset.url) URL.revokeObjectURL(img.dataset.url);
      const u = URL.createObjectURL(blob);
      img.dataset.url = u;
      img.src = u;
      img.style.display = "block";
      msg.textContent = "QR fresh hai - abhi scan karo (har 4s me refresh hota hai)";
      schedule(4000);
    } else {
      const t = await r.text();
      img.style.display = "none";
      msg.textContent = t;
      schedule(3000);
    }
  } catch (e) {
    msg.textContent = "Network error: " + e.message + " - retry ho raha hai...";
    schedule(3000);
  }
  busy = false;
}
function schedule(ms) { if (timer) clearTimeout(timer); timer = setTimeout(load, ms); }
load();
</script></body></html>`);
}


http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    const linkToken = process.env.LINK_TOKEN || "";
    if (BOOTSTRAP_MODE && ["/qr", "/pair", "/session"].includes(url.pathname) && linkToken) {
        if (url.searchParams.get("token") !== linkToken) {
            res.writeHead(403, { "Content-Type": "text/plain" });
            return res.end("Forbidden: add ?token=<LINK_TOKEN> to the URL.");
        }
    }

    if (BOOTSTRAP_MODE && url.pathname === "/qr") {
        // ?png=1 -> raw QR image (used by the auto-refresh page below and by
        // scripts). Anything else -> an HTML page that reloads the QR every
        // 12s, because WhatsApp QR codes expire after ~20s and a static PNG
        // just shows "QR expired" on the phone.
        const wantsPng = url.searchParams.get("png") === "1";
        if (!wantsPng) return serveQrPage(res, linkToken, config);
        if (!sockRef) {
            res.writeHead(200, { "Content-Type": "text/plain" });
            return res.end("Bot is still starting up, refresh this page in a few seconds.");
        }
        if (isCredsLinked(sockRef.authState.creds)) {
            res.writeHead(200, { "Content-Type": "text/plain" });
            return res.end("Already linked to WhatsApp. Visit /session to get your SESSION_ID.");
        }
        if (sockRef.authState.creds.pairingCode) {
            // Pairing-code flow is live on this socket — no QR until it times out.
            res.writeHead(200, { "Content-Type": "text/plain" });
            return res.end("Pairing code active hai. Phone par code enter karo, ya ~60s mein code expire hone par fresh QR khud aa jayega.");
        }
        // latestQR is cleared on close/rotation by the socket handlers, so a
        // present value is always the QR of the socket that is live right now.
        if (!latestQR) {
            res.writeHead(200, { "Content-Type": "text/plain" });
            return res.end("Naya QR ban raha hai, 2 second mein khud aa jayega...");
        }
        try {
            const QRCode = require("qrcode");
            const pngBuffer = await QRCode.toBuffer(latestQR, { width: 320 });
            res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
            return res.end(pngBuffer);
        } catch (err) {
            res.writeHead(500, { "Content-Type": "text/plain" });
            return res.end(`Failed to render QR: ${err.message}`);
        }
    }

    if (BOOTSTRAP_MODE && url.pathname === "/pair") {
        if (!sockRef) {
            res.writeHead(200, { "Content-Type": "text/plain" });
            return res.end("Bot is still starting up, refresh this page in a few seconds.");
        }
        if (isCredsLinked(sockRef.authState.creds)) {
            res.writeHead(200, { "Content-Type": "text/plain" });
            return res.end("Already linked to WhatsApp. Visit /session to get your SESSION_ID.");
        }
        try {
            const rawNumber = url.searchParams.get("number") || config.OWNER_NUMBER;
            const number = normalizePairNumber(rawNumber);
            if (!number) {
                res.writeHead(400, { "Content-Type": "text/plain" });
                return res.end("Number galat hai. Example: /pair?number=923216452407");
            }
            console.log(`🔗 Pairing code request | raw=${rawNumber} | normalized=${number}`);
            const code = await sockRef.requestPairingCode(number);
            // The QR on the page is meaningless while a pairing code is pending.
            latestQR = null;
            latestQRAt = 0;
            res.writeHead(200, { "Content-Type": "text/plain" });
            return res.end(
                `Pairing code for ${number}: ${code}\n\n` +
                `Open WhatsApp > Linked Devices > Link with phone number > enter this code.\n` +
                `Once linked, visit /session to get your SESSION_ID for Hostinger .env.`
            );
        } catch (err) {
            res.writeHead(500, { "Content-Type": "text/plain" });
            return res.end(`Failed to generate pairing code: ${err.message}`);
        }
    }

    if (BOOTSTRAP_MODE && url.pathname === "/session") {
        const credsPath = path.join(SESSION_FOLDER, "creds.json");
        const linked = sockRef && isCredsLinked(sockRef.authState.creds);
        if (!linked || !fs.existsSync(credsPath)) {
            res.writeHead(200, { "Content-Type": "text/plain" });
            return res.end("Not linked yet. Visit /pair first and complete linking in WhatsApp.");
        }
        const raw = fs.readFileSync(credsPath, "utf-8");
        const sessionId = Buffer.from(raw, "utf-8").toString("base64");
        res.writeHead(200, { "Content-Type": "text/plain" });
        return res.end(
            `Copy this value into SESSION_ID in your Hostinger .env file, then run: pm2 restart Tasmee-Ai-Bot\n\n${sessionId}\n`
        );
    }

    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Tasmee-Ai-Bot is running.");
}).listen(PORT, () => {
    console.log(`🌐 Health-check server listening on port ${PORT}`);
    if (BOOTSTRAP_MODE) {
        console.log("ℹ️  No SESSION_ID set — visit /qr (scan) or /pair (code) on this server's URL to link WhatsApp from a browser.");
    }
});

// Hostinger's Node supervisor stops the app after 300s with no HTTP request
// hitting its proxy ("lsnode: no request in 300 seconds, exit."). A loopback
// hit to 127.0.0.1 does NOT count — only requests through the public domain
// do. So we hit our own public URL every 60s, plus loopback as a backup.
// The hPanel cron (*/2) is the third line: it wakes the app if it was killed.
const https = require("https");
const KEEPALIVE_INTERVAL_MS = 60 * 1000;
const KEEPALIVE_PUBLIC_URL = process.env.KEEPALIVE_URL || "https://bot.streamharbortv.com/";
let keepaliveFailStreak = 0;

function keepaliveDone(ok, tag, err) {
    if (ok) {
        if (keepaliveFailStreak) console.log(`🫀 Keepalive ok (${tag}) after ${keepaliveFailStreak} failure(s)`);
        keepaliveFailStreak = 0;
        return;
    }
    keepaliveFailStreak++;
    if (keepaliveFailStreak === 1 || keepaliveFailStreak % 10 === 0) {
        console.log(`💔 Keepalive fail (${tag}) x${keepaliveFailStreak}: ${err?.message || err}`);
    }
}

function pingOnce() {
    try {
        const req = https.get(KEEPALIVE_PUBLIC_URL, { timeout: 15000 }, (res) => {
            res.resume();
            res.on("end", () => keepaliveDone(res.statusCode >= 200 && res.statusCode < 500, "public", `HTTP ${res.statusCode}`));
        });
        req.on("timeout", () => req.destroy(new Error("timeout")));
        req.on("error", (e) => keepaliveDone(false, "public", e));
    } catch (e) {
        keepaliveDone(false, "public", e);
    }
    try {
        const req = http.get({ host: "127.0.0.1", port: PORT, path: "/", timeout: 10000 }, (res) => res.resume());
        req.on("timeout", () => req.destroy());
        req.on("error", () => {});
    } catch {}
}

setInterval(pingOnce, KEEPALIVE_INTERVAL_MS);
setTimeout(pingOnce, 15000);

// ============================================
// Single-instance guard.
// Hostinger's Node supervisor can leave TWO copies of index.js alive after a
// deploy. Both read the same SESSION_ID, both open a WhatsApp socket, and each
// new connect kicks the other — an endless 440 "conflict" reconnect loop and
// the bot never stays online. Only the lock holder talks to WhatsApp; the
// other copy stays alive for HTTP health checks and takes over if the leader
// dies (crash, kill, deploy).
// ============================================
const INSTANCE_LOCK = path.join(os.tmpdir(), "tasmee-bot-streamharbortv.lock");
const INSTANCE_HEARTBEAT_MS = 15000; // leader touches the lock this often
const INSTANCE_STALE_MS = 90000;     // no touch for this long = hung leader, take over

function readLockPid() {
    try {
        const pid = parseInt(fs.readFileSync(INSTANCE_LOCK, "utf-8").trim(), 10);
        return Number.isFinite(pid) && pid > 0 ? pid : 0;
    } catch {
        return 0;
    }
}

function pidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === "EPERM"; // exists but owned by someone else
    }
}

// True only when another LIVE process clearly owns the lock.
function lockHeldByOther() {
    let stat;
    try {
        stat = fs.statSync(INSTANCE_LOCK);
    } catch {
        return false;
    }
    const pid = readLockPid();
    if (pid === process.pid) return false;
    const age = Date.now() - stat.mtimeMs;
    if (!pid) return age < 10000;        // file just created, owner still writing its pid
    if (!pidAlive(pid)) return false;    // owner is gone
    return age <= INSTANCE_STALE_MS;     // alive owner with a fresh heartbeat
}

function tryAcquireLock() {
    try {
        const fd = fs.openSync(INSTANCE_LOCK, "wx"); // atomic: exactly one winner
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
        return true;
    } catch (e) {
        if (e.code !== "EEXIST") return false;
    }
    if (lockHeldByOther()) return false;
    try {
        fs.unlinkSync(INSTANCE_LOCK); // stale lock from a dead/hung process
    } catch {}
    try {
        const fd = fs.openSync(INSTANCE_LOCK, "wx");
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
        return true;
    } catch {
        return false; // lost the race to the other copy
    }
}

let lockHeartbeat = null;
function startLockHeartbeat() {
    if (lockHeartbeat) return;
    lockHeartbeat = setInterval(() => {
        if (readLockPid() !== process.pid) return;
        try {
            const now = new Date();
            fs.utimesSync(INSTANCE_LOCK, now, now);
        } catch {}
    }, INSTANCE_HEARTBEAT_MS);
    lockHeartbeat.unref();
}

function releaseLock() {
    if (readLockPid() === process.pid) {
        try {
            fs.unlinkSync(INSTANCE_LOCK);
        } catch {}
    }
}
process.on("exit", releaseLock);

// Kill leftover copies of this app from an earlier deploy / supervisor
// double-start. Only plain node processes whose argv points at this app's
// index.js are touched — never the supervisor, never our parent.
function killDuplicateAppProcesses() {
    if (!fs.existsSync("/proc")) return; // Linux only (Hostinger)
    const self = process.pid;
    const parent = process.ppid;
    let entries = [];
    try {
        entries = fs.readdirSync("/proc");
    } catch {
        return;
    }
    for (const name of entries) {
        if (!/^\d+$/.test(name)) continue;
        const pid = parseInt(name, 10);
        if (pid === self || pid === parent) continue;
        let cmd = "";
        try {
            cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8").replace(/\0/g, " ").trim();
        } catch {
            continue;
        }
        if (!cmd) continue;
        const base = path.basename(cmd.split(" ")[0] || "");
        if (base !== "node" && base !== "nodejs") continue;
        if (!/bot\.streamharbortv\.com/.test(cmd) || !/index\.js/.test(cmd)) continue;
        try {
            process.kill(pid, "SIGTERM");
            console.log(`🧹 Purana duplicate bot process (pid ${pid}) band kiya — session conflict khatam.`);
        } catch {}
    }
}

let botStarted = false;
function becomeLeader() {
    startLockHeartbeat();
    if (botStarted) return;
    botStarted = true;
    killDuplicateAppProcesses();
    startBot().catch((err) => console.log("❌ Initial startBot failed:", err?.message || err));
}

console.log(`🚀 Tasmee-Ai-Bot starting | pid=${process.pid} | node=${process.version}`);
if (tryAcquireLock()) {
    console.log(`🔒 Instance lock mila (pid ${process.pid}) — WhatsApp connection is process ki.`);
    becomeLeader();
} else {
    console.log(
        `🔒 Doosra instance (pid ${readLockPid()}) pehle se chal raha hai — ye copy sirf HTTP health check serve karegi, WhatsApp connect nahi karegi.`
    );
    const takeover = setInterval(() => {
        if (botStarted) {
            clearInterval(takeover);
            return;
        }
        if (tryAcquireLock()) {
            clearInterval(takeover);
            console.log(`🔒 Leader gaya — ye process (pid ${process.pid}) ab WhatsApp connect kar raha hai.`);
            becomeLeader();
        }
    }, 5000);
}

// ============================================
// Keep yt-dlp itself up to date automatically. YouTube changes its
// anti-bot checks constantly, and an old yt-dlp binary is one of the
// most common reasons downloads suddenly start failing with
// "Sign in to confirm you're not a bot" even with fresh cookies — the
// Dockerfile only pulls "latest" once, at image build time, and then
// it's frozen until the image is rebuilt. This runs an update on
// startup and once a day after that so it never silently goes stale
// on a long-running server.
// ============================================
// yt-dlp: Hostinger has no system binary and no shell, so lib/binaries.js
// downloads the standalone GitHub release into ./bin on first start, then
// self-updates once a day. Commands that need yt-dlp also await ensureYtDlp(),
// so a cold start or a blocked download self-heals on the next attempt.
binaries.ensureYtDlp().catch(() => {});
setInterval(() => binaries.updateYtDlp(), 24 * 60 * 60 * 1000).unref();
