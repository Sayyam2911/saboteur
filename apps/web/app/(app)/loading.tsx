// While a dashboard page loads: the night band with a blinking cursor, no layout jump.

export default function Loading() {
  return (
    <div className="night night-band" style={{ minHeight: 420 }} role="status" aria-live="polite">
      <div className="wrap" style={{ position: "relative", zIndex: 1, paddingTop: 140, paddingBottom: 140 }}>
        <div className="mono" style={{ fontSize: 14, color: "#8D97B8", letterSpacing: "0.04em" }}>
          loading<span className="blink" aria-hidden="true">_</span>
          <span className="sr-only">Loading the page</span>
        </div>
      </div>
    </div>
  );
}
