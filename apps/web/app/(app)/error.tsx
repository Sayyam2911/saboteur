"use client";

import Link from "next/link";
import { useEffect } from "react";

// Something went wrong while drawing a dashboard page (usually the database could not be reached).
// The worker keeps running on its own; this only affects the page.

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  return (
    <main id="content" tabIndex={-1} className="night night-band" style={{ minHeight: "100vh" }}>
      <div className="wrap" style={{ position: "relative", zIndex: 1, paddingTop: 120, paddingBottom: 140 }}>
        <div className="mono" style={{ fontSize: 14, color: "#8D97B8", letterSpacing: "0.04em" }}>
          {error.digest ? `error ${error.digest}` : "error"}
        </div>
        <h1 className="page-title" style={{ marginTop: 18, color: "#E9ECF6", maxWidth: "11em" }}>
          The lights went out on this page.
        </h1>
        <p className="lede" style={{ maxWidth: 560 }}>
          We couldn&apos;t load it just now. Tonight&apos;s run isn&apos;t affected: the worker keeps going on its own.
        </p>
        <div className="row" style={{ marginTop: 30 }}>
          <button type="button" className="btn btn-orange" onClick={reset}>
            Try again
          </button>
          <Link href="/dashboard" className="btn btn-ghost-night">
            Go to the dashboard
          </Link>
        </div>
      </div>
    </main>
  );
}
