"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/dashboard", label: "Home" },
  { href: "/runs", label: "Past runs" },
  { href: "/settings", label: "Settings" },
  { href: "/repos", label: "Repository" },
];

export function NavLinks() {
  const path = usePathname();
  return (
    <>
      {LINKS.map((l) => (
        <Link key={l.href} href={l.href} aria-current={path === l.href || (l.href !== "/dashboard" && path.startsWith(l.href)) ? "page" : undefined}>
          {l.label}
        </Link>
      ))}
    </>
  );
}
