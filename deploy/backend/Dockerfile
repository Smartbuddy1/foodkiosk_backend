FROM node:24.16.0-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl sqlite3 ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
COPY server/package.json server/
COPY shared/package.json shared/
COPY server/prisma server/prisma
RUN npm ci -w server -w @food/shared --no-audit --no-fund && ./node_modules/.bin/prisma generate --schema server/prisma/schema.prisma
COPY shared shared
COPY server/src server/src
COPY server/tsconfig.json server/
COPY deploy/backend/bootstrap.mjs ./
RUN npm -w @food/shared run build && npm -w server run build && install -d -o node -g node /app/logs /data && touch /data/.initialized
USER node
ENV NODE_ENV=production PORT=4000 DATABASE_URL=file:/data/food.db TZ=Asia/Kolkata
EXPOSE 4000
CMD ["node","server/dist/index.js"]
