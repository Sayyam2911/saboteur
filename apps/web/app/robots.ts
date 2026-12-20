import type { MetadataRoute } from "next";

/** The landing page and the sample report are public; everything behind sign-in is not. */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: ["/", "/sample"], disallow: ["/dashboard", "/runs", "/settings", "/repos", "/api/"] },
  };
}
