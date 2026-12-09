import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export async function ensureDir(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  return dir;
}

/** Write via a temp file + rename so a crash never leaves a half-written file. */
export async function writeFileAtomic(target: string, data: string | Uint8Array): Promise<void> {
  await ensureDir(path.dirname(target));
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(tmp, data);
    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export async function writeJsonAtomic(target: string, value: unknown): Promise<void> {
  await writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`);
}

export async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, "utf8"));
}

const SAMPLE = 4 * 1024 * 1024;

/**
 * Content fingerprint that reads at most 12 MiB regardless of file size:
 * the size plus the first, middle and last 4 MiB. Stable for unchanged files
 * and practically unique for distinct media; never loads a whole video.
 */
export async function sampledFingerprint(file: string, size: number): Promise<string> {
  const hash = createHash("sha256");
  hash.update(`sha256-sampled-v1:${size}:`);
  const handle = await open(file, "r");
  try {
    const offsets = size <= SAMPLE * 3 ? [0] : [0, Math.floor(size / 2 - SAMPLE / 2), size - SAMPLE];
    const length = size <= SAMPLE * 3 ? size : SAMPLE;
    const buffer = Buffer.alloc(Math.max(1, length));
    for (const offset of offsets) {
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}
