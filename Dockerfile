# syntax=docker/dockerfile:1

FROM node:20-alpine AS build
RUN apk add --no-cache openssl
WORKDIR /app

# Install dependencies first so source changes reuse this layer.
COPY package.json package-lock.json ./
RUN npm ci

# Prisma client is generated into src/generated/prisma (see prisma/schema.prisma).
COPY prisma ./prisma
COPY prisma.config.ts ./
RUN npx prisma generate \
 && npx prisma -v \
 && find node_modules/@prisma/engines -name "schema-engine*" -type f | grep -q .

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:20-alpine AS runtime
RUN apk add --no-cache openssl
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000

# Keep node_modules from the build stage: the same image runs the API, the
# recurrence cron (dist/jobs/processRecurrences.js) and one-shot migrations
# (prisma migrate deploy), so the Prisma CLI must be present at runtime.
COPY --from=build --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/prisma ./prisma
COPY --from=build --chown=node:node /app/prisma.config.ts ./prisma.config.ts

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
