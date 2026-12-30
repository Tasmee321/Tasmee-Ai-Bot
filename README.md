<div align="center">
  <h1>Tasmee-Ai-Bot</h1>
  <p><b>Personal WhatsApp AI Assistant</b> · Owner: <b>Tasmee Ul Hasnain</b> · WhatsApp: <a href="https://wa.me/923423899407">0342 3899407</a></p>
  <p>Baileys 7 · DeepSeek V4.1 Flash (AgentRouter) · Node.js 20+ · Hostinger VPS + PM2</p>
</div>

---

## What this is

A self-hosted, Meta-AI-style personal WhatsApp assistant. It replies naturally to normal messages (no prefix needed), runs every `.command` (`.menu` included), understands Roman Urdu / Urdu / English, replies to voice notes with voice notes, downloads videos/songs, reads and summarizes PDFs, and remembers each chat for 24 hours.

| Feature | Detail |
|---|---|
| AI brain | **DeepSeek V4.1 Flash** via AgentRouter (`/v1/responses`) |
| Multi-key fallback | `AGENTROUTER_API_KEY` + `_2`..`_5` rotate on quota/rate-limit |
| Chat memory | Per-chat history + remembered name, **24-hour expiry** (`lib/memory.js`) |
| Voice notes | Voice in → transcribed → AI → **voice note out** (TTS via ffmpeg) |
| Voice transcription | Groq Whisper / OpenAI Whisper if key set, otherwise **local Whisper** (`@huggingface/transformers`) — no extra key needed |
| Downloads | YouTube / TikTok / Instagram / Facebook / Twitter via `yt-dlp` + ffmpeg |
| PDF | `.pdf` (download from Internet Archive), `.pdfsummary` (AI summary), `.pdfsearch` (find books) |
| Natural commands | "menu", "kya kya kar sakte ho", "mausam kaisa hai", "gana chahiye", "voice note banao" all work without a prefix |
| Groups | Replies only when @mentioned, replied to, or called by name ("Tasmee AI") |
| Owner | Name: **Tasmee Ul Hasnain** · Number: **03423899407** (`wa.me/923423899407`) |
| Bug reports | Errors are reported in-chat with the owner's contact |

---

## Requirements (Hostinger VPS)

Use a **Hostinger VPS** (KVM 1 or higher, Ubuntu 22.04/24.04). Hostinger *shared* hosting / WordPress hosting cannot run a persistent Node.js process, ffmpeg, or yt-dlp — the bot will not stay online there.

- Node.js **20+** and npm 10+
- `ffmpeg` (voice-note decode + TTS mp3→ogg)
- `yt-dlp` at `/usr/local/bin/yt-dlp` (video/song downloads)
- `fonts-dejavu-core`, `fonts-noto-core`, `fontconfig` (text images + Urdu script)
- PM2 (`npm i -g pm2`) to keep the bot alive 24/7
- Optional: `cookies.txt` in the project root if YouTube asks for sign-in

---

## 1. Install system packages (Ubuntu, as root)

```bash
apt update && apt upgrade -y
apt install -y git curl ffmpeg python3 fonts-dejavu-core fonts-noto-core fontconfig ca-certificates

# Node.js 20 LTS
curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
apt install -y nodejs
node -v   # must print v20.x or newer

# yt-dlp (latest binary, self-updates daily from the bot)
curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp
chmod a+rx /usr/local/bin/yt-dlp
yt-dlp --version

npm i -g pm2
```

## 2. Get the project

```bash
cd /opt
git clone https://github.com/Tasmee321/Tasmee-Ai-Bot.git
cd Tasmee-Ai-Bot
npm install
```

## 3. Configure `.env`

```bash
cp .env.example .env
nano .env
```

Minimum required values:

