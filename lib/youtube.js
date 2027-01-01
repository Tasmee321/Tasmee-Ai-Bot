// ============================================
// lib/youtube.js - Pure-HTTP YouTube search + stream resolver
// ------------------------------------------------
// Hostinger shared Node cannot run the yt-dlp standalone binary (glibc
// libz.so.1 fails to map in that sandbox) and has no python3 for the
// zipapp fallback. So search and stream URLs are fetched straight over
// HTTPS: YouTube's public InnerTube player endpoint first, then public
// Piped / Invidious mirrors as fallbacks. No native binary, no API key.
// ============================================

const INNERTUBE_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";
const INNERTUBE_BASE = "https://www.youtube.com/youtubei/v1";
const REQUEST_TIMEOUT_MS = 12000;

const DESKTOP_UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const IPHONE_UA =
    "com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)";
const ANDROID_VR_UA =
    "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12; en_US; Quest 3 Build/SQ3A.220605.009.A1) gzip";
const ANDROID_UA = "com.google.android.youtube/19.44.38 (Linux; U; Android 11) gzip";

// Client order matters: Hostinger's datacenter IP gets bot-checked on the
// mobile clients (android_vr / ios / web_embedded all FAIL in prod logs),
// while TVHTML5_SIMPLY_EMBEDDED_PLAYER hands out direct stream URLs. Try TV
// first so the common case costs one request, then fall back to the rest.
const PLAYER_CLIENTS = [
    {
        name: "TVHTML5_SIMPLY_EMBEDDED_PLAYER",
        id: 85,
        version: "2.0",
        ua: DESKTOP_UA,
        context: { clientName: "TVHTML5_SIMPLY_EMBEDDED_PLAYER", clientVersion: "2.0", hl: "en", gl: "US", thirdParty: { embedUrl: "https://www.youtube.com/" } },
    },
    {
        name: "ANDROID",
        id: 3,
        version: "19.44.38",
        ua: ANDROID_UA,
        context: { clientName: "ANDROID", clientVersion: "19.44.38", androidSdkVersion: 30, osName: "Android", osVersion: "11", hl: "en", gl: "US" },
    },
    {
        name: "ANDROID_VR",
        id: 28,
        version: "1.60.19",
        ua: ANDROID_VR_UA,
        context: { clientName: "ANDROID_VR", clientVersion: "1.60.19", androidSdkVersion: 32, osName: "Android", osVersion: "12", deviceMake: "Oculus", deviceModel: "Quest 3", hl: "en", gl: "US" },
    },
    {
        name: "IOS",
        id: 5,
        version: "19.45.4",
        ua: IPHONE_UA,
        context: { clientName: "IOS", clientVersion: "19.45.4", deviceModel: "iPhone16,2", osName: "iPhone", osVersion: "18.1.0.22B83", hl: "en", gl: "US" },
    },
    {
        name: "WEB_EMBEDDED_PLAYER",
        id: 56,
        version: "1.20241201.01.00",
        ua: DESKTOP_UA,
        context: { clientName: "WEB_EMBEDDED_PLAYER", clientVersion: "1.20241201.01.00", hl: "en", gl: "US" },
    },
];

const PIPED_INSTANCES = [
    "https://pipedapi.kavin.rocks",
    "https://pipedapi.adminforge.de",
    "https://pipedapi.reallyaweso.me",
    "https://pipedapi.drgns.space",
    "https://pipedapi.leptons.xyz",
];

const INVIDIOUS_INSTANCES = [
    "https://inv.nadeko.net",
    "https://invidious.nerdvpn.de",
    "https://yewtu.be",
    "https://iv.melmac.space",
];

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: ctl.signal, redirect: "follow" });
    } finally {
        clearTimeout(timer);
    }
}

// YouTube returns "3:45" or "1:02:11"; convert to seconds for the picker list.
function parseDurationText(text) {
    if (!text) return 0;
    const parts = String(text).split(":").map((n) => parseInt(n, 10));
    if (parts.some((n) => Number.isNaN(n))) return 0;
    return parts.reduce((acc, n) => acc * 60 + n, 0);
}

