// ============================================
// lib/stt.js - Speech-to-text for incoming voice notes
// ------------------------------------------------
// AgentRouter (DeepSeek V4.1 Flash) has no audio transcription endpoint
// on this account (POST /v1/audio/transcriptions -> 403), so voice notes
// are transcribed through this fallback chain:
//
//   1. Groq Whisper   - if GROQ_API_KEY / GROQ_API_KEY_2 are set (fast, free tier)
//   2. OpenAI Whisper - if OPENAI_WHISPER_API_KEY is set (paid, very accurate)
//   3. Local Whisper  - @huggingface/transformers + ffmpeg, no API key at all
//                       (default path on Hostinger; first run downloads the model)
//
// Returns the transcribed text, or null when every path failed.
// ============================================

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const config = require("../config");
const binaries = require("./binaries");

const GROQ_TRANSCRIBE_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
const OPENAI_TRANSCRIBE_URL = "https://api.openai.com/v1/audio/transcriptions";
const GROQ_WHISPER_MODEL = "whisper-large-v3-turbo";
const OPENAI_WHISPER_MODEL = "whisper-1";
const STT_TIMEOUT_MS = 90000;
const LOCAL_STT_TIMEOUT_MS = 180000;

let localPipelinePromise = null;

function getGroqKeys() {
    const keys = [];
    const names = ["GROQ_API_KEY", "GROQ_API_KEY_2", "GROQ_API_KEY_3"];
    for (const name of names) {
        const key = config[name] || process.env[name];
        if (key && !keys.includes(key)) keys.push(key);
    }
    // Legacy compatibility: before the AgentRouter switch, Groq keys were
    // stored in OPENAI_API_KEY / OPENAI_API_KEY_2..10. A Groq key starts
    // with "gsk_", so only those are picked up here.
    for (let i = 1; i <= 10; i++) {
        const name = i === 1 ? "OPENAI_API_KEY" : `OPENAI_API_KEY_${i}`;
        const key = config[name] || process.env[name];
        if (key && key.startsWith("gsk_") && !keys.includes(key)) keys.push(key);
    }
    return keys;
}

function getOpenAIKey() {
    return config.OPENAI_WHISPER_API_KEY || process.env.OPENAI_WHISPER_API_KEY || "";
}

async function transcribeViaWhisperApi(buffer, { url, key, model, label }) {
    const form = new FormData();
    form.append("file", new Blob([buffer], { type: "audio/ogg" }), "voice.ogg");
    form.append("model", model);
    form.append("response_format", "json");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STT_TIMEOUT_MS);
    try {
        const res = await fetch(url, {
            method: "POST",
            headers: { Authorization: `Bearer ${key}` },
            body: form,
            signal: controller.signal,
        });
        const raw = await res.text();
        let data = null;
        try { data = JSON.parse(raw); } catch {}
        if (!res.ok) {
            const msg = data?.error?.message || raw.slice(0, 200) || `HTTP ${res.status}`;
            throw new Error(`${label} STT error (${res.status}): ${msg}`);
        }
        return (data?.text || "").trim();
    } finally {
        clearTimeout(timer);
    }
}

// Decodes any WhatsApp audio (ogg/opus, mp3, m4a...) into the 16 kHz mono
// float32 PCM array Whisper expects. Audio is piped in/out of ffmpeg so
// nothing touches disk.
function decodeToPcm(buffer) {
    // config.FFMPEG_PATH defaults to the literal "ffmpeg" (not on Hostinger's
    // PATH), so only honour it when it is a real custom path; otherwise use
    // the bundled @ffmpeg-installer binary.
    const configured = config.FFMPEG_PATH || process.env.FFMPEG_PATH;
    const ffmpeg = (configured && configured !== "ffmpeg" ? configured : null) || binaries.getFfmpegPath();
    return new Promise((resolve, reject) => {
        const proc = spawn(ffmpeg, [
            "-hide_banner",
            "-loglevel", "error",
            "-i", "pipe:0",
            "-vn",
            "-f", "f32le",
            "-ac", "1",
            "-ar", "16000",
            "pipe:1",
        ]);
        const out = [];
        const err = [];
        proc.stdout.on("data", (d) => out.push(d));
        proc.stderr.on("data", (d) => err.push(d));
        proc.on("error", (e) => reject(new Error(`ffmpeg start nahi hua: ${e.message}`)));
        proc.on("close", (code) => {
            if (code !== 0) {
                return reject(new Error(`ffmpeg audio decode failed: ${Buffer.concat(err).toString().slice(-300)}`));
            }
            const buf = Buffer.concat(out);
            if (buf.length < 4) return reject(new Error("audio decode khali aaya"));
            // Copy into an aligned ArrayBuffer before viewing it as Float32.
            const aligned = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
            resolve(new Float32Array(aligned));
        });
        proc.stdin.on("error", () => {}); // EPIPE if ffmpeg exits before reading everything
        proc.stdin.end(buffer);
    });
}

async function getLocalTranscriber() {
    if (!localPipelinePromise) {
        localPipelinePromise = (async () => {
            const mod = await import("@huggingface/transformers");
            const pipeline = mod.pipeline;
            const env = mod.env;
            if (env) {
                // Keep models inside the project's data/ folder so they
                // survive restarts and stay inside the deploy directory.
                env.cacheDir = path.join(__dirname, "..", "data", "models");
            }
            const model = config.WHISPER_MODEL || process.env.WHISPER_MODEL || "Xenova/whisper-tiny";
            return await pipeline("automatic-speech-recognition", model, { dtype: "q8" });
        })().catch((err) => {
            localPipelinePromise = null;
            throw err;
        });
    }
    return await localPipelinePromise;
}

async function transcribeLocal(buffer) {
    const audio = await decodeToPcm(buffer);
    const transcriber = await getLocalTranscriber();
    const run = transcriber(audio, {
        task: "transcribe",
        chunk_length_s: 30,
        stride_length_s: 5,
    });
    const timeout = new Promise((_, reject) => {
        setTimeout(() => reject(new Error("local Whisper timeout")), LOCAL_STT_TIMEOUT_MS).unref?.();
    });
    const out = await Promise.race([run, timeout]);
    return (out?.text || "").trim();
}

async function transcribe(buffer) {
    if (!buffer || !buffer.length) return null;

    for (const key of getGroqKeys()) {
        try {
            const text = await transcribeViaWhisperApi(buffer, {
                url: GROQ_TRANSCRIBE_URL,
                key,
                model: GROQ_WHISPER_MODEL,
                label: "Groq",
            });
            if (text) return text;
        } catch (err) {
            console.log("STT (Groq) failed:", err.message);
        }
    }

    const openaiKey = getOpenAIKey();
    if (openaiKey) {
        try {
            const text = await transcribeViaWhisperApi(buffer, {
                url: OPENAI_TRANSCRIBE_URL,
                key: openaiKey,
                model: OPENAI_WHISPER_MODEL,
                label: "OpenAI",
            });
            if (text) return text;
        } catch (err) {
            console.log("STT (OpenAI) failed:", err.message);
        }
    }

    try {
        const text = await transcribeLocal(buffer);
        if (text) return text;
    } catch (err) {
        console.log("STT (local Whisper) failed:", err.message);
    }

    return null;
}

module.exports = { transcribe };
