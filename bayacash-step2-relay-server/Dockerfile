# Auth-bridge / fan-out manager. Separate from MediaMTX's own official
# image — see docker-compose.yml, which runs the two as sibling containers
# on a shared network so MEDIAMTX_RTMP_BASE_URL can stay loopback-simple
# in local dev and swap to the MediaMTX container's service name.
FROM node:20-alpine

# ffmpeg is the fan-out engine (spawned per destination) — not a build
# dependency, a runtime one.
RUN apk add --no-cache ffmpeg

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
COPY scripts ./scripts

ENV NODE_ENV=production
EXPOSE 8081

CMD ["node", "src/server.js"]
