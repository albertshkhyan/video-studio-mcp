import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isInside, toStudioError } from "@video-studio/core";
import { SERVER_VERSION, type Studio } from "../studio.js";
import type { StudioHub } from "./hub.js";
import type { ToolRegistry } from "./registry.js";

const COOKIE = "vs_studio";
const MAX_BODY = 1024 * 1024;
const MAX_EVENT_STREAMS = 8;

/** Files the studio may show: pictures, sound, video and subtitles. Never project data or anything else. */
const MEDIA_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".vtt": "text/vtt; charset=utf-8",
  ".srt": "text/plain; charset=utf-8"
};

const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8"
};

const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin"
};

export interface DashboardOptions {
  port: number;
  staticDir?: string;
}

export interface Dashboard {
  port: number;
  /** Address to open, including the access token. Treat it as a secret. */
  url(projectId?: string): string;
  close(): Promise<void>;
}

/** Where the built studio lives: the configured folder, else apps/studio/dist next to this server. */
export function findStaticDir(configured?: string): string | undefined {
  const candidates = [configured, path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../studio/dist")].filter((c): c is string => !!c);
  return candidates.find((c) => existsSync(path.join(c, "index.html")));
}

function sameToken(given: string | undefined, token: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookieValue(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers
  });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw Object.assign(new Error("Request body too large."), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("The body is not valid JSON."), { status: 400 });
  }
}

const NOT_BUILT = `<!doctype html><meta charset="utf-8"><title>Video Studio</title>
<body style="font:15px system-ui;background:#16181d;color:#e6e6e6;padding:40px">
<h1>Video Studio</h1><p>The studio has not been built. Run <code>npm run build</code> in the repository, then open the link again.</p></body>`;

/**
 * The local studio's HTTP server: loopback only, one random token per start.
 * The token from the URL is exchanged for an HttpOnly, SameSite=Strict cookie.
 */
