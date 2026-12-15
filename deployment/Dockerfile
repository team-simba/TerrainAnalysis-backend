# Connected build only. The context is assembled by scripts/prepareDocker.mjs.
FROM node:22-bookworm-slim@sha256:7d44e1134e45410e9d513b5b0ca605e0d5b2140eee40fcf77e85f3dded87e4ce AS nodebase
WORKDIR /app

FROM nodebase AS frontend
COPY frontend/package*.json ./
RUN npm ci --no-audit --no-fund --ignore-scripts
COPY frontend/ ./
RUN VITE_API_BASE="" npm run build

FROM nodebase AS backend
COPY backend/package*.json ./
RUN npm ci --no-audit --no-fund --ignore-scripts
COPY backend/ ./
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM nodebase
ENV NODE_ENV=production TA_HOST=0.0.0.0 TA_PORT=8080 TA_DATA_DIR=/data TA_WEB_DIST_DIR=/app/web
RUN mkdir /data && chown node:node /data
COPY --from=backend /app/node_modules ./node_modules
COPY --from=backend /app/dist ./dist
COPY --from=backend /app/package.json ./
COPY --from=frontend /app/dist ./web
COPY seed/ ./seed/
USER node
EXPOSE 8080
CMD ["node", "dist/server.js"]
