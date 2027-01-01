# Build from the workspace root: docker build -f examples/custom-adapter/Dockerfile .
FROM node:26.15.1-trixie-slim
WORKDIR /app
RUN npm install --global pnpm@12.31.0
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch --filter '{examples/custom-adapter}...'
COPY package.json ./
COPY packages/engine/package.json ./packages/engine/package.json
COPY apps/server/package.json ./apps/server/package.json
COPY examples/custom-adapter/package.json ./examples/custom-adapter/package.json
RUN pnpm install --filter 'otp-router-custom-adapter-example...' --frozen-lockfile --offline
COPY tsconfig.base.json ./
COPY packages/engine ./packages/engine
COPY examples/custom-adapter ./examples/custom-adapter
RUN pnpm --filter @otp-router/engine build && pnpm --filter otp-router-custom-adapter-example build
CMD ["node", "examples/custom-adapter/dist/smoke.js"]
