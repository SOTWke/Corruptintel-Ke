FROM node:20-alpine AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/ai/package.json packages/ai/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/jobs/package.json packages/jobs/package.json
COPY packages/security/package.json packages/security/package.json
COPY packages/shared/package.json packages/shared/package.json
RUN npm ci --omit=dev --workspace=apps/worker --workspace=packages/ai \
    --workspace=packages/database --workspace=packages/jobs \
    --workspace=packages/shared

FROM node:20-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node apps/worker/package.json apps/worker/package.json
COPY --chown=node:node apps/worker/src apps/worker/src
COPY --chown=node:node apps/worker/seed-documents apps/worker/seed-documents
COPY --chown=node:node packages/ai packages/ai
COPY --chown=node:node packages/database packages/database
COPY --chown=node:node packages/jobs packages/jobs
COPY --chown=node:node packages/shared packages/shared
USER node
WORKDIR /app/apps/worker
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "process.kill(1, 0)"
CMD ["npm", "run", "start"]
