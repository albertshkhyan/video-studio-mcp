import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { StudioError } from "@video-studio/core";
import { YUNET_OUTPUTS, anchorCount } from "./decode.js";

/**
 * ONNX Runtime for Node (onnxruntime-node, MIT) is an optional, separately
 * installed runtime: it is about 300 MB, so it is not a dependency. It is
 * looked up in the configured runtime folder (npm run setup:detection
 * installs it there) and then through normal module resolution.
 */

export interface OrtTensor {
  readonly data: unknown;
  readonly dims: readonly number[];
}

interface ValueMetadata {
  name: string;
  isTensor?: boolean;
  shape?: ReadonlyArray<number | string>;
}

export interface OrtSession {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  readonly inputMetadata?: readonly ValueMetadata[];
  readonly outputMetadata?: readonly ValueMetadata[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
  release?(): Promise<void>;
}

export interface OrtModule {
  InferenceSession: { create(file: string, options?: Record<string, unknown>): Promise<OrtSession> };
  Tensor: new (type: "float32", data: Float32Array, dims: readonly number[]) => OrtTensor;
  env?: { versions?: { node?: string; common?: string } };
}

export interface LoadedRuntime {
  ort: OrtModule;
  /** Where it was found. */
  from: string;
  version: string;
}

const PACKAGE = "onnxruntime-node";

/** Where onnxruntime-node would be loaded from, without loading it. */
export function locateRuntime(runtimeDir: string | undefined): string | undefined {
  const bases = [...(runtimeDir ? [path.join(runtimeDir, "noop.js")] : []), import.meta.url];
  for (const base of bases) {
    try {
      return createRequire(base).resolve(PACKAGE);
    } catch {
      // not there
    }
  }
  return undefined;
}

let cached: { key: string; runtime: LoadedRuntime } | undefined;

export function loadRuntime(runtimeDir: string | undefined): LoadedRuntime {
  const key = runtimeDir ?? "";
  if (cached?.key === key) return cached.runtime;
  const resolved = locateRuntime(runtimeDir);
  if (!resolved) {
    throw new StudioError(
      "dependency_missing",
      `ONNX Runtime (${PACKAGE}) is not installed${runtimeDir ? ` in ${runtimeDir}` : ""}.`,
      "Run npm run setup:detection (installs onnxruntime-node, MIT, about 300 MB, into the data folder's runtime/ folder), or set engines.detection.runtimeDir to a folder where it is installed."
    );
  }
  const ort = createRequire(resolved)(resolved) as OrtModule;
  if (typeof ort?.InferenceSession?.create !== "function" || typeof ort.Tensor !== "function") {
    throw new StudioError("dependency_missing", `${resolved} does not look like onnxruntime-node.`);
  }
  const runtime: LoadedRuntime = { ort, from: path.dirname(resolved), version: ort.env?.versions?.node ?? ort.env?.versions?.common ?? "unknown" };
  cached = { key, runtime };
  return runtime;
}

export type ModelFamily = "yolox" | "yunet";

export interface DetectorModel {
  family: ModelFamily;
  file: string;
  input: { name: string; width: number; height: number };
  /** YOLOX: anchors and values per anchor. */
  rows?: number;
  session: OrtSession;
}

function dims(meta: ValueMetadata | undefined): number[] | undefined {
  const shape = meta?.shape;
  if (!shape || shape.some((d) => typeof d !== "number")) return undefined;
  return shape as number[];
}

/** Open a model and recognise its family from its inputs and outputs. */
export async function openModel(runtime: LoadedRuntime, file: string, threads: number): Promise<DetectorModel> {
  if (!existsSync(file)) throw new StudioError("not_found", `Detection model not found: ${file}.`);
  let session: OrtSession;
  try {
    session = await runtime.ort.InferenceSession.create(file, { intraOpNumThreads: threads, interOpNumThreads: 1, executionProviders: ["cpu"], graphOptimizationLevel: "all" });
  } catch (error) {
    throw new StudioError("process_failed", `ONNX Runtime could not load ${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const inDims = dims(session.inputMetadata?.[0]);
  if (session.inputNames.length !== 1 || !inDims || inDims.length !== 4 || inDims[0] !== 1 || inDims[1] !== 3) {
    await session.release?.();
    throw new StudioError("unsupported", `${path.basename(file)} does not take one fixed [1,3,H,W] image.`, SUPPORTED);
  }
  const input = { name: session.inputNames[0]!, height: inDims[2]!, width: inDims[3]! };
  if (YUNET_OUTPUTS.every((n) => session.outputNames.includes(n))) return { family: "yunet", file, input, session };
  const outDims = dims(session.outputMetadata?.[0]);
  if (session.outputNames.length === 1 && outDims?.length === 3 && outDims[2]! >= 6 && outDims[1] === anchorCount(input.width, input.height)) {
    return { family: "yolox", file, input, rows: outDims[1], session };
  }
  await session.release?.();
  throw new StudioError("unsupported", `${path.basename(file)} is not a recognised detector.`, SUPPORTED);
}

const SUPPORTED =
  "Supported: official YOLOX ONNX exports (github.com/Megvii-BaseDetection/YOLOX releases, Apache-2.0) for objects, and OpenCV Zoo YuNet (face_detection_yunet_2023mar.onnx, MIT) for faces.";
