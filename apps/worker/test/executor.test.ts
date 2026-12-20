import { describe, expect, it } from "vitest";
import { LocalExecutor, mapToContainer, runProcess } from "../src/exec/executor.ts";

const posix = process.platform !== "win32";

describe("runProcess", () => {
  it("collects output and the exit code", async () => {
    const res = await new LocalExecutor().exec("echo hi && echo oops 1>&2 && exit 3");
    expect(res).toMatchObject({ code: 3, timedOut: false });
    expect(res.stdout.trim()).toBe("hi");
    expect(res.stderr.trim()).toBe("oops");
  });

  it.runIf(posix)("on a timeout kills the whole process tree, not just the shell", async () => {
    // The background sleep keeps stdout open; killing only `sh` would wait the full 20 s for it.
    const started = Date.now();
    const res = await new LocalExecutor().exec("sleep 20 & sleep 20; wait", { timeoutMs: 300 });
    expect(res.timedOut).toBe(true);
    expect(res.code).toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("feeds input on stdin", async () => {
    const res = await runProcess(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], { input: "night" });
    expect(res.stdout).toBe("night");
  });
});

describe("mapToContainer", () => {
  it("maps paths under the host root, ignoring trailing slashes", () => {
    expect(mapToContainer("/var/work/", "/work", "/var/work/a/b.ts")).toBe("/work/a/b.ts");
    expect(mapToContainer("/var/work", "/work", "/var/work//")).toBe("/work");
  });
});
