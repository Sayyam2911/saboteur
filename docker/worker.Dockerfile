# The worker (apps/worker): scheduler, Omega run controller, Tirion sessions, Judge, git and GitHub.
# Node runs the TypeScript sources directly (type stripping), so there is no build step.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl docker.io \
 && rm -rf /var/lib/apt/lists/*

# Tirion's CLI: pass the install command for your Tirion release at build time, for example
#   docker compose build --build-arg TIRION_INSTALL="npm i -g <tirion package>" worker
# or mount the binary and set TIRION_BIN. Without it, AI_MODE=offline still works.
ARG TIRION_INSTALL=""
RUN if [ -n "$TIRION_INSTALL" ]; then sh -c "$TIRION_INSTALL"; else echo "Tirion not installed in this image (TIRION_INSTALL is empty)"; fi

WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY apps/worker/package.json apps/worker/
RUN npm ci --omit=dev --workspace @saboteur/worker --include-workspace-root=false

COPY packages packages
COPY apps/worker apps/worker

ENV NODE_ENV=production
CMD ["node", "apps/worker/src/main.ts"]
