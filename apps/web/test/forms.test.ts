import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "@saboteur/shared";
import { parseCommand } from "../lib/commands.ts";
import { isAllowedLogin } from "../lib/env.ts";
import { age, clock, serviceName } from "../lib/format.ts";
import { nextShiftLabel } from "../lib/schedule.ts";
import { parseSettings, settingsToForm } from "../lib/settings-form.ts";

const ID = "00000000-0000-4000-8000-000000000001";

describe("settings form", () => {
  it("round-trips the defaults", () => {
    const result = parseSettings(settingsToForm(DEFAULT_SETTINGS));
    expect(result).toEqual({ ok: true, settings: DEFAULT_SETTINGS });
  });

  it("reads categories in order, blank fields as 'detect it', and loggers split by comma", () => {
    const form = { ...settingsToForm(DEFAULT_SETTINGS), categories: "helper: lib/**/*.ts\nservice: src/**/*.svc.ts", testCommand: "  ", noiseCallees: "logger, metrics" };
    const result = parseSettings(form);
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.settings.categories).toEqual([
      { category: "helper", pattern: "lib/**/*.ts" },
      { category: "service", pattern: "src/**/*.svc.ts" },
    ]);
    expect(result.settings.testCommand).toBeNull();
    expect(result.settings.noiseCallees).toEqual(["logger", "metrics"]);
  });

  it("names every bad field", () => {
    const result = parseSettings({ categories: "widgets: x", nightlyStart: "25:00", timezone: "Mars/Base", timeLimitHours: "0", wrapUpMinutes: "2", noisePatterns: "(" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(Object.keys(result.errors).sort()).toEqual(["categories", "nightlyStart", "noisePatterns", "timeLimitHours", "timezone", "wrapUpMinutes"]);
  });
});

describe("dashboard commands", () => {
  it("accepts known commands with the ids they need", () => {
    expect(parseCommand("run_now", { type: "run_now" })).toEqual({ ok: true, command: { type: "run_now", payload: {} } });
    expect(parseCommand("drop_test", { testId: ID, other: "x" })).toEqual({ ok: true, command: { type: "drop_test", payload: { testId: ID } } });
    expect(parseCommand("mark_bug_fine", { jobId: ID })).toEqual({ ok: true, command: { type: "mark_bug_fine", payload: { jobId: ID } } });
  });

  it("refuses unknown commands, missing ids and ids that are not ids", () => {
    expect(parseCommand("rm_rf", {}).ok).toBe(false);
    expect(parseCommand("retry_push", {}).ok).toBe(false);
    expect(parseCommand("drop_test", { testId: "1; drop table" }).ok).toBe(false);
  });
});

describe("small helpers", () => {
  it("lets only the listed GitHub logins in, or anyone when none are listed", () => {
    expect(isAllowedLogin("Sayyam2911", "sayyam2911, other")).toBe(true);
    expect(isAllowedLogin("stranger", "sayyam2911")).toBe(false);
    expect(isAllowedLogin("anyone", "")).toBe(true);
  });

  it("shows times in the repository's time zone", () => {
    expect(clock("2026-12-20T19:30:00Z", "Asia/Kolkata")).toBe("01:00");
    expect(clock(null, "UTC")).toBe("--:--");
    expect(age("2026-12-20T19:30:00Z", new Date("2026-12-20T19:30:12Z"))).toBe("12 s ago");
  });

  it("names services and the next shift the way people say them", () => {
    expect(serviceName("src/refunds/refunds.service.ts")).toBe("refunds");
    expect(serviceName("src/utils/money.ts")).toBe("money");
    expect(nextShiftLabel("01:00")).toBe("tonight, 1:00 AM.");
    expect(nextShiftLabel("13:30")).toBe("today, 1:30 PM.");
  });
});

describe("sign-in problems", async () => {
  const { signInProblem } = await import("../lib/sign-in.ts");
  it("explains a refused login and stays quiet without an error", () => {
    expect(signInProblem(undefined)).toBeNull();
    expect(signInProblem("AccessDenied")).toContain("only lets its owner in");
    expect(signInProblem(["Configuration"])).toContain("try again");
  });
});
