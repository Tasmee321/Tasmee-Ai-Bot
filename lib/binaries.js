// ============================================
// lib/binaries.js - Locate (or fetch) ffmpeg and yt-dlp on any host
// ------------------------------------------------
// Hostinger shared Node has no system ffmpeg/yt-dlp and no shell access.
// ffmpeg comes from the @ffmpeg-installer/ffmpeg npm dependency (platform
// binary shipped as an optional dep, no postinstall download needed).
// yt-dlp is fetched once from GitHub releases into ./bin at runtime; if the
// standalone binary cannot execute on the host (noexec mount, glibc), we
// fall back to the pure-Python zipapp ("yt-dlp.pyz") run through python3.
// ============================================

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const BIN_DIR = path.join(__dirname, "..", "bin");
const YTDLP_DOWNLOAD_TIMEOUT_MS = 120000;
const YTDLP_UPDATE_TIMEOUT_MS = 60000;
const VERSION_CHECK_TIMEOUT_MS = 20000;
const YTDLP_VERSION_RE = /\d{4}\.\d{2}/;

function fileExists(p) {
    try {
        return !!p && fs.existsSync(p) && fs.statSync(p).isFile();
    } catch {
        return false;
    }
}

// chmod is best-effort: on Windows it is a no-op, on Hostinger it restores
// the exec bit that npm/zip extraction can drop.
function ensureExecutable(p) {
    try { fs.chmodSync(p, 0o755); } catch {}
}

let ffmpegCache = null;

// Returns an ffmpeg executable path, or "ffmpeg" when nothing else is known.
function getFfmpegPath() {
    if (ffmpegCache) return ffmpegCache;
    const candidates = [process.env.FFMPEG_PATH];
    try {
        const installer = require("@ffmpeg-installer/ffmpeg");
        candidates.push(installer?.path);
    } catch {}
    candidates.push(
        path.join(__dirname, "..", "node_modules", "@ffmpeg-installer", "linux-x64", "ffmpeg"),
        path.join(__dirname, "..", "node_modules", "@ffmpeg-installer", "win32-x64", "ffmpeg.exe"),
        "/usr/bin/ffmpeg",
        "/usr/local/bin/ffmpeg"
    );
    for (const c of candidates) {
        if (c && c !== "ffmpeg" && fileExists(c)) {
            ensureExecutable(c);
            ffmpegCache = c;
            return c;
        }
    }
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

// Pure-Python zipapp — works even when the home directory is mounted noexec.
function ytDlpZipappUrl() {
    return "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp";
}

function ytDlpZipappPath() {
    return path.join(BIN_DIR, "yt-dlp.pyz");
}

// Runs `<command> <args>` and reports exit code + stdout/stderr for logging.
function runCheck(command, args, timeoutMs = VERSION_CHECK_TIMEOUT_MS) {
    return new Promise((resolve) => {
        let out = "";
        let err = "";
        let done = false;
        const finish = (res) => { if (!done) { done = true; resolve(res); } };
        let proc;
        try {
            proc = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env: process.env });
        } catch (e) {
            return finish({ ok: false, out: "", err: "", code: null, detail: `spawn threw: ${e.message}` });
        }
        const timer = setTimeout(() => {
            try { proc.kill("SIGKILL"); } catch {}
            finish({ ok: false, out, err, code: null, detail: `timeout after ${timeoutMs}ms` });
        }, timeoutMs);
        proc.stdout.on("data", (d) => (out += d.toString()));
        proc.stderr.on("data", (d) => (err += d.toString()));
        proc.on("error", (e) => {
            clearTimeout(timer);
            finish({ ok: false, out, err, code: null, detail: `spawn error: ${e.message}` });
        });
        proc.on("close", (code) => {
            clearTimeout(timer);
            const detail = `exit ${code}${err.trim() ? ` | stderr: ${err.trim().slice(-200)}` : ""}${out.trim() ? ` | stdout: ${out.trim().slice(-120)}` : ""}`;
            finish({ ok: code === 0, out, err, code, detail });
        });
    });
}

async function tryBinary(binPath) {
    if (!fileExists(binPath)) return null;
    ensureExecutable(binPath);
    const r = await runCheck(binPath, ["--version"]);
    if (r.ok && YTDLP_VERSION_RE.test(r.out)) return { command: binPath, args: [] };
    console.log(`⚠️ yt-dlp binary check failed (${binPath}): ${r.detail}`);
    return null;
}

let pythonCache;
async function findPython() {
    if (pythonCache !== undefined) return pythonCache;
    for (const cmd of process.platform === "win32" ? ["python", "py"] : ["python3", "python"]) {
        const r = await runCheck(cmd, ["--version"], 8000);
        if (r.ok) { pythonCache = cmd; return cmd; }
    }
    pythonCache = null;
    return null;
}

