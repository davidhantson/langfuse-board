FROM node:22-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

WORKDIR /app
# The source is commonly a checkout; an immutable GitHub archive has a top-level directory.
ARG SOURCE_ROOT=.
COPY ${SOURCE_ROOT}/package.json ${SOURCE_ROOT}/pnpm-workspace.yaml ${SOURCE_ROOT}/pnpm-lock.yaml ./
COPY ${SOURCE_ROOT}/packages/shared/package.json packages/shared/
COPY ${SOURCE_ROOT}/apps/api/package.json apps/api/
COPY ${SOURCE_ROOT}/apps/dashboard/package.json apps/dashboard/

# Install dependencies
FROM base AS deps
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

# Build shared
FROM deps AS build-shared
COPY ${SOURCE_ROOT}/packages/shared/ packages/shared/
COPY ${SOURCE_ROOT}/tsconfig.base.json ./
RUN pnpm --filter @langfuse-board/shared build

# Build dashboard
FROM build-shared AS build-dashboard
COPY ${SOURCE_ROOT}/apps/dashboard/ apps/dashboard/
RUN pnpm --filter @langfuse-board/dashboard build

# Build the API with its existing TypeScript toolchain
FROM build-shared AS build-api
COPY ${SOURCE_ROOT}/apps/api/src apps/api/src
COPY ${SOURCE_ROOT}/apps/api/tsconfig.json apps/api/
RUN pnpm --filter @langfuse-board/api build

# Targeted regression verification; not included in the production image.
FROM build-api AS verify-board
COPY ${SOURCE_ROOT}/apps/api/vitest.config.ts ${SOURCE_ROOT}/apps/api/vitest.integration.config.ts apps/api/
RUN pnpm --filter @langfuse-board/api exec vitest run --config vitest.config.ts src/__tests__/unit/langfuse-client.test.ts
RUN pnpm --filter @langfuse-board/api exec vitest run --config vitest.integration.config.ts src/__tests__/integration/breakdown.test.ts src/__tests__/integration/config-route.test.ts src/__tests__/integration/features.test.ts src/__tests__/integration/users-detail.test.ts src/__tests__/integration/timeseries.test.ts src/__tests__/integration/anomalies.test.ts src/__tests__/integration/usage.test.ts

# Production image
FROM base AS production
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --prod

COPY --from=build-shared /app/packages/shared/dist packages/shared/dist
COPY --from=build-api /app/apps/api/dist apps/api/dist
COPY --from=build-dashboard /app/apps/dashboard/dist apps/dashboard/dist

EXPOSE 3001
ENV NODE_ENV=production

CMD ["node", "apps/api/dist/index.js"]
