import { requireUser } from "@/lib/session.ts";

export const dynamic = "force-dynamic";

/** Every dashboard page needs a signed-in user; each page draws its own header (AppHeader). */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  await requireUser();
  return <div style={{ background: "#F5F3EF", color: "#0B1024", minHeight: "100vh" }}>{children}</div>;
}
