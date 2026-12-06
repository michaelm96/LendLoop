# The optional app image (ASVS 13.4.1): the final stage holds only Next's build output, so no .git, no sources and no
# secret. Pinned by tests/unit/dockerfile.test.ts. Node matches CI (22.23.5); the digest is the multi-arch index's.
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

FROM node:22.23.5-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694
WORKDIR /app
# HOSTNAME: Docker sets it to the container id, and server.js binds to it.
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
# Left owned by root, so the node user that runs the app can't rewrite it. No public/ at this commit (the test checks).
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
USER node
EXPOSE 3000
CMD ["node", "server.js"]