function formatDuration(sec) {
    if (!sec) return "";
    const s = Math.round(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

function extractVideoRenderers(node, out = []) {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) {
        for (const item of node) extractVideoRenderers(item, out);
        return out;
    }
    if (node.videoRenderer && node.videoRenderer.videoId) out.push(node.videoRenderer);
    for (const key of Object.keys(node)) {
        if (key === "videoRenderer") continue;
        extractVideoRenderers(node[key], out);
    }
    return out;
}

function mapRenderer(r) {
    const title = r.title?.runs?.map((x) => x.text).join("") || r.title?.simpleText || "Untitled";
    const uploader = r.ownerText?.runs?.[0]?.text || r.longBylineText?.runs?.[0]?.text || "";
    return {
        id: r.videoId,
        title,
        duration: r.lengthText?.simpleText || "",
        durationSec: parseDurationText(r.lengthText?.simpleText),
        uploader,
    };
}

// 1) Scrape the normal results page (ytInitialData is embedded in the HTML).
async function searchViaHtml(query, limit) {
    const res = await fetchWithTimeout(
        `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en&gl=US`,
        { headers: { "User-Agent": DESKTOP_UA, "Accept-Language": "en-US,en;q=0.9" } }
    );
    if (!res.ok) throw new Error(`youtube results HTTP ${res.status}`);
    const html = await res.text();
    const marker = "ytInitialData = ";
    const start = html.indexOf(marker);
    if (start === -1) throw new Error("ytInitialData not found in results page");
    const from = start + marker.length;
    const end = html.indexOf(";</script>", from);
    if (end === -1) throw new Error("ytInitialData end not found");
    const data = JSON.parse(html.slice(from, end));
    return extractVideoRenderers(data).slice(0, limit).map(mapRenderer);
}

// 2) InnerTube /search with the WEB client (same JSON shape as ytInitialData).
async function searchViaInnertube(query, limit) {
    const res = await fetchWithTimeout(`${INNERTUBE_BASE}/search?key=${INNERTUBE_KEY}&prettyPrint=false`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "User-Agent": DESKTOP_UA,
            "X-YouTube-Client-Name": "1",
            "X-YouTube-Client-Version": "2.20241201.00.00",
        },
        body: JSON.stringify({
            context: { client: { clientName: "WEB", clientVersion: "2.20241201.00.00", hl: "en", gl: "US" } },
            query,
        }),
    });
    if (!res.ok) throw new Error(`innertube search HTTP ${res.status}`);
    const data = await res.json();
    return extractVideoRenderers(data).slice(0, limit).map(mapRenderer);
}

// 3) Piped mirrors.
async function searchViaPiped(query, limit) {
    for (const base of PIPED_INSTANCES) {
        try {
            const res = await fetchWithTimeout(`${base}/search?q=${encodeURIComponent(query)}&filter=videos`, {
                headers: { "User-Agent": DESKTOP_UA },
            });
            if (!res.ok) continue;
            const data = await res.json();
            const items = (data?.items || []).filter((i) => i.url && i.url.includes("watch?v=")).slice(0, limit);
            if (!items.length) continue;
            return items.map((i) => ({
                id: i.url.split("watch?v=")[1].split("&")[0],
                title: i.title || "Untitled",
                duration: formatDuration(i.duration),
                durationSec: i.duration || 0,
                uploader: i.uploaderName || "",
            }));
        } catch {
            // try next mirror
        }
    }
    throw new Error("Piped mirrors se search nahi ho saki");
}

async function searchYouTube(query, limit = 5) {
    const attempts = [searchViaHtml, searchViaInnertube, searchViaPiped];
    let lastErr = null;
    for (const fn of attempts) {
        try {
            const results = await fn(query, limit);
            if (results && results.length) return results;
        } catch (err) {
            lastErr = err;
            console.log(`⚠️ YouTube search (${fn.name}) failed:`, err.message);
        }
    }
    throw lastErr || new Error("YouTube search se koi result nahi mila");
}

