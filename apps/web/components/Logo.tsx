import Link from "next/link";

/** Three towers, the middle one glowing orange. */
export function Logo({ href = "/", day = false }: { href?: string; day?: boolean }) {
  const side = day ? "#2448C9" : "#2A3F86";
  return (
    <Link href={href} className="brand">
      <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden="true">
        <rect x="1" y="9" width="6" height="12" fill={side} />
        <rect x="8" y="3" width="6" height="18" fill="#FF8A3D" />
        <rect x="15" y="12" width="6" height="9" fill={side} />
      </svg>
      <span>Saboteur</span>
    </Link>
  );
}
