# The worker (apps/worker): scheduler, Omega run controller, Tirion sessions, Judge, git and GitHub.
# Node runs the TypeScript sources directly (type stripping), so there is no build step.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl docker.io gnupg procps \
 && rm -rf /var/lib/apt/lists/*

# Tirion's CLI, from Sonar's official installer (it checks the release's signature with gpg),
# installed for the unprivileged user that runs it. TIRION_INSTALL replaces the command, or "none"
# leaves Tirion out (AI_MODE=offline still works). Its sign-in lives in /home/node/.tirion, a folder
# on the host (docker-compose.yml), never in the image.
ARG TIRION_INSTALL=""
ENV PATH=/home/node/.local/bin:$PATH
USER node
RUN set -e; \
  if [ "$TIRION_INSTALL" = "none" ]; then echo "Tirion left out of this image"; \
  elif [ -n "$TIRION_INSTALL" ]; then HOME=/home/node sh -c "$TIRION_INSTALL"; \
  else \
    curl --proto '=https' -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh -o /tmp/install-tirion.sh; \
    HOME=/home/node sh /tmp/install-tirion.sh --no-app --no-shell-update; \
    rm /tmp/install-tirion.sh; \
    tirion --version; \
  fi
USER root

# SonarQube's scanner. It fetches its engine on first use, into the user's home folder.
RUN npm install -g --ignore-scripts @sonar/scan@5.1.0

WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY apps/worker/package.json apps/worker/
# No dependency needs an install script (checked in package-lock.json), so none are run.
RUN npm ci --ignore-scripts --omit=dev --workspace @saboteur/worker --include-workspace-root=false

COPY packages packages
COPY apps/worker apps/worker

ENV NODE_ENV=production
# Unprivileged "node" user (uid 1000). It reaches the Docker socket through the socket's group
# (DOCKER_GID in docker-compose.yml) and owns /var/lib/saboteur on the host (see the compose file).
USER node
CMD ["node", "apps/worker/src/main.ts"]
