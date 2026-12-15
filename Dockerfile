# Online Render build only. For an offline installation, use the USB release (see INSTALL-he.md).
# Backend container (Node + Express + the map). Data lives in MongoDB (TA_MONGO_URI); the container keeps the map
# rasters and the tile cache.
#
#   docker build -t terrain-analysis-backend .
#   docker run -p 8000:8000 -e TA_MONGO_URI=... terrain-analysis-backend
#
# Building needs the internet (npm packages, the map); the image itself never goes online.

# --- 1. map data: rebuilt reproducibly from the public sources recorded in tools/datasets --------------------------
# (the rasters are not in git; build_region.py downloads exactly the recorded DEM tiles and Sentinel-2 scenes)
FROM python:3.13-slim AS map
WORKDIR /src
# libexpat1: needed by the GDAL bundled in the rasterio wheel (not in the slim image)
RUN apt-get update && apt-get install -y --no-install-recommends libexpat1 && rm -rf /var/lib/apt/lists/*
COPY tools/datasets/requirements.txt tools/datasets/
RUN pip install --no-cache-dir -r tools/datasets/requirements.txt
COPY tools/datasets/build_region.py tools/datasets/optimize_dataset.py tools/datasets/region-israel.scenes.json tools/datasets/
RUN python tools/datasets/build_region.py --id copernicus-s2-israel \
        --name "Copernicus DEM GLO-30 + Sentinel-2 – ישראל והסביבה" --bbox 34.15 29.3 36.1 33.7 \
        --scenes tools/datasets/region-israel.scenes.json --work /tmp/region --out /map \
    && python tools/datasets/optimize_dataset.py /map/copernicus-s2-israel \
    && rm -rf /tmp/region

# --- 2. server build ---------------------------------------------------------------------------------------------
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

# --- 3. runtime ----------------------------------------------------------------------------------------------------
FROM node:22-slim
# PORT: hosting platforms (Render) set their own
ENV NODE_ENV=production TA_HOST=0.0.0.0 PORT=8000 TA_DATA_DIR=/data
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY seed/area.json ./seed/area.json
# the map goes straight into the data folder (no copy at start-up); the folders the server writes exist, owned by its
# user, so a Docker volume mounted on one of them starts with that owner
COPY --from=map --chown=node /map /data/datasets
RUN mkdir -p /data/media /data/backups /data/imports /data/logs /data/tiles /data/terrain && chown -R node /data
USER node
EXPOSE 8000
CMD ["node", "dist/server.js"]
