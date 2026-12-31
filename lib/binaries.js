// ============================================
// lib/binaries.js - Locate (or fetch) ffmpeg and yt-dlp on any host
// ------------------------------------------------
// Hostinger shared Node has no system ffmpeg/yt-dlp and no shell access.
// ffmpeg comes from the @ffmpeg-installer/ffmpeg npm dependency (platform
// binary shipped as an optional dep, no postinstall download needed).
// yt-dlp is fetched once from GitHub releases into ./bin at runtime.
// ============================================

const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

const BIN_DIR = path.join(__dirname, "..", "bin");
const YTDLP_DOWNLOAD_TIMEOUT_MS = 120000;
const YTDLP_UPDATE_TIMEOUT_MS = 60000;

function fileExists(p) {
    try {
        return !!p && fs.existsSync(p) && fs.statSync(p).isFile();
    } catch {
        return false;
    }
}

// Returns an ffmpeg executable path, or "ffmpeg" when nothing else is known.
function getFfmpegPath() {
    const configured = process.env.FFMPEG_PATH;
    if (configured && configured !== "ffmpeg" && fileExists(configured)) return configured;
    try {
        const installer = require("@ffmpeg-installer/ffmpeg");
        if (installer?.path && fileExists(installer.path)) return installer.path;
    } catch {}
    return "ffmpeg";
}

function ytDlpFileName() {
    return process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
}

function ytDlpDownloadUrl() {
    if (process.platform === "win32") return "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe";
    if (process.arch === "arm64") return "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux_aarch64";
    return "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux";
}

// Candidate paths, first one that exists wins.
function getYtDlpPath() {
    const configured = process.env.YTDLP_PATH;
    const candidates = [
        configured,
        path.join(BIN_DIR, ytDlpFileName()),
        process.platform === "win32" ? null : "/usr/local/bin/yt-dlp",
        process.platform === "win32" ? "yt-dlp.exe" : null,
    ].filter(Boolean);
    for (const c of candidates) {
        if (fileExists(c)) return c;
    }
    // Fall back to the managed location (ensureYtDlp will fill it).
    return path.join(BIN_DIR, ytDlpFileName());
}

function runVersion(binPath) {
    return new Promise((resolve) => {
        try {
            const proc = spawn(binPath, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
            let out = "";
            const timer = setTimeout(() => { try { proc.kill(); } catch {} resolve(false); }, 15000);
            proc.stdout.on("data", (d) => (out += d.toString()));
            proc.on("error", () => { clearTimeout(timer); resolve(false); });
            proc.on("close", (code) => { clearTimeout(timer); resolve(code === 0 && /\d{4}\.\d{2}/.test(out)); });
        } catch {
            resolve(false);
        }
    });
}

let ensurePromise = null;

// Downloads the standalone yt-dlp binary into ./bin when no usable binary
// exists on the host. Safe to call repeatedly; memoized per process.
function ensureYtDlp() {
    const existing = getYtDlpPath();
    if (fileExists(existing)) return Promise.resolve(existing);
    if (ensurePromise) return ensurePromise;

    ensurePromise = (async () => {
        const target = path.join(BIN_DIR, ytDlpFileName());
        try {
            fs.mkdirSync(BIN_DIR, { recursive: true });
            console.log("⬇️ yt-dlp nahi mila — GitHub releases se download kar raha hoon...");
            const ctl = new AbortController();
            const timer = setTimeout(() => ctl.abort(), YTDLP_DOWNLOAD_TIMEOUT_MS);
            try {
                const res = await fetch(ytDlpDownloadUrl(), { signal: ctl.signal, redirect: "follow" });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const buf = Buffer.from(await res.arrayBuffer());
                if (buf.length < 1000000) throw new Error(`download bohat chhota (${buf.length} bytes)`);
                const tmp = `${target}.tmp-${process.pid}`;
                fs.writeFileSync(tmp, buf);
                try { fs.chmodSync(tmp, 0o755); } catch {}
                fs.renameSync(tmp, target);
            } finally {
                clearTimeout(timer);
            }
            const ok = await runVersion(target);
            if (!ok) throw new Error("downloaded binary did not run");
            console.log("✅ yt-dlp ready:", target);
            return target;
        } catch (err) {
            console.log("⚠️ yt-dlp bootstrap failed:", err.message);
            ensurePromise = null; // allow a later retry
            return null;
        }
    })();
    return ensurePromise;
}

// Self-update only when a binary actually exists; otherwise bootstrap.
function updateYtDlp() {
    const bin = getYtDlpPath();
    if (!fileExists(bin)) {
        ensureYtDlp().catch(() => {});
        return;
    }
    // Windows dev boxes: yt-dlp is optional and self-update is skipped.
    if (process.platform === "win32") return;
    const proc = spawn(bin, ["-U"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, YTDLP_UPDATE_TIMEOUT_MS);
    proc.stdout.on("data", (d) => (out += d.toString()));
    proc.stderr.on("data", (d) => (out += d.toString()));
    proc.on("close", () => {
        clearTimeout(timer);
        console.log("🔄 yt-dlp self-update check:", out.trim().split("\n").pop());
    });
    proc.on("error", (err) => {
        clearTimeout(timer);
        console.log("⚠️ yt-dlp self-update skipped:", err.message);
    });
}

module.exports = {
    getFfmpegPath,
    getYtDlpPath,
    ensureYtDlp,
    updateYtDlp,
    fileExists,
    BIN_DIR,
};
