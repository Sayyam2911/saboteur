"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { shiftCookie } from "@/lib/shift-cookie.ts";

/** Moon/sun switch in the top bar. Flips the page at once, then lets the server catch up. */
export function NightShiftToggle({ initial }: { initial: boolean }) {
  const [night, setNight] = useState(initial);
  const [, start] = useTransition();
  const router = useRouter();
  const flip = () => {
    const next = !night;
    setNight(next);
    document.cookie = shiftCookie(next);
    document.querySelectorAll("[data-shift]").forEach((el) => el.classList.toggle("shift-night", next));
    start(() => router.refresh());
  };
  return (
    <button type="button" className="shift-toggle" aria-pressed={night} onClick={flip} title={night ? "Switch to day" : "Switch to night shift"}>
      {night ? (
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r="3.4" fill="#FF9A55" />
          <g stroke="#FF9A55" strokeWidth="1.5" strokeLinecap="round">
            <path d="M8 1v2M8 13v2M1 8h2M13 8h2M3 3l1.4 1.4M11.6 11.6L13 13M3 13l1.4-1.4M11.6 4.4L13 3" />
          </g>
        </svg>
      ) : (
        <svg width="16" height="16" viewBox="0 0 40 40" aria-hidden="true">
          <path d="M26 6 A 15 15 0 1 0 34 30 A 12 12 0 1 1 26 6 Z" fill="currentColor" />
        </svg>
      )}
      Night shift
    </button>
  );
}
