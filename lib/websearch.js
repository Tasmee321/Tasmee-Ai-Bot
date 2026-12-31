// ============================================
// lib/websearch.js - Real-time web search (no API key)
// ------------------------------------------------
// Chain: SearXNG JSON (aggregates Google/Bing/etc.) -> Google News RSS ->
// Bing HTML -> Wikipedia. Each provider is tried only when the previous
// one returned nothing useful, so one blocked scraper never kills search.
// Every provider returns the same shape: { title, snippet, url, source }.
// ============================================

const BROWSER_UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const SEARX_BASE = process.env.SEARX_BASE || "https://searxng.world";
const FETCH_TIMEOUT_MS = 12000;

function decodeEntities(s) {
    return String(s || "")
        .replace(/<!\[CDATA\[|\]\]>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;|&#x27;|&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&nbsp;/g, " ")
        .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function stripHtml(s) {
    return decodeEntities(String(s || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

async function fetchText(url, headers = {}, timeoutMs = FETCH_TIMEOUT_MS) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            headers: {
                "User-Agent": BROWSER_UA,
                "Accept-Language": "en-US,en;q=0.9",
                ...headers,
            },
            signal: ctl.signal,
        });
        const text = await res.text();
        return { ok: res.ok, status: res.status, text };
    } finally {
        clearTimeout(timer);
    }
}

// 1) SearXNG JSON - real Google/Bing/DDG results without an API key.
async function searxSearch(query, max) {
    const url = `${SEARX_BASE}/search?q=${encodeURIComponent(query)}&format=json&safesearch=0&language=en`;
    const { ok, status, text } = await fetchText(url, { Accept: "application/json" });
    if (!ok) throw new Error(`searx HTTP ${status}`);
    const data = JSON.parse(text);
    const out = [];
    for (const a of data.answers || []) {
        const answer = typeof a === "string" ? a : a?.answer;
        if (answer) out.push({ title: "Direct answer", snippet: stripHtml(answer), url: SEARX_BASE, source: "searx-answer" });
    }
    for (const r of data.results || []) {
        if (!r?.url) continue;
        const snippet = stripHtml(r.content || r.pretty_url || "").slice(0, 400);
        out.push({ title: stripHtml(r.title || r.url).slice(0, 160), snippet, url: r.url, source: "searx" });
        if (out.length >= max) break;
    }
    return out;
}

// 2) Google News RSS - freshest headlines, works from datacenter IPs.
async function googleNewsRss(query, max) {
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-PK&gl=PK&ceid=PK:en`;
    const { ok, status, text } = await fetchText(url, { Accept: "application/rss+xml,application/xml,text/xml" });
    if (!ok) throw new Error(`google news HTTP ${status}`);
    const out = [];
    for (const m of text.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
        const block = m[1];
        const pick = (tag) => {
            const x = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`));
            return x ? x[1] : "";
        };
        const title = stripHtml(pick("title"));
        const link = decodeEntities(pick("link")).trim();
        const date = stripHtml(pick("pubDate"));
        const source = stripHtml(pick("source"));
        const desc = stripHtml(pick("description")).slice(0, 300);
        if (!title) continue;
        out.push({
            title,
            snippet: [date, source, desc].filter(Boolean).join(" · ").slice(0, 400),
            url: link,
            source: "google-news",
        });
        if (out.length >= max) break;
    }
    return out;
}

// Bing wraps result links in /ck/a?...&u=a1<base64url>. Decode the real URL.
function decodeBingUrl(href) {
    const clean = decodeEntities(href);
    const m = clean.match(/[?&]u=a1([^&]+)/);
    if (m) {
        try {
            const b64 = m[1].replace(/-/g, "+").replace(/_/g, "/");
            const decoded = Buffer.from(b64, "base64").toString("utf8");
            if (/^https?:\/\//.test(decoded)) return decoded;
        } catch {}
    }
    return clean;
}

// 3) Bing HTML scrape.
async function bingHtmlSearch(query, max) {
    const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=${Math.max(max, 5)}&setlang=en`;
    const { ok, status, text } = await fetchText(url, { Accept: "text/html" });
    if (!ok) throw new Error(`bing HTTP ${status}`);
    const out = [];
    for (const block of text.split(/<li class="b_algo"/).slice(1)) {
        const h2 = block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/);
        if (!h2) continue;
        const linkMatch = h2[1].match(/href="([^"]+)"/);
        const title = stripHtml(h2[1]).slice(0, 160);
        const pMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/);
        const snippet = pMatch ? stripHtml(pMatch[1]).slice(0, 400) : "";
        if (!title || !linkMatch) continue;
        out.push({ title, snippet, url: decodeBingUrl(linkMatch[1]), source: "bing" });
        if (out.length >= max) break;
    }
    return out;
}

// 4) Wikipedia search - last-resort factual fallback.
async function wikipediaSearch(query, max) {
    const url =
        `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}` +
        `&format=json&srlimit=${Math.min(max, 5)}&srprop=snippet`;
    const { ok, status, text } = await fetchText(url, { Accept: "application/json" });
    if (!ok) throw new Error(`wikipedia HTTP ${status}`);
    const data = JSON.parse(text);
    return (data?.query?.search || []).map((r) => ({
        title: r.title,
        snippet: stripHtml(r.snippet).slice(0, 300),
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(String(r.title).replace(/ /g, "_"))}`,
        source: "wikipedia",
    }));
}

const NEWS_HINT_REGEX = /\b(news|khabr|khabar|headline|latest|aaj|today|abhi|current|live|score|rate|price|update|result|match|election|weather|mausam)\b/i;

// Public entry: returns up to `maxResults` { title, snippet, url, source }.
async function webSearch(query, maxResults = 5) {
    const q = String(query || "").trim();
    if (!q) return [];
    const seen = new Set();
    const merged = [];
    const add = (items) => {
        for (const it of items || []) {
            const key = (it.url || it.title || "").replace(/[#?].*$/, "").replace(/\/+$/, "").toLowerCase();
            if (!key || seen.has(key)) continue;
            seen.add(key);
            merged.push(it);
        }
    };
    const tryProvider = async (name, fn) => {
        try {
            const items = await fn();
            if (items?.length) add(items);
            return items?.length || 0;
        } catch (err) {
            console.log(`webSearch ${name} failed:`, err.message);
            return 0;
        }
    };

    // SearXNG first (real search-engine results).
    await tryProvider("searx", () => searxSearch(q, maxResults));
    // News queries: add fresh Google News headlines.
    if (merged.length < maxResults && NEWS_HINT_REGEX.test(q)) {
        await tryProvider("gnews", () => googleNewsRss(q, maxResults));
    }
    // Still thin: Bing HTML.
    if (merged.length < Math.min(3, maxResults)) {
        await tryProvider("bing", () => bingHtmlSearch(q, maxResults));
    }
    // Still nothing: Google News RSS regardless of query type, then Wikipedia.
    if (merged.length === 0) {
        await tryProvider("gnews", () => googleNewsRss(q, maxResults));
    }
    if (merged.length === 0) {
        await tryProvider("wiki", () => wikipediaSearch(q, maxResults));
    }
    return merged.slice(0, maxResults);
}

module.exports = { webSearch, googleNewsRss, searxSearch, bingHtmlSearch, wikipediaSearch };
