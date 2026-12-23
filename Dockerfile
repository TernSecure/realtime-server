ARG NODE_VERSION=26

# ---- Build: compile TypeScript ----
FROM node:${NODE_VERSION}-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY prisma/package.json prisma/package-lock.json ./prisma/
RUN npm ci --prefix prisma
# npm does not run install scripts by default: download the migration engine now,
# so that migrations need no internet access and no write access at deploy time.
RUN node prisma/node_modules/@prisma/engines/scripts/postinstall.js
COPY tsconfig.json ./
COPY prisma ./prisma
COPY src ./src
RUN npm run build

# ---- Production dependencies only ----
FROM node:${NODE_VERSION}-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ---- Runtime ----
FROM node:${NODE_VERSION}-slim AS runtime
ARG PORT=3000
ENV NODE_ENV=production \
    PORT=${PORT}
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# Migrations and the Prisma CLI, used only by a one-off container (deploy/remote-deploy.sh).
COPY --from=build /app/prisma ./prisma
COPY package.json ./

# The node image ships a non-root "node" user; app files stay root-owned and read-only to it.
USER node
EXPOSE ${PORT}

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/status').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

# Exec form: node is PID 1 and receives SIGTERM directly (no npm or shell in between).
CMD ["node", "dist/server.js"]
