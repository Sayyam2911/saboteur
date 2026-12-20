import type { NextConfig } from "next";

// Sent with every page: no framing by other sites (clickjacking), no MIME sniffing, no full URLs
// leaked to other sites, and none of the browser powers the app never uses.
const SECURITY_HEADERS = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
];

const config: NextConfig = {
  // The shared packages ship TypeScript source, not built JavaScript.
  transpilePackages: ["@saboteur/db", "@saboteur/shared"],
  // A small self-contained server for the Docker image (docker/web.Dockerfile).
  output: "standalone",
  outputFileTracingRoot: new URL("../..", import.meta.url).pathname,
  serverExternalPackages: ["pg"],
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
};

export default config;
