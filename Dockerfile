FROM node:20-bookworm-slim

# Set working directory
WORKDIR /app

# Install system dependencies:
# - python3 + curl: needed to install yt-dlp
# - ffmpeg: REQUIRED so yt-dlp can actually convert audio to real .mp3
#   (without it, "bestaudio" downloads raw webm/opus which WhatsApp mobile
#   rejects even if we just rename it to .mp3)
# - fonts-dejavu-core + fonts-noto-core + fontconfig: REQUIRED for sharp/librsvg
#   to actually render text inside generated SVG->PNG images (e.g. the .text
#   command), including Urdu/Arabic script. Without fonts, text is invisible.
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    curl \
    git \
    ffmpeg \
    fonts-dejavu-core \
    fonts-noto-core \
    fontconfig \
    ca-certificates \
    && curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && apt-get purge -y curl \
    && apt-get autoremove -y \
    && rm -rf /var/lib/apt/lists/*

# Copy package files first for better Docker layer caching
COPY package*.json ./
RUN npm install --omit=dev

# Copy the rest of the project
COPY . .

# The health-check / QR-linking HTTP server in index.js binds to PORT
# (default 9090) for Hostinger VPS / Docker health checks and browser pairing.
EXPOSE 9090

# Run the bot directly (no PM2 wrapper inside the container) so Docker can
# detect crashes/restarts.
CMD ["node", "index.js"]