function pickAudioFormat(formats) {
    const audio = formats.filter((f) => f && f.url && String(f.mimeType || "").startsWith("audio/"));
    if (!audio.length) return null;
    const mp4 = audio.filter((f) => /mp4/i.test(f.mimeType));
    const pool = mp4.length ? mp4 : audio;
    pool.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    return pool[0];
}

function pickVideoFormat(formats) {
    // Progressive mp4 (video+audio in one stream) is what WhatsApp needs.
    const progressive = formats.filter(
        (f) => f && f.url && /^video\/mp4/i.test(f.mimeType || "") && f.audioQuality && f.height
    );
    if (progressive.length) {
        progressive.sort((a, b) => (a.height || 0) - (b.height || 0));
        return progressive.find((f) => f.height >= 360 && f.height <= 720) || progressive[0];
    }
    return null;
}

function pickVideoOnly(formats) {
    const v = formats.filter((f) => f && f.url && /^video\/mp4/i.test(f.mimeType || "") && !f.audioQuality && f.height);
    if (!v.length) return null;
    v.sort((a, b) => (a.height || 0) - (b.height || 0));
    return v.find((f) => f.height >= 360 && f.height <= 480) || v[0];
}

async function playerRequest(videoId, client) {
    const res = await fetchWithTimeout(`${INNERTUBE_BASE}/player?key=${INNERTUBE_KEY}&prettyPrint=false`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "User-Agent": client.ua,
            "X-YouTube-Client-Name": String(client.id),
            "X-YouTube-Client-Version": client.version,
            Origin: "https://www.youtube.com",
        },
        body: JSON.stringify({
            context: { client: client.context },
            videoId,
            contentCheckOk: true,
            racyCheckOk: true,
        }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

function streamsFromPlayer(data) {
    const status = data?.playabilityStatus?.status;
    const formats = data?.streamingData?.formats || [];
    const adaptive = data?.streamingData?.adaptiveFormats || [];
    const all = [...formats, ...adaptive];
    const title = data?.videoDetails?.title || "";
    return { status, all, title };
}

async function resolveViaInnertube(videoId) {
    let lastErr = null;
    for (const client of PLAYER_CLIENTS) {
        try {
            const data = await playerRequest(videoId, client);
            const { status, all, title } = streamsFromPlayer(data);
            if (status !== "OK" || !all.length) {
                lastErr = new Error(`client ${client.name}: status ${status || "unknown"} (${data?.playabilityStatus?.reason || "no formats"})`);
                continue;
            }
            const audio = pickAudioFormat(all);
            const video = pickVideoFormat(all);
            const videoOnly = pickVideoOnly(all);
            if (!audio && !video && !videoOnly) {
                lastErr = new Error(`client ${client.name}: koi playable format nahi mila`);
                continue;
            }
            console.log(`✅ YouTube stream resolve (${client.name}): ${video ? "progressive" : videoOnly ? "video+audio mux" : "audio-only"}`);
            return {
                source: `innertube:${client.name}`,
                title,
                ua: client.ua,
                audio: audio ? { url: audio.url, mimeType: audio.mimeType, contentLength: Number(audio.contentLength) || 0 } : null,
                video: video
                    ? { url: video.url, mimeType: video.mimeType, contentLength: Number(video.contentLength) || 0, height: video.height }
                    : null,
                videoOnly: videoOnly
                    ? { url: videoOnly.url, mimeType: videoOnly.mimeType, contentLength: Number(videoOnly.contentLength) || 0, height: videoOnly.height }
                    : null,
            };
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error("InnerTube player failed");
}

async function resolveViaPiped(videoId) {
    for (const base of PIPED_INSTANCES) {
        try {
            const res = await fetchWithTimeout(`${base}/streams/${videoId}`, { headers: { "User-Agent": DESKTOP_UA } });
            if (!res.ok) continue;
            const data = await res.json();
            const audioStreams = (data.audioStreams || []).filter((a) => a.url);
            if (!audioStreams.length) continue;
            audioStreams.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
            const a = audioStreams.find((x) => /mp4|m4a/i.test(x.mimeType || x.format || "")) || audioStreams[0];
            const videoStreams = (data.videoStreams || []).filter((v) => v.url && !v.videoOnly && /mp4/i.test(v.mimeType || ""));
            videoStreams.sort((a2, b2) => parseInt(a2.quality, 10) - parseInt(b2.quality, 10));
            const v = videoStreams.find((x) => parseInt(x.quality, 10) >= 360 && parseInt(x.quality, 10) <= 720) || videoStreams[0] || null;
            console.log(`✅ YouTube stream resolve (piped ${base}): ${v ? "progressive" : "audio-only"}`);
            return {
                source: `piped:${base}`,
                title: data.title || "",
                ua: DESKTOP_UA,
                audio: { url: a.url, mimeType: a.mimeType || "audio/mp4", contentLength: 0 },
                video: v ? { url: v.url, mimeType: v.mimeType || "video/mp4", contentLength: 0, height: parseInt(v.quality, 10) || 0 } : null,
                videoOnly: null,
            };
        } catch {
            // next mirror
        }
    }
    throw new Error("Piped mirrors failed");
}

async function resolveViaInvidious(videoId) {
    for (const base of INVIDIOUS_INSTANCES) {
        try {
            const res = await fetchWithTimeout(`${base}/api/v1/videos/${videoId}`, { headers: { "User-Agent": DESKTOP_UA } });
            if (!res.ok) continue;
            const data = await res.json();
            const adaptive = (data.adaptiveFormats || []).filter((f) => f.url);
            const audioList = adaptive.filter((f) => String(f.type || "").startsWith("audio/"));
            if (!audioList.length) continue;
            const a = audioList.find((f) => /mp4|m4a/i.test(f.type || "")) || audioList[0];
            const prog = (data.formatStreams || []).filter((f) => f.url && /mp4/i.test(f.container || ""));
            prog.sort((x, y) => parseInt(x.qualityLabel, 10) - parseInt(y.qualityLabel, 10));
            const v = prog.find((x) => parseInt(x.qualityLabel, 10) >= 360 && parseInt(x.qualityLabel, 10) <= 720) || prog[0] || null;
            console.log(`✅ YouTube stream resolve (invidious ${base}): ${v ? "progressive" : "audio-only"}`);
            return {
                source: `invidious:${base}`,
                title: data.title || "",
                ua: DESKTOP_UA,
                audio: { url: a.url, mimeType: a.type || "audio/mp4", contentLength: 0 },
                video: v ? { url: v.url, mimeType: "video/mp4", contentLength: 0, height: parseInt(v.qualityLabel, 10) || 0 } : null,
                videoOnly: null,
            };
        } catch {
            // next mirror
        }
    }
    throw new Error("Invidious mirrors failed");
}

// Returns { source, title, audio, video, videoOnly } — audio/video URLs are
// direct googlevideo/proxy links that can be fetched with a Range request.
async function resolveStreams(videoId) {
    const attempts = [resolveViaInnertube, resolveViaPiped, resolveViaInvidious];
    let lastErr = null;
    for (const fn of attempts) {
        try {
            return await fn(videoId);
        } catch (err) {
            lastErr = err;
            console.log(`⚠️ YouTube resolve (${fn.name}) failed:`, err.message);
        }
    }
    throw lastErr || new Error("YouTube stream resolve failed");
}

function extractVideoId(input) {
    const s = String(input || "");
    const m = s.match(/(?:v=|\/shorts\/|youtu\.be\/|\/embed\/|\/live\/)([A-Za-z0-9_-]{11})/);
    if (m) return m[1];
    if (/^[A-Za-z0-9_-]{11}$/.test(s.trim())) return s.trim();
    return null;
}

module.exports = { searchYouTube, resolveStreams, extractVideoId, formatDuration, parseDurationText };
