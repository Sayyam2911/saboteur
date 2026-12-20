"use client";

import { useEffect, useRef } from "react";
import { LOOKS, NIGHT_SHIFT_LOOKS, type Tower } from "@/lib/city.ts";

// The 3D isometric city, drawn with CSS 3D transforms (no WebGL). Each tower is five faces.

interface CityProps {
  towers: Tower[];
  /** Footprint of one tower in px. */
  size: number;
  /** Plate side length in px. */
  plate: number;
  variant: "night" | "day";
  /** Tilt the city with the pointer (landing hero). */
  tilt?: boolean;
  style?: React.CSSProperties;
  className?: string;
  /** Day city drawn for night shift: same towers and motion, night colours. */
  dark?: boolean;
}

export function City({ towers, size, plate, variant, tilt = false, style, className, dark = false }: CityProps) {
  const tiltRef = useRef<HTMLDivElement>(null);
  const baseX = variant === "night" ? 62 : 60;

  useEffect(() => {
    if (!tilt) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onMove = (e: PointerEvent) => {
      const el = tiltRef.current;
      if (!el || mq.matches) return;
      const x = e.clientX / window.innerWidth - 0.5;
      const y = e.clientY / window.innerHeight - 0.5;
      el.style.transform = `rotateX(${baseX - y * 10}deg) rotateY(${x * 8}deg)`;
    };
    const onMq = () => {
      if (mq.matches && tiltRef.current) tiltRef.current.style.transform = `rotateX(${baseX}deg)`;
    };
    window.addEventListener("pointermove", onMove);
    mq.addEventListener("change", onMq);
    return () => {
      window.removeEventListener("pointermove", onMove);
      mq.removeEventListener("change", onMq);
    };
  }, [tilt, baseX]);

  const half = plate / 2;
  const night = variant === "night";
  const gridStep = size + (night ? 18 : 16);
  return (
    <div className={`scene ${night ? "" : "day-city"} ${className ?? ""}`} aria-hidden="true" style={style}>
      <div ref={tiltRef} className="tilt" style={{ transform: `rotateX(${baseX}deg)` }}>
        <div className={`plate ${night ? "spin" : "drift"}`} style={{ left: -half, top: -half, width: plate, height: plate, transform: "rotateZ(-38deg)" }}>
          <div className={night ? "grid-night" : "grid-day"} style={{ inset: night ? -320 : -260, backgroundSize: `${gridStep}px ${gridStep}px` }} />
          {towers.map((t, i) => {
            const look = (dark ? NIGHT_SHIFT_LOOKS : LOOKS)[t.look];
            const flip = t.look === "flip";
            const delay: React.CSSProperties = night ? { animationDelay: `${t.delay}ms` } : { transitionDelay: `${t.delay}ms` };
            const faceCls = `f ${flip ? "fs" : ""}`;
            return (
              <div key={i} className="tower" style={{ left: t.x, top: t.y, width: size, height: size }}>
                <div className={`f ${flip ? "ft" : ""}`} style={{ width: size, height: size, backgroundColor: look.top, boxShadow: look.glow, transform: `translateZ(${t.h}px)`, ...delay }} />
                <div className={`${faceCls} side`} style={{ left: 0, top: size, width: size, height: t.h, backgroundColor: look.a, transformOrigin: "top", transform: "rotateX(90deg)", ...delay }} />
                <div className={`${faceCls} side`} style={{ left: 0, top: -t.h, width: size, height: t.h, backgroundColor: look.c, transformOrigin: "bottom", transform: "rotateX(-90deg)", ...delay }} />
                <div className={faceCls} style={{ left: size, top: 0, width: t.h, height: size, backgroundColor: look.b, transformOrigin: "left", transform: "rotateY(-90deg)", ...delay }} />
                <div className={faceCls} style={{ left: -t.h, top: 0, width: t.h, height: size, backgroundColor: look.c, transformOrigin: "right", transform: "rotateY(90deg)", ...delay }} />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
