# The sealed run container (docs/02 "Run container sandbox"): one per target, holds the checkout
# and runs its install, tests and StrykerJS. No secrets, no database, no push rights. The worker
# starts it with `docker run --cap-drop ALL --memory ... -v <checkout>:/work` and execs into it.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

# StrykerJS itself is installed into each checkout (no-save) so its version matches the project's
# test runner; this only warms the npm cache.
RUN npm cache add @stryker-mutator/core @stryker-mutator/vitest-runner @stryker-mutator/jest-runner || true

ENV CI=true NODE_ENV=development npm_config_fund=false npm_config_audit=false
WORKDIR /work
CMD ["sleep", "infinity"]
