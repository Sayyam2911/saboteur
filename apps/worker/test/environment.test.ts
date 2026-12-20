import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decryptToken, encryptToken } from "@saboteur/shared/crypto";
import { LocalEnvironment, containerName, dockerRunArgs } from "../src/env/environment.ts";
import { LocalExecutor, mapToContainer } from "../src/exec/executor.ts";

describe("docker helpers", () => {
  it("builds a sealed container: limits, no capabilities, only the checkout mounted", () => {
    const args = dockerRunArgs("saboteur-x", "/data/work/x", { image: "saboteur-runner", memory: "4g", cpus: "2", network: "saboteur-egress" });
    expect(args).toEqual(expect.arrayContaining(["--memory", "4g", "--cpus", "2", "--cap-drop", "ALL", "--network", "saboteur-egress"]));
    expect(args.filter((a) => a === "-v")).toHaveLength(1);
    expect(args).toContain("/data/work/x:/work");
    expect(args.join(" ")).not.toMatch(/\s-e\s|--env|docker\.sock/);
    expect(args.slice(-3)).toEqual(["saboteur-runner", "sleep", "infinity"]);
  });

  it("maps host paths into the container and makes safe container names", () => {
    expect(mapToContainer("C:\\work\\a", "/work", "C:\\work\\a\\src")).toBe("/work/src");
    expect(mapToContainer("/w/a", "/work", "/w/a")).toBe("/work");
    expect(containerName("run 1/main")).toBe("saboteur-run-1-main");
  });
});

describe("token encryption", () => {
  it("round-trips, uses a fresh IV, and refuses the wrong key or tampering", () => {
    const a = encryptToken("gho_secret", "app-key");
    expect(encryptToken("gho_secret", "app-key")).not.toBe(a);
    expect(a).not.toContain("gho_secret");
    expect(decryptToken(a, "app-key")).toBe("gho_secret");
    expect(() => decryptToken(a, "other-key")).toThrow("could not decrypt");
    expect(() => decryptToken(`${a.slice(0, -4)}AAAA`, "app-key")).toThrow("could not decrypt");
    expect(() => decryptToken("plain", "app-key")).toThrow("known format");
  });
});

describe("LocalEnvironment", () => {
  it("clones at the given commit, and finds the checkout again on resume", async () => {
    const sh = new LocalExecutor();
    const origin = await mkdtemp(join(tmpdir(), "sab-origin-"));
    await writeFile(join(origin, "a.txt"), "one\n");
    await sh.exec("git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -q -m one", { cwd: origin });
    const first = (await sh.exec("git rev-parse HEAD", { cwd: origin })).stdout.trim();
    await writeFile(join(origin, "a.txt"), "two\n");
    await sh.exec("git -c user.name=t -c user.email=t@t commit -q -am two", { cwd: origin });

    const work = await mkdtemp(join(tmpdir(), "sab-work-"));
    const env = new LocalEnvironment(work);
    const spec = { key: "run1-main", repoUrl: origin, sha: first };
    const a = await env.open(spec);
    expect(a.fresh).toBe(true);
    expect((await a.hostGit.head())).toBe(first);
    const b = await env.open(spec);
    expect(b.fresh).toBe(false);
    await a.close();
    expect((await env.open(spec)).fresh).toBe(true);
  });
});
