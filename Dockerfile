# The voice that reads questions aloud, in its own stage so it stays cached.
FROM node:24-slim AS voice
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl bzip2
COPY scripts/fetch-voice.sh /
RUN /fetch-voice.sh /voice-model

# Debian rather than Alpine: the speech library needs glibc.
FROM node:24-slim

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=voice /voice-model ./voice-model
COPY server.js ./
COPY lib ./lib
COPY scripts ./scripts
COPY public ./public
COPY examples ./examples

RUN mkdir -p /data && chown -R node:node /data && chmod 700 /data
USER node

EXPOSE 3000
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

# node:sqlite is still labelled experimental, which is only noise in the logs
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