```env
AGENTROUTER_API_KEY=your_agentrouter_key_here
AGENTROUTER_BASE_URL=https://agentrouter.org/v1
DEEPSEEK_MODEL=deepseek-v4.1-flash
PREFIX=.
CHATBOT=on
OWNER_NAME=Tasmee Ul Hasnain
OWNER_NUMBER=923423899407
PORT=9090
# Optional, recommended on a public IP:
# LINK_TOKEN=some-long-random-string
```

Optional keys:

- `AGENTROUTER_API_KEY_2` .. `_5` — backup keys, used automatically.
- `GROQ_API_KEY` or `OPENAI_WHISPER_API_KEY` — faster voice transcription. Without them, local Whisper runs (first voice note downloads `Xenova/whisper-tiny`, ~40 MB, to `data/models/`).
- `SESSION_ID` — paste the string from `/session` after linking (step 5) so restarts don't need re-linking.
- `COOKIES_PATH` — defaults to `./cookies.txt`.

## 4. Start with PM2

```bash
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup   # run the command it prints so PM2 survives a reboot
pm2 logs Tasmee-Ai-Bot --lines 50
```

Check the log for: `Health-check server listening on port 9090`.

## 5. Link WhatsApp (QR or pairing code)

Linking works from a browser while the bot runs without `SESSION_ID` (**bootstrap mode**).

**Option A — pairing code (easiest):**

```bash
curl "http://SERVER_IP:9090/pair?number=923423899407"
```

Open WhatsApp → **Linked Devices** → **Link with phone number** → enter the 8-character code.

**Option B — QR code:**

Open `http://SERVER_IP:9090/qr` in a browser and scan it with WhatsApp → Linked Devices → Link a device.

**Then save the session:**

```bash
curl "http://SERVER_IP:9090/session"
```

Copy the long value into `.env` as `SESSION_ID=...`, then:

```bash
pm2 restart Tasmee-Ai-Bot --update-env
```

After `SESSION_ID` is set, `/qr`, `/pair` and `/session` stop responding with data — the port only serves `Tasmee-Ai-Bot is running.`

**Security note (one line):** while linking, either restrict port 9090 to your IP in the Hostinger firewall / use an SSH tunnel (`ssh -L 9090:127.0.0.1:9090 root@SERVER_IP`), or set `LINK_TOKEN` and call `/qr?token=...`, `/pair?number=...&token=...`, `/session?token=...`.

If the bot ever gets unlinked (logged out), it clears `session/` automatically and you can link again with the same `/pair` or `/qr` route (remove `SESSION_ID` from `.env` and restart first).

## 6. Update later

```bash
cd /opt/Tasmee-Ai-Bot
git pull
npm install
pm2 restart Tasmee-Ai-Bot --update-env
```

yt-dlp updates itself on every bot start and once every 24 hours. To force it: `yt-dlp -U`.

---

## Render free plan (fallback when no Hostinger VPS)

Use this only when a Hostinger VPS is not available. Render runs the same `Dockerfile` (ffmpeg + yt-dlp + fonts included).

1. Push this repo to GitHub (`main`).
2. Render Dashboard → **New → Blueprint** → select `Tasmee321/Tasmee-Ai-Bot` → Apply. `render.yaml` creates the `tasmee-ai-bot` web service on the **free** plan, Docker runtime, region Singapore, health check `/`.
3. Fill the `sync: false` env vars in Render: `AGENTROUTER_API_KEY` (required), `SESSION_ID` (after linking), `LINK_TOKEN` (optional), `GROQ_API_KEY` (recommended — free 512 MB RAM is tight for local Whisper).
4. First boot: open `https://<service>.onrender.com/pair?number=923423899407` (or `/qr`) and link WhatsApp, then open `/session` and paste the value into `SESSION_ID` → redeploy.
5. Keep-alive: Render free spins down after **15 min without inbound HTTP**. Create a free monitor on UptimeRobot / cron-job.org pinging `https://<service>.onrender.com/` every **5 min** (the bot answers `200 Tasmee-Ai-Bot is running.`).

