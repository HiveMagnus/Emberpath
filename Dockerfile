ARG RUNTIME_IMAGE=ghcr.io/hivemagnus/hive-node-runtime:26.15.0-1@sha256:c552e2e4c18ebaffe176d2baf6e1fc8165b8e327161f5595949b374f764b10c5
FROM node:24.22.3-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS build
WORKDIR /build
RUN apt-get update -qq && apt-get install -y --no-install-recommends python3 make g++ ca-certificates && rm -rf /var/lib/apt/lists/*
COPY . .
RUN npm ci --ignore-scripts && npm --prefix tooling/release ci --ignore-scripts && npm run build && npm prune --omit=dev --ignore-scripts
# Prisma Client's optional peer can survive npm prune as devOptional.
# Keep the generated client and SQLite adapter, never the CLI or its engines.
RUN rm -rf node_modules/.bin/prisma node_modules/prisma node_modules/@prisma/engines

FROM ${RUNTIME_IMAGE}
USER root
ENV NODE_ENV=production HOST=0.0.0.0 HIVE_AUTO_MIGRATE=false HIVE_AUTO_UPGRADE=false HIVE_UPDATE_CHECK=false HIVE_HOME=/data
RUN mkdir /data && chown node:node /data
WORKDIR /app
COPY --from=build --chown=node:node /build/package.json /app/package.json
COPY --from=build --chown=node:node /build/node_modules /app/node_modules
COPY --from=build --chown=node:node /build/dist /app/dist
COPY LICENSE NOTICE /app/
# Exercise the copied native SQLite artifact against the final glibc runtime.
RUN node -e "const {DatabaseSync}=require('@photostructure/sqlite'); const db=new DatabaseSync(':memory:'); db.exec('CREATE TABLE proof (value TEXT)'); db.prepare('INSERT INTO proof VALUES (?)').run('synthetic'); if(db.prepare('SELECT value FROM proof').get().value !== 'synthetic') process.exit(1); db.close()"
COPY scripts/container-health.mjs /app/healthcheck.mjs
ENV HIVE_HEALTH_URL=https://localhost:4020/health/ready
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 CMD ["node", "/app/healthcheck.mjs"]
USER node
WORKDIR /app/.
# Fail on a repackaged schema engine. Prove migrations and generated queries
# still work as the runtime user, without downloads or a persistent test DB.
RUN --network=none --mount=type=tmpfs,target=/tmp node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
const forbidden = /(?:^|\/)(?:schema[-_]engine[^/]*|node_modules\/(?:prisma|@prisma\/engines|\.bin\/prisma))$/i;
assert.deepEqual(readdirSync('/app', { recursive: true }).filter(path => forbidden.test(path)), []);
process.env.NODE_ENV = 'test';
process.env.HIVE_ROUTER_SECRET = crypto.randomUUID();
process.env.DATA_DIR = '/tmp/data';
process.env.TRACE_DIR = '/tmp/trace';
const { ensureSqliteSchema } = await import('./dist/src/storage/schema.js');
await ensureSqliteSchema();
await ensureSqliteSchema();
const { prisma } = await import('./dist/src/storage/client.js');
assert.equal(await prisma.provider.count(), 0);
await prisma.$disconnect();
JS
VOLUME ["/data"]
EXPOSE 4020 9443
ENTRYPOINT ["node", "dist/src/index.js"]
