// ============================================
// lib/groq.js - backwards-compatible alias
// ------------------------------------------------
// Every module in this project still imports "./lib/groq", but the AI
// backend is now AgentRouter (DeepSeek V4.1 Flash). The real
// implementation lives in lib/agentrouter.js; this file just re-exports
// it so existing call-sites keep working unchanged.
// ============================================

module.exports = require("./agentrouter");
