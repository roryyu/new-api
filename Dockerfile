FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d AS builder-web

WORKDIR /build/web
COPY web/package.json web/bun.lock ./
RUN bun install --frozen-lockfile
COPY ./web ./
COPY ./VERSION /build/VERSION
RUN DISABLE_ESLINT_PLUGIN='true' VITE_REACT_APP_VERSION=$(cat /build/VERSION) bun run build

FROM node:24-bookworm-slim AS builder-node

WORKDIR /build/server-node
COPY server-node/package.json server-node/package-lock.json ./
RUN npm ci
COPY ./server-node ./
# Prisma clients are generated for every supported dialect; the gateway picks
# one at runtime from SQL_DSN/LOG_SQL_DSN.
RUN npm run prisma:generate && npm run build

FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates tzdata wget \
    && rm -rf /var/lib/apt/lists/* \
    && update-ca-certificates

# The whole server tree is copied so the native addons (better-sqlite3, sharp,
# Prisma adapters) stay matched to this base image. `FRONTEND_PATH` points at
# the bundle built above instead of the default cwd-relative `web/dist`.
WORKDIR /app
COPY --from=builder-node /build/server-node ./
COPY --from=builder-web /build/web/dist /data/web/dist
COPY LICENSE NOTICE THIRD-PARTY-LICENSES.md /licenses/

ENV NODE_ENV=production \
    FRONTEND_PATH=/data/web/dist
EXPOSE 3000
WORKDIR /data
ENTRYPOINT ["node", "/app/dist/main.js"]
