# Build from the repository root (see docker-compose.yml):
#   docker build -f apps/api/Dockerfile .
# Installing from the workspace lockfile with `npm ci` keeps image dependencies identical
# to the versions that were tested.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci --workspace apps/api --include-workspace-root=false
COPY apps/api/tsconfig.json apps/api/
COPY apps/api/src apps/api/src
RUN npm run build --workspace apps/api && cp -r apps/api/src/db/migrations apps/api/dist/db/migrations

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci --workspace apps/api --include-workspace-root=false --omit=dev && npm cache clean --force
COPY --from=build /app/apps/api/dist apps/api/dist
WORKDIR /app/apps/api
# Uploaded images (STORAGE_DRIVER=local) are written here. docker-compose.yml mounts a
# named volume at this path; a new volume inherits this ownership on first use.
RUN mkdir -p uploads && chown node:node uploads
# The API process itself runs as the unprivileged user from the base image.
USER node
EXPOSE 4000
CMD ["node", "dist/server.js"]
