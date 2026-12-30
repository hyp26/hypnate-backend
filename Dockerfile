FROM node:22-bookworm-slim

# Prisma's native engines need OpenSSL and a trusted certificate store.
RUN apt-get update && \
    apt-get install -y --no-install-recommends openssl ca-certificates poppler-utils util-linux && \
    rm -rf /var/lib/apt/lists/* && \
    mkdir -p /app/uploads && chown -R node:node /app

WORKDIR /app
USER node

COPY --chown=node:node package.json package-lock.json ./
# Keep the Prisma CLI and build/test tools available for explicit migration
# and validation jobs using this same image. Install only lockfile versions.
RUN npm ci --include=dev --no-audit --no-fund

COPY --chown=node:node prisma/ ./prisma/
COPY --chown=node:node src/ ./src/
COPY --chown=node:node scripts/ ./scripts/
COPY --chown=node:node tsconfig.json ./

RUN ./node_modules/.bin/prisma generate && npm run build

EXPOSE 4000

# The deployment operator runs Prisma separately with the migrator role.
# The application container never applies migrations on startup.
CMD ["node", "dist/index.js"]
