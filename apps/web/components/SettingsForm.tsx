"use client";

import { useActionState, useState } from "react";
import { saveSettingsAction, type SettingsState } from "@/app/actions.ts";
import { nightWindow } from "@/lib/night-window.ts";

const initial: SettingsState = { saved: false, errors: {} };

interface FieldProps {
  name: string;
  label: string;
  hint?: string;
  value: string;
  error?: string;
  multiline?: boolean;
  placeholder?: string;
  onChange?: (v: string) => void;
}

function Field({ name, label, hint, value, error, multiline, placeholder, onChange }: FieldProps) {
  const id = `f-${name}`;
  const common = {
    id,
    name,
    defaultValue: value,
    placeholder,
    // The hint and, when there is one, the error are read out with the field.
    "aria-describedby": [hint ? `${id}-hint` : "", error ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined,
    "aria-invalid": Boolean(error),
    onChange: onChange ? (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChange(e.target.value) : undefined,
  };
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {hint ? (
        <span className="hint" id={`${id}-hint`}>
          {hint}
        </span>
      ) : null}
      {multiline ? <textarea {...common} /> : <input {...common} />}
      {error ? (
        <span className="note-err" role="alert" id={`${id}-error`}>
          {error}
        </span>
      ) : null}
    </div>
  );
}

/** The night as a bar: the moon at the start, the sun at the stop, wrap-up shaded near the end. */
function NightPreview({ start, hours, wrap, tz }: { start: string; hours: string; wrap: string; tz: string }) {
  const n = nightWindow(start, hours, wrap);
  return (
    <aside className="aside-card" aria-label="Preview of one night">
      <div className="mono" style={{ fontSize: 13, color: "#8D97B8", letterSpacing: "0.04em" }}>
        ONE NIGHT, WITH THESE SETTINGS
      </div>
      <div style={{ marginTop: 26, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <svg width="34" height="34" viewBox="0 0 40 40" aria-hidden="true">
          <path d="M26 6 A 15 15 0 1 0 34 30 A 12 12 0 1 1 26 6 Z" fill="#7FA0FF" />
        </svg>
        <svg width="40" height="40" viewBox="0 0 48 48" aria-hidden="true">
          <circle cx="24" cy="24" r="10" fill="#FF8A3D" />
          <g stroke="#FF8A3D" strokeWidth="3" strokeLinecap="round">
            <path d="M24 4v6M24 38v6M4 24h6M38 24h6M10 10l4 4M34 34l4 4M10 38l4-4M34 14l4-4" />
          </g>
        </svg>
      </div>
      <div style={{ position: "relative", marginTop: 12, height: 14, borderRadius: 7, background: "linear-gradient(90deg, #22356F, #3A2248 55%, #B5532A 85%, #F2A66A)" }}>
        <div style={{ position: "absolute", left: `${n.wrapAt}%`, right: 0, top: 0, bottom: 0, borderRadius: "0 7px 7px 0", background: "repeating-linear-gradient(135deg, rgba(255,255,255,.35) 0 4px, transparent 4px 8px)" }} />
      </div>
      <div className="mono" style={{ marginTop: 12, display: "flex", justifyContent: "space-between", fontSize: 14 }}>
        <span>{n.start}</span>
        <span style={{ color: "#FF9A55" }}>{n.stop}</span>
      </div>
      <p style={{ margin: "26px 0 0", fontSize: 16, lineHeight: 1.6, color: "#C3CADF" }}>
        {n.valid ? (
          <>
            Starts at <b style={{ color: "#E9ECF6" }}>{n.start}</b>, stops taking new jobs at <b style={{ color: "#E9ECF6" }}>{n.wrapUp}</b> and is done by <b style={{ color: "#FF9A55" }}>{n.stop}</b>, {tz} time. Anything left over waits for the next night.
          </>
        ) : (
          "Fix the times on the left to see the night."
        )}
      </p>
      <div className="hand" aria-hidden="true" style={{ marginTop: 22, fontSize: 30, color: "#FF9A55", transform: "rotate(-3deg)" }}>
        then you wake up to a PR
      </div>
    </aside>
  );
}

export function SettingsForm({ values }: { values: Record<string, string> }) {
  const [state, action, pending] = useActionState(saveSettingsAction, initial);
  const [start, setStart] = useState(values.nightlyStart ?? "01:00");
  const [hours, setHours] = useState(values.timeLimitHours ?? "10");
  const [wrap, setWrap] = useState(values.wrapUpMinutes ?? "30");
  const [tz, setTz] = useState(values.timezone ?? "");
  const e = state.errors;
  return (
    <div className="settings-grid">
      <form action={action} style={{ display: "grid", gap: 26 }}>
        <fieldset className="fieldset">
          <legend>WHAT TO SABOTAGE</legend>
          <Field name="categories" label="What to scan, in order" hint="One per line: category (service, controller or helper), a colon, then a file pattern." value={values.categories ?? ""} error={e.categories} multiline />
          <Field name="testCommand" label="Test command" hint="Leave empty to use scripts.test from package.json." value={values.testCommand ?? ""} error={e.testCommand} placeholder="npm test" />
        </fieldset>
        <fieldset className="fieldset">
          <legend>WHEN</legend>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 24 }}>
            <Field name="nightlyStart" label="Nightly start" hint="24-hour time" value={values.nightlyStart ?? ""} error={e.nightlyStart} onChange={setStart} />
            <Field name="timezone" label="Time zone" hint="Like Asia/Kolkata" value={values.timezone ?? ""} error={e.timezone} onChange={setTz} />
            <Field name="timeLimitHours" label="Time limit" hint="Hours" value={values.timeLimitHours ?? ""} error={e.timeLimitHours} onChange={setHours} />
            <Field name="wrapUpMinutes" label="Wrap-up time" hint="Minutes before the limit" value={values.wrapUpMinutes ?? ""} error={e.wrapUpMinutes} onChange={setWrap} />
          </div>
        </fieldset>
        <fieldset className="fieldset">
          <legend>QUALITY GATE</legend>
          <Field name="sonarProjectKey" label="SonarQube Cloud project key" hint="New tests must pass this project's quality gate." value={values.sonarProjectKey ?? ""} error={e.sonarProjectKey} />
        </fieldset>
        <fieldset className="fieldset">
          <legend>NOT WORTH A TEST</legend>
          <Field name="noiseCallees" label="Logger names" hint="Comma separated, for example logger, metrics. Bugs planted in these calls are skipped." value={values.noiseCallees ?? ""} error={e.noiseCallees} />
          <Field name="noisePatterns" label="Lines to skip" hint="One regular expression per line." value={values.noisePatterns ?? ""} error={e.noisePatterns} multiline />
        </fieldset>
        <div className="row">
          <button type="submit" className="btn btn-orange" disabled={pending}>
            {pending ? "Saving..." : "Save settings"}
          </button>
          {state.saved ? (
            <span className="hand" role="status" style={{ fontSize: 26, color: "var(--blue-deep)" }}>
              saved! the next night uses these.
            </span>
          ) : null}
          {Object.keys(e).length ? (
            <span className="note-err" role="alert" id={`${id}-error`}>
              Some fields need a fix.
            </span>
          ) : null}
        </div>
      </form>
      <NightPreview start={start} hours={hours} wrap={wrap} tz={tz || "local"} />
    </div>
  );
}
