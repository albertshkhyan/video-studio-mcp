import { StudioError } from "@video-studio/core";
import type { Ffmpeg } from "@video-studio/media-engine";
import { type Detection, bgrToChw, decodeYolox, decodeYunet, letterbox } from "./decode.js";
import { type DetectorModel, type LoadedRuntime, type ModelFamily, openModel } from "./runtime.js";

export interface DetectionModelConfig {
  path: string;
  license: string;
  attribution?: string | undefined;
}

export interface DetectionEngineConfig {
  runtimeDir?: string | undefined;
  objectModel?: DetectionModelConfig | undefined;
  faceModel?: DetectionModelConfig | undefined;
  threads: number;
}

export type DetectKind = "objects" | "faces";

export interface DetectOptions {
  kinds: readonly DetectKind[];
  /** Source seconds to sample. */
  times: readonly number[];
  /** Displayed frame size of the source (after rotation). */
  source: { width: number; height: number };
  stillImage?: boolean;
  minScore: { objects: number; faces: number };
  /** Only these COCO labels (objects). */
  labels?: readonly string[];
  maxPerFrame: number;
  signal?: AbortSignal;
  onProgress?: (fraction: number, message: string) => void;
}

export interface DetectSample {
  time: number;
  objects: Detection[];
  faces: Detection[];
}

export interface DetectRun {
  samples: DetectSample[];
  models: Array<{ kind: DetectKind; family: ModelFamily; file: string; input: string; license: string; attribution?: string }>;
  runtime: string;
}

const PAD: Record<ModelFamily, string> = { yolox: "0x727272", yunet: "black" };

/** One frame at `time`, scaled into the model's input with the family's letterbox, as BGR bytes. */
async function letterboxedFrame(ffmpeg: Ffmpeg, file: string, time: number, model: DetectorModel, source: { width: number; height: number }, still: boolean, signal?: AbortSignal) {
  const { width: W, height: H } = model.input;
  const lb = letterbox(source.width, source.height, W, H);
  const chunks: Buffer[] = [];
  const args = ["-loglevel", "error", ...ffmpeg.inputArgs(file, !still && time > 0 ? { seek: time.toFixed(6) } : {})];
  args.push("-map", "0:v:0", "-frames:v", "1", "-vf", `scale=${lb.width}:${lb.height}:flags=bilinear,setsar=1,pad=${W}:${H}:0:0:color=${PAD[model.family]},format=bgr24`, "-f", "rawvideo", "pipe:1");
  await ffmpeg.run(args, { timeoutMs: ffmpeg.config.limits.frameTimeoutMs, ...(signal ? { signal } : {}), onStdoutData: (c) => chunks.push(c) });
  const data = Buffer.concat(chunks);
  if (data.length < W * H * 3) return undefined;
  return { bgr: new Uint8Array(data.buffer, data.byteOffset, W * H * 3), ratio: lb.ratio };
}

async function infer(runtime: LoadedRuntime, model: DetectorModel, bgr: Uint8Array, ratio: number, options: DetectOptions, kind: DetectKind): Promise<Detection[]> {
  const { width, height, name } = model.input;
  const tensor = new runtime.ort.Tensor("float32", bgrToChw(bgr, width, height), [1, 3, height, width]);
  const out = await model.session.run({ [name]: tensor });
  const common = { source: options.source, ratio, maxDetections: options.maxPerFrame };
  if (model.family === "yolox") {
    const output = out[model.session.outputNames[0]!]!;
    const found = decodeYolox(output.data as Float32Array, model.rows!, model.input, { ...common, minScore: options.minScore.objects, iouThreshold: 0.45 });
    return options.labels?.length ? found.filter((d) => options.labels!.includes(d.label)) : found;
  }
  const tensors: Record<string, Float32Array> = {};
  for (const [k, v] of Object.entries(out)) tensors[k] = v.data as Float32Array;
  return kind === "faces" ? decodeYunet(tensors, model.input, { ...common, minScore: options.minScore.faces, iouThreshold: 0.3 }) : [];
}

/** Run the configured detectors over sampled frames of one file. */
export async function detectInFile(ffmpeg: Ffmpeg, runtime: LoadedRuntime, engine: DetectionEngineConfig, file: string, options: DetectOptions): Promise<DetectRun> {
  const wanted: Array<{ kind: DetectKind; config: DetectionModelConfig; family: ModelFamily }> = [];
  for (const kind of options.kinds) {
    const config = kind === "objects" ? engine.objectModel : engine.faceModel;
    if (!config) throw new StudioError("dependency_missing", `No ${kind === "objects" ? "object" : "face"} detection model is configured.`, `Set engines.detection.${kind === "objects" ? "objectModel" : "faceModel"} ({path, license}).`);
    wanted.push({ kind, config, family: kind === "objects" ? "yolox" : "yunet" });
  }
  const models: Array<{ kind: DetectKind; model: DetectorModel; config: DetectionModelConfig }> = [];
  try {
    for (const w of wanted) {
      const model = await openModel(runtime, w.config.path, engine.threads);
      models.push({ kind: w.kind, model, config: w.config });
      if (model.family !== w.family) {
        throw new StudioError("invalid_input", `engines.detection.${w.kind === "objects" ? "objectModel" : "faceModel"} is a ${model.family} model, which detects ${model.family === "yolox" ? "objects" : "faces"}.`, "Swap the two model settings.");
      }
    }
    const samples: DetectSample[] = [];
    const steps = options.times.length * models.length;
    let step = 0;
    for (const time of options.times) {
      if (options.signal?.aborted) throw new StudioError("cancelled", "Detection was cancelled.");
      const sample: DetectSample = { time, objects: [], faces: [] };
      for (const m of models) {
        const frame = await letterboxedFrame(ffmpeg, file, time, m.model, options.source, options.stillImage === true, options.signal);
        if (frame) sample[m.kind] = await infer(runtime, m.model, frame.bgr, frame.ratio, options, m.kind);
        options.onProgress?.(++step / steps, `Frame ${samples.length + 1}/${options.times.length}`);
      }
      samples.push(sample);
    }
    return {
      samples,
      runtime: `onnxruntime-node ${runtime.version}`,
      models: models.map((m) => ({
        kind: m.kind,
        family: m.model.family,
        file: m.model.file,
        input: `${m.model.input.width}x${m.model.input.height}`,
        license: m.config.license,
        ...(m.config.attribution ? { attribution: m.config.attribution } : {})
      }))
    };
  } finally {
    for (const m of models) await m.model.session.release?.().catch(() => undefined);
  }
}
