FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --offline --omit=dev --no-audit --no-fund

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data SECRET_FILE=/vault/master.key BIND=0.0.0.0 PORT=8080
RUN mkdir -p /data /vault && chown node:node /data /vault && chmod 700 /data /vault
COPY --from=build /app/dist ./dist
COPY --from=build /app/public ./public
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./
COPY src/kit/LICENSE src/kit/THIRD_PARTY_NOTICES.md ./licenses/
USER node
EXPOSE 8080
CMD ["node","dist/server.js"]
