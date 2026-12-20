import type { Metadata } from "next";
import { requireUser } from "@/lib/session.ts";
import { nightShift } from "@/lib/shift.ts";

export const dynamic = "force-dynamic";

// Private pages: keep them out of search engines even if a link leaks.
export const metadata: Metadata = { robots: { index: false, follow: false } };

/** Every dashboard page needs a signed-in user; each page draws its own header (AppHeader). */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  await requireUser();
  const night = await nightShift();
  return (
    <div data-shift="" className={night ? "shift-night" : undefined} style={{ background: "var(--paper)", color: "var(--text-day)", minHeight: "100vh" }}>
      {children}
    </div>
  );
}
