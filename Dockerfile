# Build frontend assets
FROM node:22-slim AS client-builder
WORKDIR /app

COPY client/package.json client/package-lock.json ./client/
RUN npm ci --prefix client

COPY client/ ./client/
RUN npm run build --prefix client

# Production runtime (Node 22+ required for node:sqlite)
FROM node:22-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=5000

COPY package.json package-lock.json ./
COPY server/package.json server/package-lock.json ./server/
RUN npm ci --prefix server --omit=dev

COPY server/ ./server/
COPY --from=client-builder /app/client/dist ./client/dist

RUN mkdir -p /app/data /app/storage

EXPOSE 5000

CMD ["npm", "start"]
