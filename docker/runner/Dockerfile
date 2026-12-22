# The sealed run container (docs/02 "Run container sandbox"): one per target, holds the checkout
# and runs its install, tests and StrykerJS. No secrets, no database, no push rights. The worker
# starts it with `docker run --cap-drop ALL --memory ... -v <checkout>:/work` and execs into it.
FROM node:22-bookworm-slim

# procps: StrykerJS calls `ps` to stop its test runner processes.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates procps python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

# StrykerJS itself is installed into each checkout (no-save) so its version matches the project's
# test runner; this only warms the npm cache.
RUN npm cache add --ignore-scripts @stryker-mutator/core @stryker-mutator/vitest-runner @stryker-mutator/jest-runner || true

# NODE_ENV stays unset so the project's own test runner picks its usual mode (Vitest sets "test").
ENV CI=true npm_config_fund=false npm_config_audit=false
WORKDIR /work
# Runs as the image's unprivileged "node" user (uid 1000). The worker also runs as uid 1000, so the
# checkouts it clones and bind-mounts here are writable without any root in either container.
RUN chown node:node /work
USER node
CMD ["sleep", "infinity"]
