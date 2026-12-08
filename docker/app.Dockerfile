# The web app and the bridge share one image; compose picks the command.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/web/package.json apps/web/
COPY packages/bridge/package.json packages/bridge/
COPY packages/commands/package.json packages/commands/
COPY packages/runtime/package.json packages/runtime/
COPY packages/link/package.json packages/link/
COPY apps/desktop/package.json apps/desktop/
RUN npm ci --no-audit --no-fund
COPY . .
# NEXT_PUBLIC_MQTT_WS_URL is deliberately unset: the map then connects to port 9002 on
# whatever host served it.
RUN npm run build -w @scdrone/web

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
EXPOSE 3210
CMD ["npm", "run", "start", "-w", "@scdrone/web"]
