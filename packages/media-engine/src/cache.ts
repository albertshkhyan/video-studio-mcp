import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, utimes } from "node:fs/promises";
import path from "node:path";
import type { VideoProject } from "@video-studio/project-schema";

/**
 * A content-addressed store of rendered frames and preview chunks. The key is
 * a hash of everything that decides the pixels and samples: the compiled
 * FFmpeg graph and inputs, the content of burned-in caption files, the media
 * files' fingerprints, the encoder settings and the FFmpeg version. A hit is
 * therefore the same output the render would produce. Least recently used
 * entries are removed when the cache grows past its size limit.
 */
export class RenderCache {
  private pruning: Promise<unknown> | undefined;

  constructor(
    readonly dir: string,
    readonly maxBytes: number
  ) {}

  /** Path of a cached entry, or undefined. A hit counts as a use. */
  async get(key: string, ext: string): Promise<string | undefined> {
    const file = this.file(key, ext);
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size === 0) return undefined;
      const now = new Date();
      await utimes(file, now, now).catch(() => undefined);
      return file;
    } catch {
      return undefined;
    }
  }

  /** Move (or copy) a finished file into the cache; returns the cached path. */
  async put(key: string, ext: string, source: string, options: { move?: boolean } = {}): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const target = this.file(key, ext);
    const tmp = path.join(this.dir, `.${key}.${randomBytes(4).toString("hex")}.tmp`);
    if (options.move) await rename(source, tmp).catch(async () => copyFile(source, tmp));
    else await copyFile(source, tmp);
    await rename(tmp, target);
    this.pruning ??= this.prune().finally(() => (this.pruning = undefined));
    return target;
  }

  /** A path inside the cache folder for a file being made (moved in with put). */
  async scratch(ext: string): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    return path.join(this.dir, `.work-${randomBytes(6).toString("hex")}.${ext}`);
  }

  /** Remove least recently used entries until the cache fits. */
  async prune(): Promise<{ removed: number; bytes: number }> {
    let entries: Array<{ file: string; size: number; used: number }>;
    try {
      const names = (await readdir(this.dir)).filter((n) => !n.startsWith("."));
      entries = (
        await Promise.all(
          names.map(async (n) => {
            const file = path.join(this.dir, n);
            const info = await stat(file).catch(() => undefined);
            return info?.isFile() ? { file, size: info.size, used: info.mtimeMs } : undefined;
          })
        )
      ).filter((e): e is { file: string; size: number; used: number } => Boolean(e));
    } catch {
      return { removed: 0, bytes: 0 };
    }
    let total = entries.reduce((n, e) => n + e.size, 0);
    let removed = 0;
    let bytes = 0;
    for (const e of entries.sort((a, b) => a.used - b.used)) {
      if (total <= this.maxBytes) break;
      await rm(e.file, { force: true });
      total -= e.size;
      bytes += e.size;
      removed++;
    }
    return { removed, bytes };
  }

  /** Total size and number of entries. */
  async usage(): Promise<{ entries: number; bytes: number }> {
    try {
      const names = (await readdir(this.dir)).filter((n) => !n.startsWith("."));
      let bytes = 0;
      for (const n of names) bytes += (await stat(path.join(this.dir, n)).catch(() => ({ size: 0 }))).size;
      return { entries: names.length, bytes };
    } catch {
      return { entries: 0, bytes: 0 };
    }
  }

  private file(key: string, ext: string): string {
    if (!/^[a-f0-9]{64}$/.test(key) || !/^[a-z0-9]{1,8}$/.test(ext)) throw new Error("invalid cache key");
    return path.join(this.dir, `${key}.${ext}`);
  }
}

/**
 * Cache key for a compiled render. Caption files are temporary with random
 * names, so their content stands in for their path; media files are
 * identified by fingerprint and modification time.
 */
export async function renderKey(parts: {
  kind: string;
  project: VideoProject;
  inputArgs: readonly string[];
  filterComplex: string;
  burnIn: readonly string[];
  outputArgs: unknown;
  ffmpegVersion: string;
}): Promise<string> {
  let graph = parts.filterComplex;
  const inputs = [...parts.inputArgs];
  for (const file of parts.burnIn) {
    const digest = createHash("sha256").update(await readFile(file)).digest("hex");
    graph = graph.split(file).join(`ass:${digest}`);
    for (let i = 0; i < inputs.length; i++) inputs[i] = inputs[i]!.split(file).join(`ass:${digest}`);
  }
  const used = parts.project.assets
    .filter((a) => inputs.some((arg) => arg.includes(a.path) || (a.proxy && arg.includes(a.proxy.path))))
    .map((a) => [a.path, a.fingerprint.value, a.sizeBytes, a.mtimeMs, a.proxy?.path ?? null]);
  const text = JSON.stringify({ v: 1, kind: parts.kind, inputs, graph, used, out: parts.outputArgs, ffmpeg: parts.ffmpegVersion });
  return createHash("sha256").update(text).digest("hex");
}
