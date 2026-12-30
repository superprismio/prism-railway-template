FROM node:22-bookworm-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./

RUN npm ci

# Install Playwright's pinned Chromium build and its Debian runtime libraries so
# Codex jobs can run reliable browser automation without mutating a live deploy.
# Preserve the browser install location when jobs use a private XDG cache.
ENV PLAYWRIGHT_BROWSERS_PATH=/root/.cache/ms-playwright
RUN npx playwright install --with-deps chromium \
  && node -e "const { chromium } = require('playwright'); const fs = require('node:fs'); if (!fs.existsSync(chromium.executablePath())) process.exit(1)"

RUN npm install -g @railway/cli

COPY . .

RUN npm run build \
  && npm prune --omit=dev

# Direct Node startup does not get npm run's automatic local executable path.
ENV PATH="/app/node_modules/.bin:${PATH}"

EXPOSE 3030

# Reap orphaned browser/command children instead of leaving zombies under npm.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/index.js"]
