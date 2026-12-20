// Nox, the bat who keeps watch over the city (approved watcher design, soft style).
// Each mood is a standalone SVG in public/nox with its own small animations that stop under
// prefers-reduced-motion. Loaded as <img> so the gradient ids of different moods never clash.
// Rules: keep Nox small, in corners and empty space, never on top of a number.

export type NoxMood = "watching" | "hunting" | "caught" | "realbug" | "unplugged" | "morning" | "needsyou" | "sleeping";

export const NOX_LABELS: Record<NoxMood, string> = {
  watching: "Nox the bat, keeping watch with a lantern",
  hunting: "Nox the bat, flying after a bug with a net",
  caught: "Nox the bat, proudly holding a caught bug in a jar",
  realbug: "Nox the bat, alarmed, looking at a real bug through a magnifying glass",
  unplugged: "Nox the bat, dizzy after the worker was unplugged",
  morning: "Nox the bat, yawning with a morning coffee",
  needsyou: "Nox the bat, holding a sign that says need you",
  sleeping: "Nox the bat, fast asleep until the next run",
};

interface Props {
  mood?: NoxMood;
  size?: number;
  /** Decorative by default (empty alt). Pass true to announce the mood. */
  labelled?: boolean;
  className?: string;
  style?: React.CSSProperties;
}

export function Nox({ mood = "watching", size = 160, labelled = false, className, style }: Props) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- an animated SVG; next/image would rasterise nothing but adds a wrapper
    <img
      src={`/nox/nox-${mood}.svg`}
      width={size}
      height={size}
      alt={labelled ? NOX_LABELS[mood] : ""}
      draggable={false}
      className={`nox ${className ?? ""}`}
      style={{ display: "block", ...style }}
    />
  );
}
