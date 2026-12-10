import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServerFactory } from "../server.js";
import { type Studio, createStudio } from "../studio.js";
import type { Dashboard } from "./http.js";
import { StudioHub } from "./hub.js";

/** A raw request, so tests can send headers fetch would not (Host, Origin). */
function raw(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string }
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method: options.method ?? "GET", path: options.path, headers: options.headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe("studio server", () => {
  let studio: Studio;
  let dashboard: Dashboard;
  let work: string;
  let cookie: string;
  let host: string;
  const media = path.resolve(import.meta.dirname, "../../../../fixtures/generated/talk.mp4");

  beforeAll(async () => {
    work = realpathSync(mkdtempSync(path.join(tmpdir(), "vs-dash-")));
    const ui = path.join(work, "ui");
    mkdirSync(path.join(ui, "assets"), { recursive: true });
    writeFileSync(path.join(ui, "index.html"), "<!doctype html><title>studio</title>");
    writeFileSync(path.join(ui, "assets", "app.js"), "console.log(1)");
    writeFileSync(path.join(work, "secret.txt"), "secret");
    writeFileSync(path.join(work, "video-studio.config.json"), JSON.stringify({ studio: { staticDir: "ui" } }));
    studio = await createStudio({
      cwd: work,
      env: { VIDEO_STUDIO_ROOTS: `${path.dirname(media)}${path.delimiter}${work}`, VIDEO_STUDIO_DATA_DIR: path.join(work, "data"), VIDEO_STUDIO_LOG_LEVEL: "error" }
    });
    createServerFactory(studio);
    dashboard = await studio.dashboard!.open();
    host = `127.0.0.1:${dashboard.port}`;
    const url = new URL(dashboard.url());
    const signIn = await raw(dashboard.port, { path: `/?token=${url.searchParams.get("token")}`, headers: { Host: host } });
    expect(signIn.status).toBe(303);
    const set = String(signIn.headers["set-cookie"]);
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/SameSite=Strict/);
    cookie = set.split(";")[0]!;
  });

  afterAll(async () => {
    await studio.dashboard?.close();
    await studio.jobs.flush();
  });

  const api = (method: string, p: string, body?: unknown, extra: Record<string, string> = {}) =>
    raw(dashboard.port, {
      method,
      path: p,
      headers: { Host: host, Cookie: cookie, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...extra },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });

  it("only answers on the loopback names it was started for", async () => {
    expect((await raw(dashboard.port, { path: "/api/session", headers: { Host: "evil.example:80", Cookie: cookie } })).status).toBe(421);
    expect((await raw(dashboard.port, { path: "/", headers: { Host: `evil.example:${dashboard.port}` } })).status).toBe(421);
  });

  it("refuses the API without the token, and a wrong token", async () => {
    expect((await raw(dashboard.port, { path: "/api/session", headers: { Host: host } })).status).toBe(401);
    expect((await raw(dashboard.port, { path: "/?token=nope", headers: { Host: host } })).status).toBe(401);
    expect((await api("GET", "/api/session")).status).toBe(200);
  });

  it("calls tools through their own schemas and logs them", async () => {
    const created = JSON.parse((await api("POST", "/api/tools/create_project", { name: "From the studio", width: 640, height: 360 })).body);
    expect(created.ok).toBe(true);
    expect(created.data.project_id).toMatch(/^proj_/);
    const bad = JSON.parse((await api("POST", "/api/tools/create_project", { name: "x", width: "wide" })).body);
    expect(bad.ok).toBe(false);
    expect(bad.error.code).toBe("invalid_input");
    const unknown = JSON.parse((await api("POST", "/api/tools/rm_rf", {})).body);
    expect(unknown.error.code).toBe("not_found");
    const log = JSON.parse((await api("GET", "/api/activity")).body).activity;
    expect(log.find((e: { tool: string; ok: boolean }) => e.tool === "create_project" && e.ok)?.source).toBe("studio");
  });

  it("refuses cross-site and non-JSON writes", async () => {
    expect((await api("POST", "/api/tools/list_projects", {}, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await api("POST", "/api/tools/list_projects", {}, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    const form = await raw(dashboard.port, { method: "POST", path: "/api/tools/list_projects", headers: { Host: host, Cookie: cookie, "Content-Type": "text/plain" }, body: "{}" });
    expect(form.status).toBe(415);
  });

  it("serves media through the path guard, with ranges, and nothing else", async () => {
    const part = await api("GET", `/api/file?path=${encodeURIComponent(media)}`, undefined, { Range: "bytes=0-99" });
    expect(part.status).toBe(206);
    expect(part.headers["content-range"]).toMatch(/^bytes 0-99\//);
    expect((await api("GET", `/api/file?path=${encodeURIComponent("/etc/hosts")}`)).status).toBe(403);
    expect((await api("GET", `/api/file?path=${encodeURIComponent(path.join(work, "secret.txt"))}`)).status).toBe(403);
    const projectFile = path.join(work, "data", "projects");
    expect((await api("GET", `/api/file?path=${encodeURIComponent(projectFile)}`)).status).toBeGreaterThanOrEqual(400);
  });

  it("serves the app with security headers and never outside its folder", async () => {
    const page = await raw(dashboard.port, { path: "/timeline", headers: { Host: host } });
    expect(page.status).toBe(200);
    expect(page.body).toContain("<title>studio</title>");
    expect(page.headers["content-security-policy"]).toMatch(/frame-ancestors 'none'/);
    expect(page.headers["x-frame-options"]).toBe("DENY");
    expect((await raw(dashboard.port, { path: "/assets/app.js", headers: { Host: host } })).status).toBe(200);
    expect((await raw(dashboard.port, { path: "/%2e%2e/secret.txt", headers: { Host: host } })).status).toBe(404);
    expect((await raw(dashboard.port, { path: "/..%2fsecret.txt", headers: { Host: host } })).status).toBe(404);
  });

  it("passes requests from the studio to the agent and replies back", async () => {
    const sent = JSON.parse((await api("POST", "/api/requests", { text: "Tighten the intro\u0007 please" })).body).request;
    expect(sent.text).toBe("Tighten the intro please");
    const registry = studio.dashboard!.tools();
    const read = await registry.call("get_studio_requests", {}, { source: "agent" });
    expect((read.data as { requests: Array<{ id: string; status: string }> }).requests[0]).toMatchObject({ id: sent.id, status: "seen" });
    await registry.call("respond_to_studio_request", { request_id: sent.id, message: "Done: cut 2 s." }, { source: "agent" });
    const list = JSON.parse((await api("GET", "/api/requests")).body).requests;
    expect(list[0]).toMatchObject({ id: sent.id, status: "done", reply: "Done: cut 2 s." });
  });

  it("streams project changes to open studios", async () => {
    const events: string[] = [];
    let trigger: Promise<unknown> = Promise.resolve();
    const done = new Promise<void>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: dashboard.port, path: "/api/events", headers: { Host: host, Cookie: cookie } }, (res) => {
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          events.push(chunk);
          if (events.join("").includes('"type":"project"')) {
            req.destroy();
            resolve();
          }
        });
      });
      req.on("error", (e) => (events.join("").includes('"type":"project"') ? resolve() : reject(e)));
      req.end();
      setTimeout(() => (trigger = api("POST", "/api/tools/create_project", { name: "Streamed" })), 100);
    });
    await done;
    await trigger;
    expect(events.join("")).toMatch(/event: hello/);
    expect(events.join("")).toMatch(/event: store/);
  });
});

describe("activity log", () => {
  it("keeps the agent's calls when the studio makes many", () => {
    const hub = new StudioHub(mkdtempSync(path.join(tmpdir(), "vs-hub-")));
    hub.record({ source: "agent", tool: "add_clip", ok: true, duration_ms: 1, args: {} });
    for (let i = 0; i < 400; i++) hub.record({ source: "studio", tool: "render_frame", ok: true, duration_ms: 1, args: { i } });
    hub.record({ source: "agent", tool: "trim_clip", ok: true, duration_ms: 1, args: {} });
    const all = hub.recentActivity(100);
    expect(all).toHaveLength(102);
    expect(all[0]?.tool).toBe("trim_clip");
    expect(all.filter((e) => e.source === "agent").map((e) => e.tool)).toEqual(["trim_clip", "add_clip"]);
    expect(hub.recentActivity(300, "studio")).toHaveLength(300);
    expect(hub.recentActivity(10, "agent")).toHaveLength(2);
  });
});
