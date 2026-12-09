import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { StudioError } from "./errors.js";

export function isInside(child: string, root: string): boolean {
  const rel = path.relative(root, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Every file path an agent supplies goes through PathGuard. Paths must be
 * absolute, are resolved through symlinks, and must land inside an allowed
 * root (user media) or the studio's own data directory.
 */
export class PathGuard {
  constructor(
    private readonly roots: readonly string[],
    private readonly internalRoots: readonly string[]
  ) {}

  get allowedRoots(): readonly string[] {
    return this.roots;
  }

  private checkSyntax(p: unknown, label: string): string {
    if (typeof p !== "string" || p.length === 0) throw new StudioError("invalid_input", `${label} must be a non-empty string.`);
    if (p.includes("\0")) throw new StudioError("forbidden_path", `${label} contains a null byte.`);
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) {
      throw new StudioError("forbidden_path", `${label} looks like a URL. Only local files are supported.`, "Download the file first and pass its absolute path.");
    }
    if (!path.isAbsolute(p)) throw new StudioError("invalid_input", `${label} must be an absolute path, got "${p}".`);
    return path.normalize(p);
  }

  private assertAllowed(real: string, label: string, allowInternal: boolean): void {
    const ok = this.roots.some((r) => isInside(real, r)) || (allowInternal && this.internalRoots.some((r) => isInside(real, r)));
    if (!ok) {
      throw new StudioError(
        "forbidden_path",
        `${label} is outside the allowed folders.`,
        `Allowed roots: ${this.roots.join(", ") || "(none)"}. Add the folder to allowedRoots in video-studio.config.json or VIDEO_STUDIO_ROOTS, then restart the server.`,
        { path: real }
      );
    }
  }

  /** Resolve an existing file the agent wants to read. */
  async readableFile(p: unknown, label = "Path", allowInternal = true): Promise<string> {
    const normalized = this.checkSyntax(p, label);
    let real: string;
    try {
      real = await realpath(normalized);
    } catch {
      throw new StudioError("not_found", `${label} does not exist: ${normalized}`, "Check the path. It must be absolute.");
    }
    this.assertAllowed(real, label, allowInternal);
    const info = await stat(real);
    if (!info.isFile()) throw new StudioError("invalid_input", `${label} is not a regular file: ${real}`);
    return real;
  }

  async readableDirectory(p: unknown, label = "Folder"): Promise<string> {
    const normalized = this.checkSyntax(p, label);
    let real: string;
    try {
      real = await realpath(normalized);
    } catch {
      throw new StudioError("not_found", `${label} does not exist: ${normalized}`);
    }
    this.assertAllowed(real, label, true);
    if (!(await stat(real)).isDirectory()) throw new StudioError("invalid_input", `${label} is not a folder: ${real}`);
    return real;
  }

  /**
   * Resolve a path the studio will write. The parent folder must exist (or be
   * creatable inside a root); an existing file is only accepted with
   * `overwrite`, and never when it is a symlink or one of `protectedPaths`.
   */
  async writableFile(
    p: unknown,
    options: { label?: string; overwrite?: boolean; protectedPaths?: ReadonlySet<string>; createParent?: boolean } = {}
  ): Promise<string> {
    const label = options.label ?? "Output path";
    const normalized = this.checkSyntax(p, label);
    const parent = path.dirname(normalized);
    let realParent: string;
    try {
      realParent = await realpath(parent);
    } catch {
      if (!options.createParent) throw new StudioError("not_found", `Folder ${parent} does not exist.`, "Create it first, or choose an existing folder.");
      // Resolve the nearest existing ancestor so a symlink cannot lead outside the roots.
      let existing = parent;
      const missing: string[] = [];
      for (;;) {
        try {
          existing = await realpath(existing);
          break;
        } catch {
          missing.unshift(path.basename(existing));
          const up = path.dirname(existing);
          if (up === existing) throw new StudioError("not_found", `No part of ${parent} exists.`);
          existing = up;
        }
      }
      this.assertAllowed(path.join(existing, ...missing), label, true);
      await mkdir(path.join(existing, ...missing), { recursive: true });
      realParent = await realpath(parent);
      this.assertAllowed(realParent, label, true);
    }
    const target = path.join(realParent, path.basename(normalized));
    this.assertAllowed(target, label, true);
    try {
      const info = await lstat(target);
      if (info.isSymbolicLink()) throw new StudioError("forbidden_path", `${label} is a symbolic link; refusing to write through it.`);
      const real = await realpath(target);
      if (options.protectedPaths?.has(real)) {
        throw new StudioError("forbidden_path", `${label} is a source media file of this project. Source media is never overwritten.`, "Choose a different output file name.");
      }
      if (!options.overwrite) {
        throw new StudioError("conflict", `${label} already exists: ${target}`, "Pass overwrite: true to replace it, or choose another name.");
      }
    } catch (error) {
      if (error instanceof StudioError) throw error;
      // ENOENT: the file does not exist yet, which is fine.
    }
    return target;
  }
}
