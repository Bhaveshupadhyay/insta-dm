# insta-dm api / worker / migrate (one image, three commands).
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY server ./server
COPY web ./web
RUN npm run build:web \
 && npx esbuild server/main.ts --bundle --platform=node --format=esm --target=node22 \
      --packages=external --sourcemap --outfile=dist/main.js \
 && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production NODE_OPTIONS=--enable-source-maps
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY server/migrations ./server/migrations
COPY scripts/compare-shadow.mjs scripts/import-d1.mjs scripts/export-vps-to-d1.mjs ./scripts/
USER node
CMD ["node", "dist/main.js", "api"]
