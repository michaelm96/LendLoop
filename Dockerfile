# The app image (ASVS 13.4.1), the production path: the final stage, runtime, adds only Next's build output, so no .git,
# no sources and no secret, and its runtime (the squashed filesystem) has no npm, corepack or yarn, whose bytes stay in
# the base image's layers. Pinned by tests/unit/dockerfile.test.ts. Node matches CI (22.23.5); the digest is the
# multi-arch index's.
FROM node:22.23.5-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# Public values only: next build inlines them into the bundles. CLERK_SECRET_KEY is passed at run time, never here.
ARG NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
ARG NEXT_PUBLIC_CONVEX_URL
ENV NEXT_TELEMETRY_DISABLED=1
RUN : "${NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY:?build arg missing}" "${NEXT_PUBLIC_CONVEX_URL:?build arg missing}" && npm run build

FROM node:22.23.5-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS runtime
WORKDIR /app
# HOSTNAME: Docker sets it to the container id, and server.js binds to it.
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
# Left owned by root, so the node user that runs the app can't rewrite it. No public/ at this commit (the test checks).
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
# 15.2.1: the app never runs npm, npx, corepack or yarn (it starts with node server.js), and the npm the base image
# bundles carries the node image's npm advisories (security/advisories.json), so the runtime drops them, as root, before
# USER. CI scans this stage (Syft reads the squashed filesystem), so its scan finds none; the bytes stay in the base
# layers. rm without -f: a base image that no longer ships one of these fails the build, and this line gets updated.
RUN rm -r /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-v1.22.22 /usr/local/bin/yarn /usr/local/bin/yarnpkg
USER node
EXPOSE 3000
# node itself as PID 1, with no shell in the start path: the base image's ENTRYPOINT, docker-entrypoint.sh, is a
# #!/bin/sh script (busybox sh). No CMD, so nothing is appended. Next's server.js exits on SIGTERM.
ENTRYPOINT ["node", "server.js"]