export async function startDashboard(studio: Studio, hub: StudioHub, registry: ToolRegistry, options: DashboardOptions): Promise<Dashboard> {
  const token = randomBytes(32).toString("base64url");
  const staticDir = findStaticDir(options.staticDir);
  let port = 0;
  let streams = 0;

  const allowedHost = (host: string | undefined) => host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  const ownOrigin = (origin: string) => origin === `http://127.0.0.1:${port}` || origin === `http://localhost:${port}`;

  const authorized = (req: IncomingMessage) => {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    return sameToken(bearer, token) || sameToken(cookieValue(req, COOKIE), token);
  };

  const serveStatic = async (res: ServerResponse, pathname: string) => {
    if (!staticDir) return send(res, 200, NOT_BUILT, { "Content-Type": "text/html; charset=utf-8" });
    let rel: string;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      return send(res, 400, "Bad path.");
    }
    let file = path.join(staticDir, rel);
    if (!isInside(file, staticDir)) return send(res, 404, "Not found.");
    const ext = path.extname(file);
    if (!ext || !(await stat(file).then((s) => s.isFile()).catch(() => false))) {
      if (ext && ext !== ".html") return send(res, 404, "Not found.");
      file = path.join(staticDir, "index.html");
    }
    const type = STATIC_TYPES[path.extname(file)];
    if (!type) return send(res, 404, "Not found.");
    res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": type, "Cache-Control": file.endsWith("index.html") ? "no-store" : "public, max-age=3600" });
    createReadStream(file).pipe(res);
  };

  const serveFile = async (req: IncomingMessage, res: ServerResponse, requested: string | null) => {
    let real: string;
    try {
      real = await studio.guard.readableFile(requested ?? "", "File");
    } catch (error) {
      const e = toStudioError(error);
      return send(res, e.code === "not_found" ? 404 : 403, { error: { code: e.code, message: e.message } });
    }
    const type = MEDIA_TYPES[path.extname(real).toLowerCase()];
    if (!type) return send(res, 403, { error: { code: "forbidden_path", message: "Only media and subtitle files are served." } });
    const size = (await stat(real)).size;
    const base = { ...SECURITY_HEADERS, "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=60", "Content-Disposition": "inline" };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      let end = range[1] && range[2] ? Number(range[2]) : size - 1;
      end = Math.min(end, size - 1);
      if (start > end || start >= size) {
        res.writeHead(416, { ...SECURITY_HEADERS, "Content-Range": `bytes */${size}` });
        return res.end();
      }
      start = Math.max(0, start);
      res.writeHead(206, { ...base, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) });
      return createReadStream(real, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...base, "Content-Length": String(size) });
    createReadStream(real).pipe(res);
  };

  const serveEvents = (req: IncomingMessage, res: ServerResponse) => {
    if (streams >= MAX_EVENT_STREAMS) return send(res, 429, { error: { code: "conflict", message: "Too many open studio windows." } });
    streams++;
    res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", Connection: "keep-alive" });
    const write = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    write("hello", { version: SERVER_VERSION });
    const stops = [
      studio.store.onChange((e) => write("store", e)),
      studio.jobs.onChange((j) => write("job", { job_id: j.id, kind: j.kind, label: j.label, status: j.status, progress: j.progress === null ? null : Math.round(j.progress * 1000) / 10, message: j.message, project_id: j.projectId })),
      hub.on((e) => write(e.type, e.type === "activity" ? e.entry : e.request))
    ];
    const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
    ping.unref();
    req.on("close", () => {
      streams--;
      clearInterval(ping);
      for (const stop of stops) stop();
    });
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    // DNS rebinding: a page from another site that resolves its name to 127.0.0.1 still sends its own Host.
    if (!allowedHost(req.headers.host)) return send(res, 421, "Unknown host.");
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    const method = req.method ?? "GET";

    if (!url.pathname.startsWith("/api/")) {
      if (method !== "GET" && method !== "HEAD") return send(res, 405, "Method not allowed.");
      const given = url.searchParams.get("token");
      if (given !== null) {
        if (!sameToken(given, token)) return send(res, 401, "This studio link is not valid. Ask the agent for a new one (open_studio).");
        return send(res, 303, "", { Location: "/", "Set-Cookie": `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/` });
      }
      return serveStatic(res, url.pathname);
    }

    if (!authorized(req)) return send(res, 401, { error: { code: "forbidden_path", message: "Not signed in. Open the studio link the agent gave you (open_studio)." } });
    const fetchSite = req.headers["sec-fetch-site"];
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return send(res, 403, { error: { code: "forbidden_path", message: "Cross-site requests are refused." } });
    if (method !== "GET" && method !== "HEAD") {
      const origin = req.headers.origin;
      if (origin && !ownOrigin(origin)) return send(res, 403, { error: { code: "forbidden_path", message: "Cross-origin requests are refused." } });
      if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return send(res, 415, { error: { code: "invalid_input", message: "Send JSON." } });
    }

    const route = `${method} ${url.pathname}`;
    if (route === "GET /api/session") {
      return send(res, 200, { version: SERVER_VERSION, allowed_roots: studio.config.allowedRoots, tools: registry.list().length, started_at: studio.startedAt });
    }
    if (route === "GET /api/tools") return send(res, 200, { tools: registry.list() });
    if (route === "GET /api/activity") {
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 100) || 100, 1), 300);
      const source = url.searchParams.get("source");
      return send(res, 200, { activity: hub.recentActivity(limit, source === "agent" || source === "studio" ? source : undefined) });
    }
    if (route === "GET /api/events") return serveEvents(req, res);
    if (route === "GET /api/file" || route === "HEAD /api/file") return serveFile(req, res, url.searchParams.get("path"));
    if (route === "GET /api/requests") {
      return send(res, 200, { requests: await hub.listRequests({ ...(url.searchParams.get("project_id") ? { projectId: url.searchParams.get("project_id")! } : {}) }) });
    }
    if (route === "POST /api/requests") {
      const body = (await readBody(req)) as { text?: unknown; project_id?: unknown };
      if (typeof body.text !== "string") return send(res, 400, { error: { code: "invalid_input", message: "text is required." } });
      const request = await hub.addRequest(body.text, typeof body.project_id === "string" ? body.project_id : undefined);
      return send(res, 200, { request });
    }
    const toolMatch = /^POST \/api\/tools\/([a-z_]{1,64})$/.exec(route);
    if (toolMatch) {
      const args = await readBody(req);
      const controller = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) controller.abort();
      });
      const outcome = await registry.call(toolMatch[1]!, args, { signal: controller.signal, source: "studio" });
      return send(res, 200, outcome);
    }
    return send(res, 404, { error: { code: "not_found", message: "Unknown endpoint." } });
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const status = (error as { status?: number }).status ?? 500;
      if (!res.headersSent) send(res, status, { error: { code: status === 500 ? "process_failed" : "invalid_input", message: status === 500 ? "The studio server failed." : (error as Error).message } });
      else res.end();
      if (status === 500) studio.logger.warn("Studio request failed", { error: (error as Error).message });
    });
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 0; // tool calls may wait for jobs; each has its own limit

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  port = typeof address === "object" && address ? address.port : options.port;
  studio.logger.info("Studio started", { port, built: Boolean(staticDir) });

  return {
    port,
    url: (projectId) => `http://127.0.0.1:${port}/?token=${token}${projectId ? `#project=${encodeURIComponent(projectId)}` : ""}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}
