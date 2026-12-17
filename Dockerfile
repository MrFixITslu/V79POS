ARG NODE_BASE=node@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914
FROM ${NODE_BASE} AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY packages/domain/package.json packages/domain/package.json
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm db:generate && pnpm build

# Prisma CLI remains a production dependency for the existing migration job.
FROM build AS production-deps
# Start from empty dependency directories inside this disposable build stage.
# Retain the content-addressed pnpm cache, compiled application and migration schema.
RUN rm -rf /app/node_modules /app/apps/api/node_modules /app/packages/domain/node_modules && \
    CI=true pnpm install --prod --offline --frozen-lockfile --ignore-scripts && pnpm db:generate && \
    test -z "$(find /app/node_modules/.pnpm -maxdepth 1 -type d \( -name 'vitest@*' -o -name 'vite@*' -o -name 'tinypool@*' -o -name '@vitest+*' \) -print)"

FROM ${NODE_BASE} AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=production-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=production-deps --chown=node:node /app/apps ./apps
COPY --from=production-deps --chown=node:node /app/packages ./packages
COPY --from=build --chown=node:node /app/prisma ./prisma
COPY --from=build --chown=node:node /app/dashboard-events ./dashboard-events
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY scripts/docker-entrypoint.sh /app/scripts/docker-entrypoint.sh
RUN apk upgrade --no-cache && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v1.22.22 && \
    rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg && \
    test -x node_modules/.bin/prisma && \
    test ! -e apps/api/node_modules/.bin/vitest && \
    test ! -e packages/domain/node_modules/.bin/vitest
RUN chmod 755 /app/scripts/docker-entrypoint.sh \
 && find /app/apps/api/public -type d -exec chmod 755 {} + \
 && find /app/apps/api/public -type f -exec chmod 644 {} +
ENTRYPOINT ["/app/scripts/docker-entrypoint.sh"]
USER node
CMD ["node", "apps/api/dist/server.js"]