Free-plan limits to know: 750 instance-hours/month, 512 MB RAM, no persistent disk (session lives in `SESSION_ID`; `data/memory.json` and the Whisper model cache reset on restart), and the service sleeps without the keep-alive ping. If WhatsApp shows the bot offline, open the service URL once to wake it.

---

## How it behaves

### Normal chat (no prefix)
Every private message goes to the AI (DeepSeek V4.1 Flash) with 24-hour memory. In groups the bot replies only when @mentioned, replied to, or called "Tasmee AI" / "Tasmee Bot" / "AI Assistant".

### Natural commands (no dot needed)
- `menu`, `help`, `commands`, `kya kya kar sakte ho`, `what can you do` → sends the full `.menu` list.
- `mausam kaisa hai Faisalabad` → weather.
- `gana chahiye <name>` / `video download <name or link>` → yt-dlp search + download.
- `voice note banao <text>` / `is text ko awaaz mein sunao` → voice note.
- `image banao <description>` → image search / generation.
- Asking for the owner → replies: **Tasmee Ul Hasnain, 03423899407**.

### Voice notes
Incoming voice note → STT (Groq/OpenAI key if present, else local Whisper) → AI reply → TTS (ffmpeg) → **voice note reply** (falls back to text only if TTS fails).

### Commands
All `.commands` work with the prefix from `.env` (default `.`). Examples: `.menu`, `.ai`, `.yt`, `.audio`, `.video`, `.pdf`, `.pdfsummary`, `.pdfsearch`, `.homework`, `.weather`, `.news`, `.tts`, `.image`, `.sticker`, `.ocr`, `.analyze`, `.translate`, `.qr`, `.calc`, `.remind`, `.poll`, `.define`, `.tagall`, `.kick`, `.antilink`, `.antidelete`, `.antiviewonce`, `.autoread`, `.mode`, `.owner`, `.alive`, `.ping`, `.developer` and more — `.menu` lists all 90+.

---

## Files

| File | Purpose |
|---|---|
| `index.js` | Baileys socket, message routing, natural-language intents, voice/STT/TTS, HTTP link server |
| `commands.js` | All bot commands + AI tool definitions (`AI_TOOLS`) |
| `config.js` | Env + defaults + `AI_PERSONA` |
| `lib/agentrouter.js` | AgentRouter `/v1/responses` translation layer (chat, tools, vision, key fallback) |
| `lib/groq.js` | Backwards-compatible alias → `lib/agentrouter.js` |
| `lib/stt.js` | Speech-to-text chain (Groq → OpenAI → local Whisper) |
| `lib/memory.js` | 24-hour per-chat memory (`data/memory.json`) |
| `ecosystem.config.cjs` | PM2 process definition |
| `.env.example` | Environment template |
| `Dockerfile` | Optional container build (installs ffmpeg, yt-dlp, fonts) |

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `ffmpeg start nahi hua` / voice notes fail | `apt install -y ffmpeg` |
| `yt-dlp not found` | install to `/usr/local/bin/yt-dlp` or set `YTDLP_PATH` |
| YouTube "Sign in to confirm you're not a bot" | export cookies to `cookies.txt` (never commit it) and `yt-dlp -U` |
| `AI keys exhaust ho gayi hain` on WhatsApp | AgentRouter key quota/limit hit — add `AGENTROUTER_API_KEY_2` or top up |
| Voice note takes ~30-60s first time | local Whisper model is downloading to `data/models/`; add `GROQ_API_KEY` for instant transcription |
| `/qr` says "still starting" | wait 5-10 s and refresh; check `pm2 logs` |
| Bot offline after VPS reboot | `pm2 save` then `pm2 startup` |

---

<div align="center">
  <sub>Tasmee-Ai-Bot v2.0.0 · Owner: Tasmee Ul Hasnain · <a href="https://wa.me/923423899407">wa.me/923423899407</a></sub>
</div>
