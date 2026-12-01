FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY public ./public
RUN mkdir -p data && chown -R node:node /app
USER node
# Los datos (SQLite y fotos) van en /app/data: monta ahí un volumen persistente (Railway: Volume en /app/data).
EXPOSE 3000
CMD ["node", "dist/server.js"]
