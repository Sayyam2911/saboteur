"use client";

import { useActionState } from "react";
import { sendCommandAction, type CommandState } from "@/app/actions.ts";

// A dashboard button: writes one `commands` row for the worker (docs/07 7.4). It stays disabled
// while its own request runs, then says it was sent.

interface Props {
  type: string;
  payload?: Record<string, string>;
  label: string;
  className?: string;
  /** Sample report: show the button, send nothing. */
  demo?: boolean;
}

const initial: CommandState = { sent: false, error: null };

export function CommandButton({ type, payload = {}, label, className = "btn btn-sm btn-outline-day", demo = false }: Props) {
  const [state, action, pending] = useActionState(sendCommandAction, initial);
  if (demo)
    return (
      <button type="button" className={className} disabled title="This is a sample report">
        {label}
      </button>
    );
  return (
    <form action={action} style={{ display: "inline-flex", flexDirection: "column", gap: 6, alignItems: "flex-start", margin: 0 }}>
      <input type="hidden" name="type" value={type} />
      {Object.entries(payload).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      <button type="submit" className={className} disabled={pending || state.sent}>
        {pending ? "Sending..." : state.sent ? "Sent to the worker" : label}
      </button>
      {state.error ? (
        <span className="note-err" role="alert">
          {state.error}
        </span>
      ) : null}
    </form>
  );
}
