FROM node:24.18.0-alpine@sha256:a0b9bf06e4e6193cf7a0f58816cc935ff8c2a908f81e6f1a95432d679c54fbfd AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig*.json ./
COPY apps ./apps
COPY packages ./packages
COPY skills ./skills
COPY scripts ./scripts
COPY deploy ./deploy
COPY guide ./guide
COPY LICENSE NOTICE ./
RUN npm ci --no-audit --no-fund
RUN npm run build && npm run collector:pack
RUN npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24.18.0-alpine@sha256:a0b9bf06e4e6193cf7a0f58816cc935ff8c2a908f81e6f1a95432d679c54fbfd
ARG BOSS_REVISION=local
LABEL org.opencontainers.image.revision=$BOSS_REVISION
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY --from=build /app/.local/collector-release ./collector-release
COPY package.json ./package.json
COPY LICENSE NOTICE ./
COPY scripts/ops.mjs ./scripts/ops.mjs
COPY scripts/compose-bootstrap.mjs ./scripts/compose-bootstrap.mjs
USER node
EXPOSE 18600
CMD ["node", "dist/apps/api/src/main.js"]
