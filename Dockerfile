# The optional app image (ASVS 13.4.1): the final stage holds only Next's build output, so no .git, no sources and no
# secret. Pinned by tests/unit/dockerfile.test.ts. Node matches CI (22.23.4); the digest is the multi-arch index's.
FROM node:22.23.4-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# Public values only: next build inlines them into the bundles. CLERK_SECRET_KEY is passed at run time, never here.
ARG NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
ARG NEXT_PUBLIC_CONVEX_URL
ENV NEXT_TELEMETRY_DISABLED=1
RUN : "${NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY:?build arg missing}" "${NEXT_PUBLIC_CONVEX_URL:?build arg missing}" && npm run build

FROM node:22.23.4-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202
WORKDIR /app
# HOSTNAME: Docker sets it to the container id, and server.js binds to it.
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
# Left owned by root, so the node user that runs the app can't rewrite it. No public/ at this commit (the test checks).
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
USER node
EXPOSE 3000
CMD ["node", "server.js"]
