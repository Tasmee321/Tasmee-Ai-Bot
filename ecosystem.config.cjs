// ecosystem.config.cjs — PM2 process definition for Hostinger VPS.
// Usage: pm2 start ecosystem.config.cjs && pm2 save && pm2 startup
module.exports = {
    apps: [
        {
            name: "Tasmee-Ai-Bot",
            script: "index.js",
            cwd: __dirname,
            instances: 1,
            exec_mode: "fork",
            autorestart: true,
            max_memory_restart: "1G",
            env: {
                NODE_ENV: "production",
            },
        },
    ],
};
