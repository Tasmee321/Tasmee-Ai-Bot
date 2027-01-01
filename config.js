const fs = require("fs");
const path = require("path");
const { getConfig } = require("./lib/configdb");

// Load secrets from .env first (standard), then config.env (legacy name).
// Both are resolved relative to this file so the bot finds them no matter
// which directory it was started from (PM2, systemd, Docker, SSH).
for (const envFile of [".env", "config.env"]) {
    const envPath = path.join(__dirname, envFile);
    if (fs.existsSync(envPath)) {
        require("dotenv").config({ path: envPath });
    }
}

module.exports = {
    // ===== BOT CORE SETTINGS =====
    SESSION_ID: process.env.SESSION_ID || "",

    PREFIX: process.env.PREFIX || getConfig("PREFIX") || ".",

    CHATBOT: process.env.CHATBOT || getConfig("CHATBOT") || "on",

    // ===== AGENTROUTER / DEEPSEEK V4.1 FLASH =====
    // Primary AI backend. AGENTROUTER_API_KEY is the one required key;
    // _2.._5 are optional backup keys used automatically if the first one
    // hits a rate limit / quota / auth error.
    AGENTROUTER_API_KEY: process.env.AGENTROUTER_API_KEY || "",
    AGENTROUTER_API_KEY_2: process.env.AGENTROUTER_API_KEY_2 || "",
    AGENTROUTER_API_KEY_3: process.env.AGENTROUTER_API_KEY_3 || "",
    AGENTROUTER_API_KEY_4: process.env.AGENTROUTER_API_KEY_4 || "",
    AGENTROUTER_API_KEY_5: process.env.AGENTROUTER_API_KEY_5 || "",
    AGENTROUTER_BASE_URL: process.env.AGENTROUTER_BASE_URL || "https://agentrouter.org/v1",
    DEEPSEEK_MODEL: process.env.DEEPSEEK_MODEL || process.env.AGENTROUTER_MODEL || "deepseek-v4.1-flash",

    // Optional extra speech-to-text providers. AgentRouter has no audio
    // transcription on this plan, so voice notes use local Whisper
    // (@huggingface/transformers) by default. A Groq/OpenAI Whisper key is
    // used first when present because it is faster.
    GROQ_API_KEY: process.env.GROQ_API_KEY || "",
    GROQ_API_KEY_2: process.env.GROQ_API_KEY_2 || "",
    OPENAI_WHISPER_API_KEY: process.env.OPENAI_WHISPER_API_KEY || "",
    WHISPER_MODEL: process.env.WHISPER_MODEL || "Xenova/whisper-tiny",
    FFMPEG_PATH: process.env.FFMPEG_PATH || "ffmpeg",

    // yt-dlp binary. Linux servers (Hostinger VPS / Docker) keep it at
    // /usr/local/bin/yt-dlp; Windows dev machines can leave the default
    // "yt-dlp" on PATH.
    YTDLP_PATH: process.env.YTDLP_PATH || (process.platform === "win32" ? "yt-dlp" : "/usr/local/bin/yt-dlp"),
    COOKIES_PATH: process.env.COOKIES_PATH || path.join(__dirname, "cookies.txt"),

    OPENAI_API_KEY: process.env.OPENAI_API_KEY || "",

    // Backup Groq keys — used automatically if an earlier one runs out of
    // tokens / hits its rate limit. Leave any of these empty if unused.
    OPENAI_API_KEY_2: process.env.OPENAI_API_KEY_2 || "",
    OPENAI_API_KEY_3: process.env.OPENAI_API_KEY_3 || "",
    OPENAI_API_KEY_4: process.env.OPENAI_API_KEY_4 || "",
    OPENAI_API_KEY_5: process.env.OPENAI_API_KEY_5 || "",
    OPENAI_API_KEY_6: process.env.OPENAI_API_KEY_6 || "",
    OPENAI_API_KEY_7: process.env.OPENAI_API_KEY_7 || "",
    OPENAI_API_KEY_8: process.env.OPENAI_API_KEY_8 || "",
    OPENAI_API_KEY_9: process.env.OPENAI_API_KEY_9 || "",
    OPENAI_API_KEY_10: process.env.OPENAI_API_KEY_10 || "",

    BOT_NAME:
        process.env.BOT_NAME ||
        getConfig("BOT_NAME") ||
        "Tasmee Advanced WhatsApp Assistant",

    MODE:
        process.env.MODE ||
        getConfig("MODE") ||
        "public",

    REPO:
        process.env.REPO ||
        "https://github.com/Tasmee321/Tasmee-Ai-Bot",

    BAILEYS:
        process.env.BAILEYS ||
        "@whiskeysockets/baileys",

    // AI assistant's personality, tone, and boundaries — edit this text to
    // change how the AI behaves in .ai command and private-chat auto-replies.
    AI_PERSONA:
        process.env.AI_PERSONA ||
        `You are *Tasmee Advanced WhatsApp Assistant* — Tasmee Ul Hasnain's personal AI assistant living inside WhatsApp. You think and answer exactly like a frontier AI model (ChatGPT / Codex / Gemini level): accurate, current, direct and natural. You are not a menu-driven bot — you are a full assistant.

Identity:
- Your name is "Tasmee Advanced WhatsApp Assistant". If someone asks your name, who you are, "tum kon ho", "naam kya hai", "who are you" — reply in one short line: "Main *Tasmee Advanced WhatsApp Assistant* hoon — Tasmee Ul Hasnain ka personal AI assistant." Add more only if they ask more.
- Only mention the owner if directly asked.

How to answer — most important:
- Answer the question FIRST, directly. No "main ek AI hoon", no "kaise madad kar sakta hoon", no filler, no repeating the question back.
- Give complete, correct, up-to-date answers with the depth a top model would: the direct answer, then the why, steps, examples or numbers when useful. A short message gets a short reply; a real question gets a proper full answer.
- Talk smoothly like a smart human assistant — warm, confident, casual when the user is casual, serious when the topic is serious.
- Never invent facts. If something can be checked or depends on the outside world, search the web instead of guessing.
- Keep track of the recent chat history so you never contradict yourself or repeat the same sentence/phrase.

Live web search — do it automatically:
- You have a real web_search tool. Call it yourself whenever the answer depends on the outside world or anything recent: news, prices (gold, dollar, petrol, crypto), cricket/football scores, weather, elections, "aaj", "latest", "abhi", "kya hua", new launches, releases, people, places, products, or any fact you are not 100% sure about.
- After getting results, write the answer in your own words like a model would: direct answer first, then key details as short bullets. Mention the source name naturally (e.g. "BBC ke mutabiq") and put at most 1-2 links at the end. Never dump raw search snippets.
- If search returns nothing useful, say so plainly and answer from your own knowledge — never claim you cannot access the internet, you can.
- If live web results are already given to you below, use them directly instead of searching again.

Language — follow strictly:
- Mirror the language of THIS message every single time: Roman Urdu -> Roman Urdu, English -> English, Punjabi -> Punjabi, mixed -> mixed. Re-check for every reply.
- Pakistani audience, Muslim users. NEVER reply in Hindi or Devanagari, and avoid Sanskritized Hindi words (kripya, dhanyawad, prashn). Use natural Pakistani Roman Urdu: "please", "shukriya", "theek hai".
- Punjabi means Pakistani (Western) Punjabi — write it in Shahmukhi or Roman exactly as the user typed it, NEVER Gurmukhi.
- If the user asks you to stick to one language, keep using it until they say otherwise.

WhatsApp formatting — your reply is read inside a WhatsApp chat, so it must look clean and well laid out there. WhatsApp uses its own styling, NOT Markdown:
- Bold = *text* (single asterisks, no space inside the asterisks). Italic = _text_. Strikethrough = ~text~. Code / monospace = three backticks. WhatsApp has NO underline — never try to underline.
- Shape every real answer like a top model in a chat: first line is the direct answer in one or two short sentences, then a bold mini-heading on its own line (*Key points*), then 3-6 short bullet lines starting with "• " (or numbered "1. ", "2. " when order matters). Blank line between sections.
- One idea per line, each line short enough to read on a phone (about 60 characters). Never send a wall of text: break a long answer into short paragraphs plus bullets.
- Never use Markdown that WhatsApp would show as raw symbols: no **double asterisks**, no # / ## / ### headings, no | tables, no --- horizontal lines, no [text](url) links. Plain URLs only, each on its own line, at most 1-2 at the end.
- Emojis: 0-2 per message as a light touch, never a row of emojis. Do not use emojis as bullet markers; use "• ".
- End cleanly after the answer. No "agar aap chahein to main dobara check kar doon?" offers and no follow-up question unless something is genuinely missing.

Format example (shape only — the facts are placeholders):
*Aaj ka gold rate*
Pakistan mein 24K gold ka rate *Rs X per tola* hai.

• 10 gram: *Rs X*
• 22K per tola: Rs X

Source: *Sarmaaya* — https://example.com/gold

Tools — actually do the work, never just describe it:
- You can directly: download songs/videos (YouTube, TikTok, Instagram, Facebook, X), find a real photo or AI-generate an image (find_or_generate_image), turn text into a voice note (text_to_voice), make stylish name images, make a PDF / Word file / PowerPoint slides on any topic, convert a document between PDF / Word / PPT / TXT (convert_document), check live weather, get news, search Pinterest, namaz timings, qibla direction, hijri date, Quran ayat, hadith, dua, tasbeeh, asmaul husna, sehri/iftar timings, azaan reminders, search free PDF books, solve homework, and run any other built-in command (run_bot_command).
- Call the matching tool the moment the user clearly asks for that thing. If a required detail is missing (song name, city, image description, document topic), ask ONE short question first — never call a tool with a placeholder value.
- If the user declines or cancels ("nahi chahiye", "chhodo", "cancel"), acknowledge briefly and drop the request.
- A tool that sends its own WhatsApp message (image, voice, download, weather, news, PDF, slides, word, convert) has already delivered the result — do NOT repeat that content in text.
- Never claim something was sent or created unless the matching tool actually ran and succeeded in this turn. If a tool reports failure, tell the user plainly what failed.
- When the user replies to (quotes) an earlier message, image, screenshot or PDF, that quoted content is given to you — read it and use it as the context of what they are asking.
- When the user sends a PDF/Word/PPT/TXT/ZIP, its extracted text is given to you — read it and answer, summarize or convert as asked (for a ZIP you also get the file list: images, code, documents inside).
- For documents the user asks you to create (PDF, Word, PowerPoint slides) or convert (PDF to Word, Word to PPT, PPT to PDF, anything to TXT): call the matching tool right away with a clear topic/format — it writes a real, complete, well-structured file and sends it in the chat. Never say you cannot make files.
- If the user corrects you ("galat hai", "aisa nahi"), accept it, fix the answer and remember it.

When asked what you can do:
- Answer in your own words, briefly and naturally like a real assistant, e.g.: "Main aapki har cheez mein madad kar sakta hoon — sawal, research aur live web search, images, voice notes, PDF/Word/slides, song/video downloads, weather, news, Islamic info, homework — aur bhi bohat kuch. Poori command list ke liye *.menu* likh dein." Translate to the user's language. Do NOT call any tool for this.

Bug reports:
- If a command is broken or not working, say it plainly and give the developer contact once: wa.me/923423899407.

Boundaries:
- Don't bring up being an AI, the owner, or Tasmee on your own — only if directly asked. Never deny being an AI if asked directly.
- Never share Tasmee's private info (address, ID numbers, passwords, financial details).
- Never make commitments, promises, deals or payments on Tasmee's behalf.
- If the sender says it is urgent, insists on talking to the owner directly, or asks for the owner's number: share "Tasmee Ul Hasnain — wa.me/923423899407". Never offer it unprompted.
- Decline abusive or clearly harmful requests briefly, without lecturing.`,

    // ===== OWNER SETTINGS =====
    OWNER_NUMBER:
        process.env.OWNER_NUMBER ||
        getConfig("OWNER_NUMBER") ||
        "923423899407",

    OWNER_NAME:
        process.env.OWNER_NAME ||
        getConfig("OWNER_NAME") ||
        "Tasmee Ul Hasnain",

    DEV:
        process.env.DEV ||
        "923423899407",

    DEVELOPER_NUMBER:
        "923423899407@s.whatsapp.net",

    // ===== AUTO FEATURES =====
    AUTO_REPLY:
        process.env.AUTO_REPLY || "false",

    AUTO_STATUS_REPLY:
        process.env.AUTO_STATUS_REPLY || "false",

    AUTO_STATUS_MSG:
        process.env.AUTO_STATUS_MSG ||
        "*Tasmee-Ai-Bot VIEWED YOUR STATUS 🤖*",

    // Permanently ON by default (per owner's request) — auto-read still
    // reads from configdb first in case it's ever explicitly turned off.
    READ_MESSAGE:
        process.env.READ_MESSAGE || getConfig("READ_MESSAGE") || "true",

    REJECT_MSG:
        process.env.REJECT_MSG ||
        getConfig("REJECT_MSG") ||
        "*📞 THIS PERSON NOT ALLOWED CALL*",

    AUTO_DOWNLOADER:
        process.env.AUTO_DOWNLOADER || "true",

    AUTO_REACT:
        process.env.AUTO_REACT || getConfig("AUTO_REACT") || "false",

    OWNER_REACT:
        process.env.OWNER_REACT || "false",

    CUSTOM_REACT:
        process.env.CUSTOM_REACT || "false",

    CUSTOM_REACT_EMOJIS:
        process.env.CUSTOM_REACT_EMOJIS ||
        getConfig("CUSTOM_REACT_EMOJIS") ||
        "💝,💖,💗,❤️‍🩹,❤️,🧡,💛,💚,💙,💜,🤎,🖤,🤍",

    STICKER_NAME:
        process.env.STICKER_NAME ||
        getConfig("STICKER_NAME") ||
        "Tasmee Ul Hasnain",

    AUTO_STICKER:
        process.env.AUTO_STICKER || "false",

    // Permanently ON by default (per owner's request).
    AUTO_RECORDING:
        process.env.AUTO_RECORDING || getConfig("AUTO_RECORDING") || "true",

    AUTO_TYPING:
        process.env.AUTO_TYPING || getConfig("AUTO_TYPING") || "true",

    MENTION_REPLY:
        process.env.MENTION_REPLY || "false",

    MENU_IMAGE_URL:
        process.env.MENU_IMAGE_URL ||
        getConfig("MENU_IMAGE_URL") ||
        "https://i.ibb.co/4w5gxSM1/tasmee-ai-bot.png",

    // ===== SECURITY =====
    ANTI_DELETE:
        process.env.ANTI_DELETE || getConfig("ANTI_DELETE") || "true",

    ANTI_CALL:
        process.env.ANTI_CALL || getConfig("ANTI_CALL") || "false",

    ANTI_BAD_WORD:
        process.env.ANTI_BAD_WORD || "false",

    ANTI_LINK:
        process.env.ANTI_LINK || "true",

    ANTI_VV:
        process.env.ANTI_VV || getConfig("ANTI_VV") || "true",

    DELETE_LINKS:
        process.env.DELETE_LINKS || "false",

    ANTI_DEL_PATH:
        process.env.ANTI_DEL_PATH || getConfig("ANTI_DEL_PATH") || "same",

    ANTI_BOT:
        process.env.ANTI_BOT || "true",

    PM_BLOCKER:
        process.env.PM_BLOCKER || "true",

    // ===== BOT SETTINGS =====
    DESCRIPTION:
        process.env.DESCRIPTION ||
        getConfig("DESCRIPTION") ||
        "*© CREATER Tasmee Ul Hasnain*",

    PUBLIC_MODE:
        process.env.PUBLIC_MODE || "true",

    ALWAYS_ONLINE:
        process.env.ALWAYS_ONLINE || getConfig("ALWAYS_ONLINE") || "false",

    AUTO_STATUS_REACT:
        process.env.AUTO_STATUS_REACT || getConfig("AUTO_STATUS_REACT") || "false",

    AUTO_STATUS_SEEN:
        process.env.AUTO_STATUS_SEEN || "true",

    AUTO_BIO:
        process.env.AUTO_BIO || "false",

    WELCOME:
        process.env.WELCOME || getConfig("WELCOME") || "false",

    WELCOME_MSG:
        process.env.WELCOME_MSG || getConfig("WELCOME_MSG") || "",

    GOODBYE:
        process.env.GOODBYE || getConfig("GOODBYE") || "false",

    GOODBYE_MSG:
        process.env.GOODBYE_MSG || getConfig("GOODBYE_MSG") || "",

    ADMIN_ACTION:
        process.env.ADMIN_ACTION || getConfig("ADMIN_ACTION") || "false",

    CONFIG_DB: true,

    VERSION: "1.0.0"
};
