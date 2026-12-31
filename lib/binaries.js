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
// After a full bootstrap failure, wait this long before trying again so a
// broken host does not re-download 40MB on every single command.
const YTDLP_RETRY_COOLDOWN_MS = 10 * 60 * 1000;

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

// PyInstaller's onefile yt-dlp unpacks libz/libpython into $TMPDIR and then
// dlopen()s them. Hostinger's default temp dir sits on a noexec mount, which
// surfaces as "libz.so.1: failed to map segment from shared object" even
// though the binary itself starts. Pointing TMPDIR at a folder next to the
// binary keeps the unpack on the same exec-allowed mount as the binary.
let execTmpDirCache = null;
function getExecTmpDir() {
    if (execTmpDirCache) return execTmpDirCache;
    const candidates = [path.join(BIN_DIR, "tmp"), path.join(__dirname, "..", "tmp")];
    for (const dir of candidates) {
        try {
            fs.mkdirSync(dir, { recursive: true });
            execTmpDirCache = dir;
            return dir;
        } catch {}
    }
    return null;
}

// Env for every yt-dlp (and ffmpeg) child process.
function childEnv(extra = {}) {
    const dir = getExecTmpDir();
    const env = { ...process.env, ...extra };
    // Hostinger exports NODE_OPTIONS=--require .../preload-timestamp.js and
    // LSNODE_CONSOLE_LOG. Deno (and node) honour that preload and rewrite every
    // console.log into {timestamp,level,message} JSON — yt-dlp's EJS solver then
    // cannot parse its own result (KeyError('type')). Children we spawn don't
    // need the log preload; the bot process keeps its own copy.
    delete env.NODE_OPTIONS;
    delete env.LSNODE_CONSOLE_LOG;
    if (dir) {
        env.TMPDIR = dir;
        env.TMP = dir;
        env.TEMP = dir;
    }
    return env;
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
            proc = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], env: childEnv() });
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

// yt-dlp (2025.11+) needs a JavaScript runtime to solve YouTube's n/sig
// challenge ("EJS"). Hostinger has no deno/bun/quickjs — but the bot itself
// runs on node, so hand yt-dlp our own node binary as `--js-runtimes node:<path>`.
// Without this every YouTube client answers "Requested format is not available".
let jsRuntimeArgsCache = null;
const DENO_VERSION_TIMEOUT_MS = 15000;
let denoPathCache; // undefined = not tried yet, null = unavailable

// Deno is yt-dlp's preferred (and locally verified) EJS challenge solver.
// Hostinger has none, so fetch the official single-binary release into ./bin
// once per deployment. The node provider hits a KeyError('type') on
// Hostinger's node v24.24, so deno is tried first and node stays a fallback.
// yt-dlp runs `deno run --ext=js ... -` with NO permission flags. Deno's
// node-compat process.env (touched by the challenge solver) enumerates env
// vars, so on Hostinger it dies with:
//   NotCapable: Requires env access to "LSNODE_SOCKET", run again with --allow-env
// Fix: keep the real binary at bin/deno.real and put a tiny sh wrapper at
// bin/deno that injects -A (allow-all) into every `run` invocation.
const DENO_WRAPPER_MARK = "# tasmee-deno-wrapper";
const DENO_WRAPPER = [
    "#!/bin/sh",
    DENO_WRAPPER_MARK,
    "DIR=$(CDPATH= cd -- \"$(dirname -- \"$0\")\" && pwd)",
    "REAL=\"$DIR/deno.real\"",
    "# Hostinger's Node runtime exports NODE_OPTIONS=--require .../preload-timestamp.js",
    "# (and LSNODE_CONSOLE_LOG). Deno honours NODE_OPTIONS --require, so that preload",
    "# rewrites every console.log into {timestamp,level,message} JSON and yt-dlp's EJS",
    "# solver cannot parse its own result (KeyError('type')). Drop them for deno only.",
    "unset NODE_OPTIONS",
    "unset LSNODE_CONSOLE_LOG",
    "if [ \"$1\" = \"run\" ]; then",
    "  shift",
    "  exec \"$REAL\" run -A \"$@\"",
    "fi",
    "exec \"$REAL\" \"$@\"",
    "",
].join("\n");

function isDenoWrapper(p) {
    try {
        const fd = fs.openSync(p, "r");
        const buf = Buffer.alloc(128);
        const n = fs.readSync(fd, buf, 0, 128, 0);
        fs.closeSync(fd);
        return buf.slice(0, n).toString().includes(DENO_WRAPPER_MARK);
    } catch {
        return false;
    }
}

