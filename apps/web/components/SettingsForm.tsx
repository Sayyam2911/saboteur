"use client";

import { useActionState } from "react";
import { saveSettingsAction, type SettingsState } from "@/app/actions.ts";

const initial: SettingsState = { saved: false, errors: {} };

interface FieldProps {
  name: string;
  label: string;
  hint?: string;
  value: string;
  error?: string;
  multiline?: boolean;
  placeholder?: string;
}

function Field({ name, label, hint, value, error, multiline, placeholder }: FieldProps) {
  const id = `f-${name}`;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {hint ? <span className="hint" id={`${id}-hint`}>{hint}</span> : null}
      {multiline ? (
        <textarea id={id} name={name} defaultValue={value} placeholder={placeholder} aria-describedby={hint ? `${id}-hint` : undefined} aria-invalid={Boolean(error)} />
      ) : (
        <input id={id} name={name} defaultValue={value} placeholder={placeholder} aria-describedby={hint ? `${id}-hint` : undefined} aria-invalid={Boolean(error)} />
      )}
      {error ? <span className="note-err" role="alert">{error}</span> : null}
    </div>
  );
}

export function SettingsForm({ values }: { values: Record<string, string> }) {
  const [state, action, pending] = useActionState(saveSettingsAction, initial);
  const e = state.errors;
  return (
    <form action={action} style={{ marginTop: 60, display: "grid", gap: 28, maxWidth: 760 }}>
      <Field name="categories" label="What to scan, in order" hint="One per line: category (service, controller or helper), a colon, then a file pattern." value={values.categories ?? ""} error={e.categories} multiline />
      <Field name="testCommand" label="Test command" hint="Leave empty to use scripts.test from package.json." value={values.testCommand ?? ""} error={e.testCommand} placeholder="npm test" />
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 28 }}>
        <Field name="nightlyStart" label="Nightly start" hint="24-hour time" value={values.nightlyStart ?? ""} error={e.nightlyStart} />
        <Field name="timezone" label="Time zone" value={values.timezone ?? ""} error={e.timezone} />
        <Field name="timeLimitHours" label="Time limit (hours)" value={values.timeLimitHours ?? ""} error={e.timeLimitHours} />
        <Field name="wrapUpMinutes" label="Wrap-up time (minutes)" hint="No new jobs start this close to the limit." value={values.wrapUpMinutes ?? ""} error={e.wrapUpMinutes} />
      </div>
      <Field name="sonarProjectKey" label="SonarQube Cloud project key" value={values.sonarProjectKey ?? ""} error={e.sonarProjectKey} />
      <Field name="noiseCallees" label="Logger names that count as noise" hint="Comma separated, for example logger, metrics." value={values.noiseCallees ?? ""} error={e.noiseCallees} />
      <Field name="noisePatterns" label="Lines that count as noise" hint="One regular expression per line." value={values.noisePatterns ?? ""} error={e.noisePatterns} multiline />
      <div className="row">
        <button type="submit" className="btn btn-ink" disabled={pending}>
          {pending ? "Saving..." : "Save settings"}
        </button>
        {state.saved ? <span className="note-ok" role="status">Saved. The next run uses these.</span> : null}
      </div>
    </form>
  );
}
