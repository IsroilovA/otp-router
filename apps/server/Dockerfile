# The lockfile alone selects the packages, so manifest edits that leave it unchanged reuse the download.
FROM node:26.15.1-trixie-slim AS packages
WORKDIR /app
RUN npm install --global pnpm@12.31.0
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
# Keep only the store: an offline --prod install would leave fetched development packages in place.
RUN pnpm fetch --filter '{apps/server}...' && rm -rf node_modules
COPY package.json ./
COPY packages/engine/package.json ./packages/engine/package.json
COPY apps/server/package.json ./apps/server/package.json

FROM packages AS build
RUN pnpm install --filter '@otp-router/server...' --frozen-lockfile --offline
COPY tsconfig.base.json ./
COPY packages/engine ./packages/engine
COPY apps/server ./apps/server
RUN pnpm --filter @otp-router/engine build && pnpm --filter @otp-router/server build

FROM packages AS production-dependencies
RUN pnpm install --filter '@otp-router/server...' --frozen-lockfile --offline --prod

FROM node:26.15.1-trixie-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=production-dependencies /app/packages/engine/node_modules ./packages/engine/node_modules
COPY --from=production-dependencies /app/apps/server/node_modules ./apps/server/node_modules
COPY packages/engine/package.json ./packages/engine/package.json
COPY apps/server/package.json ./apps/server/package.json
COPY --from=build /app/packages/engine/dist ./packages/engine/dist
COPY --from=build /app/apps/server/dist ./apps/server/dist
RUN mkdir -p /app/apps/server/config
USER node
EXPOSE 3000 3001
CMD ["node", "apps/server/dist/main.js", "--config", "/app/apps/server/config/router.config.ts"]
