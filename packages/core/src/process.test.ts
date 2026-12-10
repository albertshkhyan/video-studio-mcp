import { describe, expect, it } from "vitest";
import { killRunningProcesses, runProcess, runningProcessCount } from "./process.js";

const posix = process.platform !== "win32";

describe.skipIf(!posix)("runProcess", () => {
  it("never uses a shell: metacharacters stay literal arguments", async () => {
    const out = await runProcess("/bin/echo", ["a; touch /nonexistent/x", "$(id)"], { timeoutMs: 5000 });
    expect(out.stdout.trim()).toBe("a; touch /nonexistent/x $(id)");
  });

  it("kills a child that ignores SIGTERM once the timeout's grace period ends", async () => {
    const started = Date.now();
    await expect(runProcess("/bin/sh", ["-c", 'trap "" TERM; exec sleep 30'], { timeoutMs: 300 })).rejects.toMatchObject({ code: "timeout" });
    expect(Date.now() - started).toBeLessThan(6000);
    expect(runningProcessCount()).toBe(0);
  });

  it("kills every running child on demand (used at process exit)", async () => {
    const run = runProcess("/bin/sh", ["-c", 'trap "" TERM; exec sleep 30'], { timeoutMs: 60_000 });
    await new Promise((r) => setTimeout(r, 100));
    expect(runningProcessCount()).toBe(1);
    expect(killRunningProcesses()).toBe(1);
    await expect(run).rejects.toMatchObject({ code: "process_failed" });
    expect(runningProcessCount()).toBe(0);
  });
});
