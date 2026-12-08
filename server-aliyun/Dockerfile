# Build context must be the LookMe-Worker repository root:
#   docker build -f server-aliyun/Dockerfile -t lookme-server-aliyun .
FROM node:24-slim AS builder

WORKDIR /repo
COPY server-aliyun/package.json server-aliyun/package-lock.json* ./server-aliyun/
RUN npm --prefix server-aliyun install

COPY worker-cloudflare ./worker-cloudflare
COPY server-aliyun ./server-aliyun
# Copy .git only into the builder stage so build.mjs bakes HEAD SHA into dist/server.mjs.
COPY .git ./.git

RUN npm --prefix server-aliyun run build

FROM node:24-slim AS runtime

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8787
ENV HOST=0.0.0.0
ENV SQLITE_DB_PATH=/data/lookme.db

COPY --from=builder /repo/server-aliyun/package.json /repo/server-aliyun/package-lock.json* ./
RUN npm install --omit=dev

COPY --from=builder /repo/server-aliyun/dist ./dist
COPY --from=builder /repo/server-aliyun/scripts/migrate.mjs ./scripts/migrate.mjs
COPY --from=builder /repo/server-aliyun/scripts/import-d1.mjs ./scripts/import-d1.mjs
COPY --from=builder /repo/server-aliyun/scripts/users.mjs ./scripts/users.mjs
COPY --from=builder /repo/server-aliyun/scripts/lookme.mjs ./scripts/lookme.mjs
COPY --from=builder /repo/server-aliyun/scripts/backfill.mjs ./scripts/backfill.mjs
COPY --from=builder /repo/server-aliyun/scripts/daily-review.mjs ./scripts/daily-review.mjs
COPY --from=builder /repo/server-aliyun/scripts/ops.mjs ./scripts/ops.mjs
COPY --from=builder /repo/worker-cloudflare/worker-upload/migrations ./worker-cloudflare/worker-upload/migrations
COPY --from=builder /repo/worker-cloudflare/config/analysis-profiles.json ./worker-cloudflare/config/analysis-profiles.json

RUN mkdir -p /data
EXPOSE 8787

CMD ["node", "dist/server.mjs"]
