// ============================================
// lib/memory.js - Short-term per-user conversation memory
//
// Remembers a small amount of recent conversation + simple facts
// (like the user's name) per WhatsApp chat, so the AI can hold a
// natural conversation instead of repeating itself or forgetting
// who it's talking to mid-chat.
//
// Memory window: 24 hours. A chat keeps its recent history + remembered
// name for a full day of idle time, then resets on the next message.
// The file is also pruned on every save so expired chats never pile up.
// ============================================

const fs = require("fs");
const path = require("path");

const MEMORY_FILE = path.join(__dirname, "..", "data", "memory.json");
const DATA_DIR = path.join(__dirname, "..", "data");

// How long a chat can sit idle before its memory is forgotten (24 hours).
const MEMORY_EXPIRY_MS = 24 * 60 * 60 * 1000;

// How many messages (user+assistant combined) to keep per chat.
// 20 = last 10 exchanges, enough for the assistant to hold context.
const MAX_HISTORY = 20;

let memory = {};

function load() {
    try {
        if (fs.existsSync(MEMORY_FILE)) {
            memory = JSON.parse(fs.readFileSync(MEMORY_FILE, "utf-8"));
        }
    } catch {
        memory = {};
    }
}
load();

function isExpired(entry) {
    return !entry || Date.now() - entry.lastActive > MEMORY_EXPIRY_MS;
}

// Drops every chat whose 24h window has elapsed so the JSON file stays
// bounded even when hundreds of different numbers message the bot.
function pruneExpired() {
    const now = Date.now();
    for (const id of Object.keys(memory)) {
        if (!memory[id] || now - (memory[id].lastActive || 0) > MEMORY_EXPIRY_MS) {
            delete memory[id];
        }
    }
}

function save() {
    try {
        pruneExpired();
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(MEMORY_FILE, JSON.stringify(memory, null, 2));
    } catch {
        // memory is best-effort; never crash the bot over this
    }
}

// Roman Urdu + English patterns for picking up a stated name.
// Deliberately conservative — only grabs a single clean word so we
// don't accidentally store a whole sentence as someone's "name".
const NAME_PATTERNS = [
    /\bmera\s+naam\s+([a-zA-Z\u0600-\u06FF]{2,20})\b/i,
    /\bmy\s+name\s+is\s+([a-zA-Z]{2,20})\b/i,
    /\bmujhe\s+([a-zA-Z\u0600-\u06FF]{2,20})\s+kehte\s*hain\b/i,
    /\bi\s*'?am?\s+([a-zA-Z]{2,20})\s*(?:hoon|hun|here)?\b/i,
];

// Words that show the sender is ASKING something ("tell me my name")
// rather than STATING their name. If one of these follows the matched
// pattern, it's a question — never store it as a name.
const QUESTION_WORDS = new Set([
    "batao", "btao", "btio", "bataye", "bata", "kya", "kia", "hai", "hy",
    "kaun", "hoga", "kero", "karo", "please", "plz",
]);

function extractName(text) {
    for (const re of NAME_PATTERNS) {
        const m = text.match(re);
        if (m && m[1]) {
            const candidate = m[1].trim();
            if (QUESTION_WORDS.has(candidate.toLowerCase())) continue; // it's a question, not a name
            return candidate;
        }
    }
    return null;
}

// Returns { name, history } for a given chat id. Auto-resets if expired.
function getContext(id) {
    const entry = memory[id];
    if (isExpired(entry)) {
        delete memory[id];
        return { name: null, history: [], lastAction: null };
    }
    return { name: entry.name || null, history: entry.history || [], lastAction: entry.lastAction || null };
}

// ============================================
// LAST ACTION — what the bot itself just sent in this chat (image, voice
// note, document, download, ...). Without this, a follow-up like "ye kya
// hai?" or "isko dobara bhejo" had no idea what the bot had just delivered
// because only text exchanges were stored in history.
// ============================================
const LAST_ACTION_TTL_MS = 30 * 60 * 1000; // 30 minutes

function setLastAction(id, action) {
    if (!id || !action) return;
    if (isExpired(memory[id])) delete memory[id];
    if (!memory[id]) memory[id] = { name: null, history: [] };
    memory[id].lastActive = Date.now();
    memory[id].lastAction = {
        type: String(action.type || "action"),
        summary: String(action.summary || "").slice(0, 300),
        ts: Date.now(),
    };
    save();
}

function getLastAction(id) {
    const entry = memory[id];
    if (isExpired(entry) || !entry.lastAction) return null;
    if (Date.now() - (entry.lastAction.ts || 0) > LAST_ACTION_TTL_MS) return null;
    return entry.lastAction;
}

// Call after every AI exchange to store it + refresh the idle timer.
function remember(id, userText, botReply) {
    if (isExpired(memory[id])) delete memory[id];
    if (!memory[id]) memory[id] = { name: null, history: [] };

    const entry = memory[id];
    entry.lastActive = Date.now();

    const name = extractName(userText);
    if (name) entry.name = name;

    entry.history.push({ role: "user", content: userText });
    entry.history.push({ role: "assistant", content: botReply });
    if (entry.history.length > MAX_HISTORY) {
        entry.history = entry.history.slice(-MAX_HISTORY);
    }

    save();
    try { observeExchange(id, userText, botReply); } catch { /* learning is best-effort */ }
}

