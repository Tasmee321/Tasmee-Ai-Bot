// ============================================
// lib/tts.js - Natural text-to-speech for voice replies
// ------------------------------------------------
// Engine: Microsoft Edge neural TTS (msedge-tts) - free, no API key, real
// neural voices. This replaces the old Google translate_tts path, which
// sounded like a robot reading a document aloud (it also read out
// asterisks, bullets and links because the raw AI answer was sent to it).
//
// synthesizeSpeech() pipeline:
//   1. cleanForSpeech()   - strip markdown / emoji / links, keep only words
//   2. pickVoice()        - Urdu script   -> ur-PK-UzmaNeural (native Urdu)
//                           Roman Urdu    -> LLM transliteration to Urdu
//                                            script, then ur-PK-UzmaNeural
//                                            (if that fails, hi-IN-SwaraNeural
//                                             reads Roman Urdu clearly)
//                           Gurmukhi      -> same Urdu-script route
//                           Devanagari    -> hi-IN-SwaraNeural
//                           English       -> en-US-EmmaMultilingualNeural
//   3. Edge synth -> mp3 -> ffmpeg -> ogg/opus (a real WhatsApp PTT bubble)
//   4. If Edge fails for any reason: old Google translate_tts engine runs
//      as fallback so a voice reply still goes out.
//
// prepareVoiceReply() is what the voice-note handler in index.js calls:
// it cleans the answer and, for long answers, keeps only the opening
// sentences for speech (the full answer is then sent as text below).
// ============================================

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const config = require("../config");
const binaries = require("./binaries");
const ai = require("./agentrouter");

// ~40 seconds of speech. Anything longer is cut at a sentence boundary and
// the full answer is delivered as text right after the voice note.
const SPOKEN_MAX_CHARS = 420;
const EDGE_TIMEOUT_MS = 45000;
const TRANSLIT_TIMEOUT_MS = 12000;
const GOOGLE_CHUNK_CHARS = 180;

const VOICES = {
    ur: "ur-PK-UzmaNeural", // native Urdu (Pakistan), female, neural
    hi: "hi-IN-SwaraNeural", // Hindi - also reads Roman Urdu/Hindi clearly
    en: "en-US-EmmaMultilingualNeural", // conversational English
};

// Words that only show up in Roman Urdu (kept free of English look-alikes
// such as "main", "ka", "hi", "to", "the" so English text is never
// misread as Roman Urdu).
const ROMAN_URDU_WORDS = new Set([
    "hai", "hain", "hoon", "hun", "kya", "kyun", "kyu", "chahiye", "chaiye", "chahye",
    "karo", "kardo", "karna", "karne", "karke", "bhejo", "bhej", "dedo", "dein", "dijiye",
    "mujhe", "muje", "nahi", "nai", "acha", "accha", "theek", "thik", "zaroor", "wala", "wali",
    "mein", "aap", "tum", "aapka", "aapki", "tumhara", "kaise", "kaisay", "kaisa", "kese", "kesa",
    "batao", "bataen", "batayein", "bata", "karta", "karti", "raha", "rahi", "rahe", "tha", "thi",
    "kab", "kahan", "koi", "kuch", "bahut", "bohat", "abhi", "aaj", "kal", "matlab", "samajh",
    "suno", "bhai", "yaar", "kaam", "baat", "cheez", "ghar", "paisa", "waqt", "naam", "haan",
    "hoga", "hogi", "diya", "liya", "gaya", "gayi", "sakta", "sakti", "karein", "hain", "hona",
    "karna", "wapis", "phir", "lekin", "magar", "isliye", "kyunke", "wahan", "yahan", "udhar",
    "idhar", "batao", "chalo", "chal", "dekho", "dekh", "suna", "sun", "bolo", "bol", "poochna",
]);

const ENGLISH_WORDS = new Set([
    "the", "is", "are", "was", "were", "you", "your", "this", "that", "these", "those", "what",
    "how", "when", "where", "which", "who", "why", "please", "with", "for", "and", "but", "have",
    "has", "had", "will", "would", "can", "could", "should", "about", "from", "they", "them",
    "there", "here", "hello", "thanks", "thank", "good", "morning", "evening", "today",
    "tomorrow", "yes", "not", "it's", "don't", "doesn't", "i'm", "of", "to", "in", "on", "it",
    "be", "or", "as", "at", "by", "we", "he", "she", "his", "her", "our", "my", "me",
]);

