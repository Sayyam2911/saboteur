import type { NextConfig } from "next";

const config: NextConfig = {
  // The shared packages ship TypeScript source, not built JavaScript.
  transpilePackages: ["@saboteur/db", "@saboteur/shared"],
  // A small self-contained server for the Docker image (docker/web.Dockerfile).
  output: "standalone",
  outputFileTracingRoot: new URL("../..", import.meta.url).pathname,
  serverExternalPackages: ["pg"],
  poweredByHeader: false,
};

export default config;
