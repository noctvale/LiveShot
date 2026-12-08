FROM node:22-bookworm-slim

WORKDIR /app

# Puppeteer 用系统 Chromium，不下载自带 Chromium（bookworm = OpenSSL 3.0，TLS 指纹与宿主机一致）
ENV PUPPETEER_SKIP_DOWNLOAD=true \
    NODE_ENV=production

# Chromium 运行依赖（与 liveshot.sh 的 Debian 清单一致）+ 中文字体
RUN apt-get update -y && apt-get install -y --no-install-recommends \
      chromium \
      fonts-noto-cjk fonts-noto-color-emoji \
      libasound2 libatk-bridge2.0-0 libatk1.0-0 libc6 libcairo2 libcups2 \
      libdbus-1-3 libexpat1 libfontconfig1 libgbm1 libgcc1 libglib2.0-0 \
      libgtk-3-0 libnspr4 libnss3 libpango-1.0-0 libpangocairo-1.0-0 \
      libstdc++6 libx11-6 libx11-xcb1 libxcb1 libxcomposite1 libxcursor1 \
      libxdamage1 libxext6 libxfixes3 libxi6 libxrandr2 libxrender1 \
      libxss1 libxtst6 xdg-utils \
    && rm -rf /var/lib/apt/lists/*

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund --registry=https://registry.npmmirror.com

COPY index.js buffering.jpg ./
RUN mkdir -p /app/data

# --expose-gc：允许应用手动触发 GC（与 pm2 部署的 --node-args 一致）
CMD ["node", "--expose-gc", "index.js"]