const ROMAN_PUNJABI_WORDS = new Set([
    "tuhada", "tuhanu", "tusi", "assi", "ohna", "kithe", "kiven", "kiddan", "daso", "changa",
    "vadiya", "bhaji", "paaji", "puttar", "sanuo", "kivein", "peya", "karda", "kardi", "sri",
]);

// Which language/voice family a piece of text belongs to.
function detectSpeechLang(text) {
    const s = String(text || "");
    if (/[\u0600-\u06FF]/.test(s)) return "ur"; // Urdu / Shahmukhi Punjabi script
    if (/[\u0A00-\u0A7F]/.test(s)) return "pa"; // Gurmukhi -> converted to Urdu script for speech
    if (/[\u0900-\u097F]/.test(s)) return "hi"; // Devanagari (Hindi)
    const words = s.toLowerCase().match(/[a-z']+/g) || [];
    let urdu = 0, english = 0, punjabi = 0;
    for (const w of words) {
        if (ROMAN_PUNJABI_WORDS.has(w)) punjabi++;
        if (ROMAN_URDU_WORDS.has(w)) urdu++;
        if (ENGLISH_WORDS.has(w)) english++;
    }
    if (punjabi >= 2 && punjabi >= urdu) return "pa";
    if (urdu === 0) return "en";
    if (english >= 4 && english >= urdu * 3) return "en";
    return "ur";
}

// Turns a WhatsApp/markdown answer into plain words that sound right when
// spoken: no asterisks, no bullets, no emojis, no URLs, no code blocks.
function cleanForSpeech(raw) {
    if (!raw) return "";
    let t = String(raw);
    t = t.replace(/```[\s\S]*?```/g, " "); // fenced code is unreadable aloud
    t = t.replace(/`([^`]*)`/g, "$1"); // inline code: keep the words
    t = t.replace(/\[([^\]]+)\]\((?:https?:\/\/|\/)[^)]+\)/g, "$1"); // [label](url) -> label
    t = t.replace(/\b(?:https?:\/\/|www\.)\S+/gi, " "); // bare URLs
    t = t.replace(/\bwa\.me\/\S+/gi, " ");
    t = t.replace(/^\s{0,3}(?:#{1,6}|>+)\s*/gm, ""); // headings / quotes
    t = t.replace(/^\s{0,3}(?:[-*•●▪◦‣–—]|\d{1,2}[.)])\s+/gm, ""); // list markers
    t = t.replace(/^\s*[-=*_]{3,}\s*$/gm, " "); // horizontal rules / tables
    t = t.replace(/[*_~]+/g, ""); // markdown + WhatsApp bold/italic/strike
    t = t.replace(/\s*\|\s*/g, ", "); // table pipes
    t = t.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}\u{2B00}-\u{2BFF}\u{1F1E6}-\u{1F1FF}\u{E0020}-\u{E007F}]/gu, " "); // emoji
    t = t.replace(/\s+[—–]\s+/g, ", "); // dashes -> pause
    t = t.replace(/[ \t]+/g, " ");
    t = t.replace(/\s*\n+\s*/g, ". "); // line breaks -> sentence pauses
    t = t.replace(/(?:\.\s*){2,}/g, ". ");
    t = t.replace(/,\s*,+/g, ",");
    t = t.replace(/\s+([,.!?;:،۔؟])/g, "$1");
    t = t.replace(/^[\s.,;:،۔-]+/, "");
    t = t.replace(/\s{2,}/g, " ").trim();
    return t;
}

// Keeps the opening sentences of a long answer (cut at a real sentence
// boundary so the voice never stops mid-thought).
function shortenForSpeech(text, maxChars = SPOKEN_MAX_CHARS) {
    const s = String(text || "");
    if (s.length <= maxChars) return { text: s, truncated: false };
    const slice = s.slice(0, maxChars);
    let cut = -1;
    const re = /[.!?۔؟…](?=\s|$)/g;
    let m;
    while ((m = re.exec(slice))) cut = m.index + 1;
    if (cut < maxChars * 0.5) {
        const sp = slice.lastIndexOf(" ");
        cut = sp > 0 ? sp : maxChars;
    }
    let out = s.slice(0, cut).trim().replace(/[,،;:۔\-]+$/, "").trim();
    if (!out) out = slice.trim();
    return { text: out, truncated: true };
}

// What index.js speaks for a voice-note reply: cleaned text + length cap.
function prepareVoiceReply(answer) {
    const fullText = String(answer || "").trim();
    const clean = cleanForSpeech(fullText);
    const { text, truncated } = shortenForSpeech(clean, SPOKEN_MAX_CHARS);
    const tail = detectSpeechLang(text) === "en"
        ? " The rest of the details are in the text below."
        : " Baqi tafseel neeche text message mein hai.";
    return {
        speechText: truncated ? `${/[.!?۔؟…]$/.test(text) ? text : text + "."}${tail}` : text,
        truncated,
        fullText,
    };
}

// ---- Roman Urdu -> Urdu script (so the native Urdu voice can read it) ----
const TRANSLIT_SYSTEM =
    "You are a transliteration engine for a voice assistant. Convert the message into Urdu script (Nastaliq) exactly as an Urdu speaker would write it. " +
    "Keep English words, numbers, names and brand names in Latin script as they are. Do NOT translate, do NOT answer, do NOT explain. " +
    "Output ONLY the converted text, nothing else.";

async function toUrduScript(text) {
    if (!text || /[\u0600-\u06FF]/.test(text)) return text;
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("transliteration timeout")), TRANSLIT_TIMEOUT_MS);
    });
    try {
        const data = await Promise.race([
            ai.chat({
                model: (config && config.DEEPSEEK_MODEL) || "deepseek-v4.1-flash",
                reasoning_effort: "low",
                messages: [
                    { role: "system", content: TRANSLIT_SYSTEM },
                    { role: "user", content: text },
                ],
            }),
            timeout,
        ]);
        let out = String(data?.choices?.[0]?.message?.content || "").trim();
        out = out.replace(/^["'“”]+|["'“”]+$/g, "").trim();
        const urduChars = (out.match(/[\u0600-\u06FF]/g) || []).length;
        if (!out || urduChars < 2 || urduChars < out.length * 0.15) {
            throw new Error("transliteration output was not Urdu script");
        }
        if (out.length > text.length * 2.2 + 60) {
            throw new Error("transliteration output was too long (model answered instead of converting)");
        }
        return out;
    } finally {
        clearTimeout(timer);
    }
}

// ---- Edge neural TTS -> mp3 file inside jobDir ----
async function edgeSynthToMp3(text, voice, jobDir) {
    let MsEdgeTTS, OUTPUT_FORMAT;
    try {
        ({ MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts"));
    } catch (err) {
        throw new Error("msedge-tts module load nahi hua: " + err.message);
    }
    const tts = new MsEdgeTTS();
    let timer;
    try {
        await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
        const res = await Promise.race([
            tts.toFile(jobDir, text),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error("edge tts timeout")), EDGE_TIMEOUT_MS);
            }),
        ]);
        const filePath = (res && res.audioFilePath) || path.join(jobDir, "audio.mp3");
        if (!fs.existsSync(filePath) || fs.statSync(filePath).size < 500) {
            throw new Error("edge tts returned empty audio");
        }
        return filePath;
    } finally {
        clearTimeout(timer);
        try { tts.close(); } catch { /* socket already closed */ }
    }
}

// ---- Old Google translate_tts engine, kept only as fallback ----
async function googleSynthToMp3(text, lang, jobDir) {
    const chunks = text.match(new RegExp(`.{1,${GOOGLE_CHUNK_CHARS}}(?:\\s|$)`, "g"))?.map((s) => s.trim()).filter(Boolean) || [text];
    const chunkPaths = [];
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
        const chunkPath = path.join(jobDir, `g_${i}.mp3`);
        fs.writeFileSync(chunkPath, buf);
        chunkPaths.push(chunkPath);
    }
    if (chunkPaths.length === 1) return chunkPaths[0];
    const mergedPath = path.join(jobDir, "g_merged.mp3");
    const listPath = path.join(jobDir, "g_list.txt");
    fs.writeFileSync(listPath, chunkPaths.map((p) => `file '${p.replace(/\\/g, "/")}'`).join("\n"));
    await new Promise((resolve, reject) => {
        const proc = spawn(binaries.getFfmpegPath(), ["-y", "-f", "concat", "-safe", "0", "-i", listPath, "-c", "copy", mergedPath]);
        let stderr = "";
        proc.stderr.on("data", (d) => (stderr += d.toString()));
        proc.on("error", (err) => reject(new Error(`ffmpeg failed: ${err.message}`)));
        proc.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr.slice(-300)))));
    });
    return mergedPath;
}

function encodeOggOpus(mp3Path, oggPath) {
    return new Promise((resolve, reject) => {
        const proc = spawn(binaries.getFfmpegPath(), ["-y", "-i", mp3Path, "-c:a", "libopus", "-ar", "48000", "-ac", "1", "-application", "voip", oggPath]);
        let stderr = "";
        proc.stderr.on("data", (d) => (stderr += d.toString()));
        proc.on("error", (err) => reject(new Error(`ffmpeg failed: ${err.message}`)));
        proc.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr.slice(-300)))));
    });
}

// Shared TTS engine — turns text into an .ogg/opus voice-note buffer.
// Used by the .tts command, the text_to_voice AI tool AND the automatic
// "reply to voice notes with voice" feature in index.js.
async function synthesizeSpeech(text, langOverride) {
    const t0 = Date.now();
    const raw = String(text || "");
    const jobId = `tts_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const jobDir = path.join(os.tmpdir(), jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    try {
        const clean = cleanForSpeech(raw);
        if (!clean) throw new Error("speak karne ke liye koi text nahi mila");
        const lang = langOverride || detectSpeechLang(clean);

        let voice = VOICES.en;
        let speakText = clean;
        if (lang === "en") {
            voice = VOICES.en;
        } else if (lang === "hi") {
            voice = VOICES.hi;
        } else {
            // Urdu / Roman Urdu / Punjabi: the native Urdu voice needs Urdu script.
            if (/[\u0600-\u06FF]/.test(clean)) {
                voice = VOICES.ur;
            } else {
                try {
                    speakText = await toUrduScript(clean);
                    voice = VOICES.ur;
                } catch (err) {
                    // Swara reads Roman Urdu/Hindi clearly - far better than a
                    // robotic English voice, and no second model call needed.
                    console.log("TTS transliteration skipped:", err.message);
                    voice = VOICES.hi;
                    speakText = clean;
                }
            }
        }

        let mp3Path;
        let engine = "edge";
        try {
            mp3Path = await edgeSynthToMp3(speakText, voice, jobDir);
        } catch (edgeErr) {
            console.log(`TTS edge failed (${voice}): ${edgeErr.message} -> google fallback`);
            const gLang = lang === "en" ? "en" : lang === "hi" ? "hi" : "ur";
            mp3Path = await googleSynthToMp3(speakText, gLang, jobDir);
            engine = "google";
            voice = `translate_tts:${gLang}`;
        }

        try {
            const oggPath = path.join(jobDir, "out.ogg");
            await encodeOggOpus(mp3Path, oggPath);
            const oggBuffer = fs.readFileSync(oggPath);
            oggBuffer.mimetype = "audio/ogg; codecs=opus";
            oggBuffer.ptt = true;
            console.log(`🎙️ TTS | engine=${engine} | voice=${voice} | spoken=${speakText.length} chars | raw=${raw.length} chars | bytes=${oggBuffer.length} | ms=${Date.now() - t0}`);
            return oggBuffer;
        } catch (ffErr) {
            console.log("TTS ffmpeg step failed, sending mp3 instead:", ffErr.message);
            const mp3 = fs.readFileSync(mp3Path);
            mp3.mimetype = "audio/mpeg";
            mp3.ptt = false;
            return mp3;
        }
    } finally {
        try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
}

module.exports = {
    synthesizeSpeech,
    prepareVoiceReply,
    detectSpeechLang,
    cleanForSpeech,
    shortenForSpeech,
    toUrduScript,
    VOICES,
    SPOKEN_MAX_CHARS,
};