function forget(id) {
    delete memory[id];
    save();
}

// ============================================
// AUTO-LEARN — the bot improves itself from the chats it has.
//
// Two bounded stores in data/learned.json:
//   users[id] = { lang, avgLen, msgs, lessons: [{ ts, text }] }
//   global    = [{ ts, text }]      (shared lessons / .learn notes)
//
// A "lesson" is written when the person corrects the bot ("aisa nahi",
// "galat hai", "wrong", "not like that" ...). The next replies get these
// injected into the system prompt, so the same mistake is not repeated.
// The style profile (language + typical message length) lets the bot match
// the person's tone without being told every time.
// ============================================

const LEARNED_FILE = path.join(DATA_DIR, "learned.json");
const MAX_USERS_TRACKED = 300;
const MAX_LESSONS_PER_USER = 8;
const MAX_GLOBAL_LESSONS = 30;
const LESSON_MAX_CHARS = 240;
const LESSON_TTL_MS = 45 * 24 * 60 * 60 * 1000; // 45 days
const LEARNED_PRUNE_MS = 7 * 24 * 60 * 60 * 1000; // drop users idle 7 days

let learned = { users: {}, global: [] };

function loadLearned() {
    try {
        if (fs.existsSync(LEARNED_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(LEARNED_FILE, "utf-8"));
            if (parsed && typeof parsed === "object") {
                learned = {
                    users: parsed.users && typeof parsed.users === "object" ? parsed.users : {},
                    global: Array.isArray(parsed.global) ? parsed.global : [],
                };
            }
        }
    } catch {
        learned = { users: {}, global: [] };
    }
}
loadLearned();

function saveLearned() {
    try {
        const now = Date.now();
        // Drop users that have been silent for a week.
        for (const id of Object.keys(learned.users)) {
            const u = learned.users[id];
            if (!u || now - (u.lastSeen || 0) > LEARNED_PRUNE_MS) delete learned.users[id];
        }
        // Hard cap on tracked users: keep the most recently seen.
        const ids = Object.keys(learned.users);
        if (ids.length > MAX_USERS_TRACKED) {
            ids.sort((a, b) => (learned.users[a].lastSeen || 0) - (learned.users[b].lastSeen || 0));
            for (const id of ids.slice(0, ids.length - MAX_USERS_TRACKED)) delete learned.users[id];
        }
        const pruneLessons = (arr) =>
            (arr || []).filter((l) => l && l.text && now - (l.ts || 0) <= LESSON_TTL_MS);
        for (const id of Object.keys(learned.users)) {
            const u = learned.users[id];
            u.lessons = pruneLessons(u.lessons).slice(-MAX_LESSONS_PER_USER);
        }
        learned.global = pruneLessons(learned.global).slice(-MAX_GLOBAL_LESSONS);
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(LEARNED_FILE, JSON.stringify(learned, null, 2));
    } catch {
        // best-effort, never crash the bot over learning data
    }
}

// Phrases that mean "you got it wrong / do it differently". Kept specific
// so ordinary "nahi" answers ("nahi, yeh chahiye") don't pollute lessons.
const CORRECTION_REGEX =
    /\b(aisa\s*nahi|aise\s*nahi|aisay\s*nahi|ye\s*galat|yeh\s*galat|galat\s*(hai|hy|he)|wrong\s*(hai|hy|answer|jawab)?|not\s+like\s+that|that'?s\s+wrong|incorrect|ye\s*sahi\s*nahi|yeh\s*sahi\s*nahi|sahi\s*nahi\s*(hai|hy)|matlab\s*aisa\s*nahi|maine\s*aisa\s*nahi\s*kaha|didn'?t\s+ask\s+that|aisa\s*kyun|ye\s*kaise\s*likha|dobara\s*(likho|likh|batao|samjho)|phir\s*se\s*(likho|likh|batao))\b/i;

function isCorrection(text) {
    return CORRECTION_REGEX.test(String(text || ""));
}

// Rough language guess from the script/words used. Roman Urdu is detected
// by common function words that English doesn't use.
const ROMAN_URDU_HINTS =
    /\b(hai|hy|hain|nahi|nai|kya|kia|mujhe|mujhay|muje|aap|ap|tum|ka|ki|ke|ko|se|mein|main|karo|kardo|batao|btao|chahiye|acha|accha|theek|thik|salam|kaise|kese|kyun|kyu|haan|ji|wala|wali|kuch|kuchh|bahut|bohat|bhai|yaar)\b/i;
const URDU_SCRIPT = /[\u0600-\u06FF]/;
const PUNJABI_HINTS = /\b(ki\s*pai|kivein|kive|changa|vadiya|sohna|sohni|tenu|menu|sanu|tuhada|tuhadi|das|dasso|karo\s*ji|haanji)\b/i;

