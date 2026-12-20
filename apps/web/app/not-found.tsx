import type { Metadata } from "next";
import Link from "next/link";
import { City } from "@/components/City.tsx";
import { Logo } from "@/components/Logo.tsx";
import { landingCity } from "@/lib/city.ts";

export const metadata: Metadata = { title: "Not found" };

// A page that doesn't exist: a quiet night street with one tower missing.

const CITY = landingCity().filter((_, i) => i % 3 === 0);

export default function NotFound() {
  return (
    <main id="content" tabIndex={-1} className="night night-band lost">
      <City towers={CITY} size={26} plate={480} variant="night" style={{ left: "78%", top: "92%" }} className="band-city" />
      <div className="wrap topbar" style={{ position: "relative", zIndex: 2 }}>
        <Logo href="/" />
      </div>
      <div className="wrap" style={{ position: "relative", zIndex: 1, paddingTop: 60, paddingBottom: 140 }}>
        <div className="mono" style={{ fontSize: 14, color: "#8D97B8", letterSpacing: "0.04em" }}>
          404
        </div>
        <h1 className="page-title" style={{ marginTop: 18, color: "#E9ECF6", maxWidth: "11em" }}>
          Nothing was built on this street.
        </h1>
        <p className="lede" style={{ maxWidth: 560 }}>
          The page you asked for isn&apos;t here. It may have moved, or the link may be wrong.
        </p>
        <div className="hand pop" aria-hidden="true" style={{ ["--d" as string]: "400ms", ["--r" as string]: "-3deg", marginTop: 18, fontSize: 27, color: "#FF9A55" }}>
          not a bug we planted, promise
        </div>
        <div className="row" style={{ marginTop: 30 }}>
          <Link href="/dashboard" className="btn btn-orange">
            Go to the dashboard
          </Link>
          <Link href="/" className="btn btn-ghost-night">
            Back to the start
          </Link>
        </div>
      </div>
    </main>
  );
}
