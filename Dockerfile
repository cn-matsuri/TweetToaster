# Node.js 24 is an LTS line with security releases until 2028-04-30. Both
# workflows read the line from here and run the tests on it. The images of
# later lines no longer include corepack, which this file and the workflows
# use to get pnpm: moving up means installing pnpm another way.
FROM node:24-bookworm-slim

# Chromium is installed from Debian's security archive when the image is
# built, so an image is only as patched as it is recent. The publish workflow
# rebuilds it every week without cache; redeploy regularly to pick that up.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      chromium \
      fonts-noto-cjk \
      fonts-noto-color-emoji \
      tini \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable

# Corepack fetches pnpm during the build; never wait for a confirmation.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0

WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod

COPY --chown=node:node . .
RUN mkdir -p Matsuri_translation/frontend/cache \
    && chown -R node:node Matsuri_translation/frontend/cache

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8082 \
    CHROMIUM_PATH=/usr/bin/chromium

USER node
EXPOSE 8082

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8082)+'/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

ENTRYPOINT ["tini", "--"]
CMD ["node", "src/index.mjs"]