async function tryZipapp(pyzPath) {
    if (!fileExists(pyzPath)) return null;
    const python = await findPython();
    if (!python) {
        console.log("⚠️ yt-dlp zipapp: python3 nahi mila host par");
        return null;
    }
    const r = await runCheck(python, [pyzPath, "--version"]);
    if (r.ok && YTDLP_VERSION_RE.test(r.out)) return { command: python, args: [pyzPath] };
    console.log(`⚠️ yt-dlp zipapp check failed (${pyzPath}): ${r.detail}`);
    return null;
}

async function downloadTo(url, target, minBytes) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), YTDLP_DOWNLOAD_TIMEOUT_MS);
    try {
        const res = await fetch(url, { signal: ctl.signal, redirect: "follow" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < minBytes) throw new Error(`download bohat chhota (${buf.length} bytes)`);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const tmp = `${target}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, buf);
        ensureExecutable(tmp);
        fs.renameSync(tmp, target);
        console.log(`⬇️ ${path.basename(target)} downloaded (${(buf.length / (1024 * 1024)).toFixed(1)} MB)`);
    } finally {
        clearTimeout(timer);
    }
}

// Resolved invocation: { command, args } where full argv is [...args, ...userArgs].
let cachedInvocation = null;
let ensurePromise = null;

// Returns { command, args } for spawning yt-dlp, or null when nothing works.
// Safe to call repeatedly; memoized per process.
function ensureYtDlp() {
    if (cachedInvocation) return Promise.resolve(cachedInvocation);
    if (ensurePromise) return ensurePromise;

    ensurePromise = (async () => {
        // 1. Anything already on disk (configured path, managed binary, zipapp).
        const existingBinaries = [
            process.env.YTDLP_PATH,
            path.join(BIN_DIR, ytDlpFileName()),
            process.platform === "win32" ? null : "/usr/local/bin/yt-dlp",
            process.platform === "win32" ? null : "/usr/bin/yt-dlp",
        ].filter(Boolean);
        for (const p of existingBinaries) {
            const inv = await tryBinary(p);
            if (inv) { cachedInvocation = inv; console.log("✅ yt-dlp ready:", inv.command, inv.args.join(" ")); return inv; }
        }
        let inv = await tryZipapp(ytDlpZipappPath());
        if (inv) { cachedInvocation = inv; console.log("✅ yt-dlp ready (zipapp):", inv.command, inv.args.join(" ")); return inv; }

        // 2. Nothing usable — download the standalone binary, then zipapp.
        try {
            console.log("⬇️ yt-dlp nahi mila — GitHub releases se download kar raha hoon...");
            const target = path.join(BIN_DIR, ytDlpFileName());
            await downloadTo(ytDlpDownloadUrl(), target, 1000000);
            inv = await tryBinary(target);
            if (inv) { cachedInvocation = inv; console.log("✅ yt-dlp ready:", inv.command); return inv; }
        } catch (err) {
            console.log("⚠️ yt-dlp binary bootstrap failed:", err.message);
        }

        try {
            console.log("⬇️ yt-dlp zipapp fallback download...");
            const pyz = ytDlpZipappPath();
            await downloadTo(ytDlpZipappUrl(), pyz, 1000000);
            inv = await tryZipapp(pyz);
            if (inv) { cachedInvocation = inv; console.log("✅ yt-dlp ready (zipapp):", inv.command, inv.args.join(" ")); return inv; }
        } catch (err) {
            console.log("⚠️ yt-dlp zipapp bootstrap failed:", err.message);
        }

        console.log("❌ yt-dlp available nahi — YouTube/TikTok/Instagram downloads abhi kaam nahi karenge.");
        ensurePromise = null; // allow a later retry
        return null;
    })();
    return ensurePromise;
}

// Back-compat: returns the executable path (or null) without spawning.
function getYtDlpPath() {
    if (cachedInvocation) return cachedInvocation.command;
    const candidates = [process.env.YTDLP_PATH, path.join(BIN_DIR, ytDlpFileName())].filter(Boolean);
    for (const c of candidates) if (fileExists(c)) return c;
    return path.join(BIN_DIR, ytDlpFileName());
}

// Self-update only when a real binary exists; zipapp users skip (re-downloaded on redeploy).
function updateYtDlp() {
    const inv = cachedInvocation;
    if (!inv || inv.args.length > 0 || process.platform === "win32") return;
    const proc = spawn(inv.command, ["-U"], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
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
    runCheck,
    BIN_DIR,
};