function detectLang(text) {
    const t = String(text || "");
    if (URDU_SCRIPT.test(t)) return "urdu_script";
    if (PUNJABI_HINTS.test(t)) return "punjabi";
    const words = t.split(/\s+/).filter(Boolean);
    const ru = words.filter((w) => ROMAN_URDU_HINTS.test(w)).length;
    if (words.length && ru / words.length >= 0.2) return "roman_urdu";
    return "english";
}

function cleanLesson(text) {
    return String(text || "").replace(/\s+/g, " ").trim().slice(0, LESSON_MAX_CHARS);
}

function addUserLesson(id, lessonText) {
    const text = cleanLesson(lessonText);
    if (!text) return false;
    if (!learned.users[id]) learned.users[id] = { lang: null, avgLen: 0, msgs: 0, lessons: [], lastSeen: Date.now() };
    const u = learned.users[id];
    const key = text.toLowerCase();
    if (u.lessons.some((l) => (l.text || "").toLowerCase() === key)) return false;
    u.lessons.push({ ts: Date.now(), text });
    if (u.lessons.length > MAX_LESSONS_PER_USER) u.lessons = u.lessons.slice(-MAX_LESSONS_PER_USER);
    return true;
}

function addGlobalLesson(lessonText) {
    const text = cleanLesson(lessonText);
    if (!text) return false;
    const key = text.toLowerCase();
    if (learned.global.some((l) => (l.text || "").toLowerCase() === key)) return false;
    learned.global.push({ ts: Date.now(), text });
    if (learned.global.length > MAX_GLOBAL_LESSONS) learned.global = learned.global.slice(-MAX_GLOBAL_LESSONS);
    return true;
}

// Called on every AI exchange (from remember()). Updates the style profile
// and stores a lesson when the user is correcting the bot.
function observeExchange(id, userText, botReply) {
    const t = String(userText || "").trim();
    if (!t) return;
    if (!learned.users[id]) learned.users[id] = { lang: null, avgLen: 0, msgs: 0, lessons: [], lastSeen: Date.now() };
    const u = learned.users[id];
    u.lastSeen = Date.now();
    u.lang = detectLang(t);
    const len = t.split(/\s+/).filter(Boolean).length;
    u.msgs = Math.min((u.msgs || 0) + 1, 10000);
    u.avgLen = Math.round(((u.avgLen || 0) * (u.msgs - 1) + len) / u.msgs);
    if (isCorrection(t)) {
        // The "wrong" answer is the one sent BEFORE this correction, not
        // the reply we are about to produce for the correction itself.
        const prev = String(u.lastReply || "").replace(/\s+/g, " ").trim().slice(0, 110);
        const lesson = prev
            ? `User ne is jawab par tang kiya: "${t}" — pehla jawab tha: "${prev}". Aisa dobara mat karo.`
            : `User ne kaha: "${t}" — is tarah ka jawab dobara mat dena.`;
        addUserLesson(id, lesson);
    }
    u.lastReply = String(botReply || "").replace(/\s+/g, " ").trim().slice(0, 220);
    saveLearned();
}

function getLessons(id, limit = 4) {
    const now = Date.now();
    const mine = ((learned.users[id] || {}).lessons || [])
        .filter((l) => l && l.text && now - (l.ts || 0) <= LESSON_TTL_MS)
        .slice(-limit)
        .map((l) => l.text);
    const glob = (learned.global || [])
        .filter((l) => l && l.text && now - (l.ts || 0) <= LESSON_TTL_MS)
        .slice(-Math.min(limit, 3))
        .map((l) => l.text);
    return [...glob, ...mine];
}

function getStyleHint(id) {
    const u = learned.users[id];
    if (!u || !u.msgs) return "";
    const langLabel = {
        roman_urdu: "Roman Urdu (Latin script)",
        urdu_script: "Urdu script",
        punjabi: "Punjabi (Roman)",
        english: "English",
    }[u.lang] || "Roman Urdu";
    const lenHint = u.avgLen <= 5 ? "short, to-the-point replies (their messages are short)"
        : u.avgLen >= 18 ? "a bit more detail is fine (they write longer messages)"
        : "medium-length replies";
    return `Learned style for this person: they usually write in ${langLabel}; keep answers ${lenHint}.`;
}

// Explicit .learn <note> — owner notes go global, everyone else's stay personal.
function learnNote(id, note, isGlobal = false) {
    const ok = isGlobal ? addGlobalLesson(note) : addUserLesson(id, cleanLesson(note));
    if (ok) saveLearned();
    return ok;
}

function forgetLearned(id) {
    if (id && learned.users[id]) {
        learned.users[id].lessons = [];
        saveLearned();
        return true;
    }
    return false;
}

function getLearnedStats() {
    const users = Object.keys(learned.users).length;
    const lessons = Object.values(learned.users).reduce((n, u) => n + ((u.lessons || []).length), 0);
    return { users, lessons, global: (learned.global || []).length };
}

module.exports = {
    getContext, remember, forget, setLastAction, getLastAction,
    observeExchange, getLessons, getStyleHint, learnNote, forgetLearned, getLearnedStats, isCorrection,
};
