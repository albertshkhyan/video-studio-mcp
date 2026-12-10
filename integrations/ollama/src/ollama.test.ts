import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isLoopbackUrl, loadConfig } from "@video-studio/core";
import { extractJson, ollamaStatus, requireOllama } from "./index.js";

describe("ollama adapter", () => {
  it("only accepts loopback servers", () => {
    for (const ok of ["http://127.0.0.1:11434", "http://localhost:11434/", "http://[::1]:11434", "https://127.0.0.2"]) expect(isLoopbackUrl(ok)).toBe(true);
    for (const bad of ["http://192.168.1.5:11434", "http://example.com", "http://user:pw@127.0.0.1:11434", "file:///etc/passwd", "ftp://127.0.0.1", "nonsense"]) expect(isLoopbackUrl(bad)).toBe(false);
  });
  it("is off by default and disabled with a warning for remote urls", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vs-cfg-"));
    const file = path.join(dir, "c.json");
    writeFileSync(file, JSON.stringify({ allowedRoots: [dir] }));
    const defaults = loadConfig({ env: { VIDEO_STUDIO_CONFIG: file }, cwd: dir });
    expect(defaults.engines.ollama.enabled).toBe(false);
    expect(() => requireOllama(defaults.engines.ollama, "vision")).toThrow(/adapter is off/);
    expect(await ollamaStatus(defaults.engines.ollama)).toMatchObject({ enabled: false, reachable: false });
    writeFileSync(file, JSON.stringify({ allowedRoots: [dir], engines: { ollama: { enabled: true, url: "http://10.0.0.2:11434", visionModel: { name: "m", license: "Apache-2.0" } } } }));
    const remote = loadConfig({ env: { VIDEO_STUDIO_CONFIG: file }, cwd: dir });
    expect(remote.engines.ollama.enabled).toBe(false);
    expect(remote.warnings.join(" ")).toMatch(/loopback/);
  });
  it("extracts JSON from fenced or chatty answers", () => {
    expect(extractJson('Sure! ```json\n{"a": 1}\n```')).toEqual({ a: 1 });
    expect(extractJson('Here: {"a": {"b": 2}} done')).toEqual({ a: { b: 2 } });
    expect(() => extractJson("no json")).toThrow();
  });
});
