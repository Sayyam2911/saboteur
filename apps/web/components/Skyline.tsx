import { skyline, type SkylineInput } from "@/lib/skyline.ts";

const FILL = { miss: "#FF9A55", caught: "#7FA0FF", dark: "#18224A" } as const;

export function Skyline({ services, width = 280, height = 90, mode = "after", label }: { services: SkylineInput[]; width?: number; height?: number; mode?: "before" | "after"; label?: string }) {
  const bars = skyline(services, width, height, mode);
  const used = bars.length ? (bars.at(-1)!.x + bars.at(-1)!.w) : width;
  return (
    <svg width={width} height={height + 2} viewBox={`0 0 ${used} ${height + 2}`} preserveAspectRatio="xMidYMax meet" role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true} style={{ display: "block", overflow: "visible" }}>
      {bars.map((b, i) => (
        <g key={i} transform={`translate(${b.x} ${height - b.h})`}>
          <rect width={b.w} height={b.h} fill="#0D1530" stroke="#22356F" strokeWidth="1" />
          {b.windows.map((win, k) => {
            const col = k % b.cols;
            const row = Math.floor(k / b.cols);
            const pad = (b.w - b.cols * 8) / 2;
            return win === "dark" ? null : <rect key={k} x={pad + col * 8 + 1.5} y={b.h - 8 - row * 8 + 1.5} width="4" height="4" fill={FILL[win]} />;
          })}
        </g>
      ))}
      <line x1="-6" x2={used + 6} y1={height + 1} y2={height + 1} stroke="#2B3866" strokeWidth="1.5" />
    </svg>
  );
}
