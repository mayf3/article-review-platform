FROM node:22-alpine AS build

WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json vite.config.ts postcss.config.js tailwind.config.js ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV NODE_OPTIONS=--max-old-space-size=256

COPY --from=build /app/package*.json ./
COPY --from=build /app/dist/client ./dist/client
COPY --from=build /app/src/server ./src/server
COPY --from=build /app/node_modules ./node_modules

EXPOSE 3000
CMD ["node", "--import", "tsx", "src/server/index.ts"]