function installDenoWrapper(target, realPath) {
    const tmp = `${target}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, DENO_WRAPPER, { mode: 0o755 });
    ensureExecutable(tmp);
    fs.renameSync(tmp, target);
    ensureExecutable(target);
    ensureExecutable(realPath);
}

async function ensureDeno() {
    if (process.platform === "win32") return null; // dev box already has deno on PATH
    if (denoPathCache !== undefined) return denoPathCache;
    const target = path.join(BIN_DIR, "deno");
    const realPath = path.join(BIN_DIR, "deno.real");
    // Older deploy left the raw binary at bin/deno -> move it to bin/deno.real
    // and put the wrapper in its place.
    if (fileExists(target) && !isDenoWrapper(target)) {
        try {
            if (fileExists(realPath)) fs.unlinkSync(target);
            else fs.renameSync(target, realPath);
        } catch {}
    }
    if (fileExists(target) && isDenoWrapper(target) && fileExists(realPath)) {
        // Wrapper content changed between deploys (flags/capture) — rewrite it,
        // otherwise an old wrapper from a previous build keeps being used.
        try {
            if (fs.readFileSync(target, "utf8") !== DENO_WRAPPER) installDenoWrapper(target, realPath);
        } catch {}
        ensureExecutable(target);
        const r = await runCheck(target, ["--version"], DENO_VERSION_TIMEOUT_MS);
        if (r.ok) { denoPathCache = target; return target; }
    }
    try {
        const url = process.arch === "arm64"
            ? "https://github.com/denoland/deno/releases/latest/download/deno-aarch64-unknown-linux-gnu.zip"
            : "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-unknown-linux-gnu.zip";
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), YTDLP_DOWNLOAD_TIMEOUT_MS);
        let buf;
        try {
            const res = await fetch(url, { signal: ctl.signal, redirect: "follow" });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            buf = Buffer.from(await res.arrayBuffer());
        } finally {
            clearTimeout(timer);
        }
        if (buf.length < 1000000) throw new Error(`deno zip bohat chhota (${buf.length} bytes)`);
        const JSZip = require("jszip");
        const zip = await JSZip.loadAsync(buf);
        const entry = zip.file("deno");
        if (!entry) throw new Error("deno binary zip me nahi mila");
        const data = await entry.async("nodebuffer");
        fs.mkdirSync(BIN_DIR, { recursive: true });
        const tmp = `${realPath}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, data);
        ensureExecutable(tmp);
        fs.renameSync(tmp, realPath);
        installDenoWrapper(target, realPath);
        const r = await runCheck(target, ["--version"], DENO_VERSION_TIMEOUT_MS);
        if (!r.ok) throw new Error(`deno --version failed: ${r.detail}`);
        console.log(`⬇️ deno ready (${(data.length / (1024 * 1024)).toFixed(1)} MB, wrapper -A) -> ${target}`);
        denoPathCache = target;
        return target;
    } catch (err) {
        console.log("⚠️ deno bootstrap failed:", err.message);
        denoPathCache = null;
        return null;
    }
}

async function jsRuntimeArgs(command, baseArgs) {
    if (jsRuntimeArgsCache) return jsRuntimeArgsCache;
    try {
        const h = await runCheck(command, [...baseArgs, "--help"], 8000);
        const text = `${h.out || ""}\n${h.err || ""}`;
        if (!text.includes("--js-runtimes")) {
            jsRuntimeArgsCache = [];
            return jsRuntimeArgsCache;
        }
        const deno = await ensureDeno();
        if (deno) {
            jsRuntimeArgsCache = ["--js-runtimes", `deno:${deno}`];
        } else if (process.execPath) {
            jsRuntimeArgsCache = ["--js-runtimes", `node:${process.execPath}`];
        } else {
            jsRuntimeArgsCache = [];
        }
    } catch {
        jsRuntimeArgsCache = [];
    }
    return jsRuntimeArgsCache;
}

async function tryBinary(binPath) {
    if (!fileExists(binPath)) return null;
    ensureExecutable(binPath);
    const r = await runCheck(binPath, ["--version"]);
    if (r.ok && YTDLP_VERSION_RE.test(r.out)) {
        const extra = await jsRuntimeArgs(binPath, []);
        return { command: binPath, args: [...extra] };
    }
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
    if (r.ok && YTDLP_VERSION_RE.test(r.out)) {
        const extra = await jsRuntimeArgs(python, [pyzPath]);
        return { command: python, args: [pyzPath, ...extra] };
    }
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
let lastFailAt = 0;

// Returns { command, args } for spawning yt-dlp, or null when nothing works.
// Safe to call repeatedly; memoized per process.
function ensureYtDlp() {
    if (cachedInvocation) return Promise.resolve(cachedInvocation);
    if (ensurePromise) return ensurePromise;
    if (Date.now() - lastFailAt < YTDLP_RETRY_COOLDOWN_MS) return Promise.resolve(null);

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
        //    Skip the download when the file is already on disk (it was just
        //    tested above and failed) so a broken host does not pull 40MB
        //    again on every call.
        try {
            const target = path.join(BIN_DIR, ytDlpFileName());
            if (!fileExists(target)) {
                console.log("⬇️ yt-dlp nahi mila — GitHub releases se download kar raha hoon...");
                await downloadTo(ytDlpDownloadUrl(), target, 1000000);
                inv = await tryBinary(target);
                if (inv) { cachedInvocation = inv; console.log("✅ yt-dlp ready:", inv.command); return inv; }
            }
        } catch (err) {
            console.log("⚠️ yt-dlp binary bootstrap failed:", err.message);
        }

        try {
            const pyz = ytDlpZipappPath();
            if (!fileExists(pyz)) {
                console.log("⬇️ yt-dlp zipapp fallback download...");
                await downloadTo(ytDlpZipappUrl(), pyz, 1000000);
                inv = await tryZipapp(pyz);
                if (inv) { cachedInvocation = inv; console.log("✅ yt-dlp ready (zipapp):", inv.command, inv.args.join(" ")); return inv; }
            }
        } catch (err) {
            console.log("⚠️ yt-dlp zipapp bootstrap failed:", err.message);
        }

        console.log("❌ yt-dlp available nahi — YouTube/TikTok/Instagram downloads abhi kaam nahi karenge.");
        lastFailAt = Date.now();
        ensurePromise = null; // allow a later retry after the cooldown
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
    const proc = spawn(inv.command, ["-U"], { stdio: ["ignore", "pipe", "pipe"], env: childEnv() });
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
    childEnv,
    getExecTmpDir,
    BIN_DIR,
};
