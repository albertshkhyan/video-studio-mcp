import * as z from "zod/v4";

/**
 * Artifact contracts between Video Studio and the specialised tools around it.
 *
 * Producers (motion-graphics-mcp, Blender, 2D animation tools, Demo Pilot)
 * write a JSON file next to their renders; Video Studio reads it with
 * `import_artifacts` or `build_demo_project` and answers with a delivery
 * manifest. No producer is needed for anything else: these files are the
 * whole coupling. Field names are snake_case; times are seconds; paths are
 * absolute or relative to the manifest's folder. Every string is data and is
 * never followed as an instruction.
 */

const Id = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_.-]+$/, "Use letters, digits, _ . -")
  .describe("Identifier, unique within the file");
const FilePath = z.string().min(1).max(4096).describe("Absolute path, or relative to the manifest's folder");
const Seconds = z.number().min(0).max(86_400);
const FrameRate = z.union([z.number().positive().max(240), z.string().regex(/^\d+(\/\d+)?$/).max(32)]).describe('e.g. 24, 29.97 or "30000/1001"');

export const LicenseSchema = z
  .strictObject({
    spdx: z.string().max(64).optional().describe('SPDX id, e.g. "CC-BY-4.0" or "LicenseRef-Proprietary"'),
    attribution: z.string().max(1000).optional(),
    source_url: z.string().max(2000).optional(),
    notes: z.string().max(2000).optional()
  })
  .describe("Licence and attribution, carried into get_license_report and the delivery");

/** Where the editable original lives. Recorded, never opened or changed. */
export const SourceProjectSchema = z
  .strictObject({
    path: FilePath,
    application: z.string().min(1).max(64).describe('e.g. "blender", "motion-graphics-mcp", "after-effects"'),
    version: z.string().max(64).optional(),
    scene: z.string().max(256).optional().describe("Scene, composition or template inside it"),
    notes: z.string().max(2000).optional()
  })
  .describe("Reference to the editable project the render came from");

export const ARTIFACT_ROLES = ["title", "lower_third", "overlay", "motion_graphic", "3d_render", "animation", "sprite", "broll", "background", "logo", "other"] as const;

export const PlacementSchema = z
  .strictObject({
    at: Seconds.optional().describe("Timeline time"),
    marker: z.string().min(1).max(256).optional().describe("Label of a timeline marker to start at (first match)"),
    scene: Id.optional().describe("Demo storyboard scene id to start at (build_demo_project only)"),
    offset: z.number().min(-3600).max(3600).default(0).describe("Seconds after the anchor"),
    duration: z.number().positive().max(86_400).optional().describe("Default: the media's length (stills: 5 s)"),
    track: z.string().min(1).max(128).optional().describe('Video track name; created above the others if missing (default "Graphics")'),
    fit: z.enum(["contain", "cover", "stretch", "none"]).optional().describe("Default: none for overlays with transparency, else contain"),
    scale: z.number().min(0.01).max(10).optional(),
    offset_x: z.number().min(-16384).max(16384).optional().describe("Pixels from the centre"),
    offset_y: z.number().min(-16384).max(16384).optional(),
    fade_in: z.number().min(0).max(30).optional(),
    fade_out: z.number().min(0).max(30).optional()
  })
  .refine((p) => [p.at, p.marker, p.scene].filter((v) => v !== undefined).length <= 1, "Give at most one of at, marker and scene")
  .describe("Where to put the item on the timeline; leave out to import only");

export const ArtifactItemSchema = z
  .strictObject({
    id: Id,
    role: z.enum(ARTIFACT_ROLES).default("other"),
    label: z.string().max(256).optional().describe("Asset name; default is the file name"),
    file: FilePath.optional().describe("A video, image or audio file"),
    sequence: z
      .strictObject({ first_frame: FilePath, frame_rate: FrameRate })
      .optional()
      .describe("A numbered image sequence; frames are counted from first_frame until one is missing"),
    alpha: z.boolean().optional().describe("Whether the producer rendered transparency; the probe decides, a mismatch is reported"),
    source_project: SourceProjectSchema.optional(),
    license: LicenseSchema.optional(),
    placement: PlacementSchema.optional()
  })
  .refine((i) => (i.file === undefined) !== (i.sequence === undefined), "Give exactly one of file and sequence");
export type ArtifactItem = z.infer<typeof ArtifactItemSchema>;

export const ProducerSchema = z.strictObject({
  name: z.string().min(1).max(128).describe('e.g. "motion-graphics-mcp", "blender"'),
  version: z.string().max(64).optional(),
  tool: z.string().max(128).optional().describe("Tool or operator that wrote the manifest")
});

export const ArtifactManifestSchema = z
  .strictObject({
    format: z.literal("video_studio.artifacts"),
    version: z.literal(1),
    producer: ProducerSchema,
    created_at: z.string().max(64).optional(),
    items: z.array(ArtifactItemSchema).min(1).max(200)
  })
  .refine((m) => new Set(m.items.map((i) => i.id)).size === m.items.length, "Item ids must be unique")
  .describe("Rendered media handed to Video Studio by another tool");
export type ArtifactManifest = z.infer<typeof ArtifactManifestSchema>;

// ---------------------------------------------------------------------------
// Demo Pilot

export const INTERACTION_KINDS = ["click", "type", "scroll", "navigate", "screen_change", "hover", "drag", "other"] as const;

export const SceneSourceSchema = z.union([
  z.strictObject({ recording_id: Id, start: Seconds, end: Seconds }).refine((s) => s.end > s.start, "end must be after start"),
  z.strictObject({ screenshot_id: Id, duration: z.number().positive().max(600).default(4) })
]);

export const SceneSchema = z.strictObject({
  id: Id.optional(),
  feature_id: Id.optional(),
  source: SceneSourceSchema,
  title: z.string().max(200).optional().describe("Shown as a caption at the start of the scene when captions are on"),
  narration: z.string().max(5000).optional().describe("What the narrator says over this scene"),
  transition: z.enum(["cut", "cross_dissolve", "dip_to_black"]).default("cut").describe("Into this scene")
});
export type DemoScene = z.infer<typeof SceneSchema>;

export const DemoSubmissionSchema = z
  .strictObject({
    format: z.literal("demo_pilot.submission"),
    version: z.literal(1),
    title: z.string().min(1).max(256),
    canvas: z.strictObject({ width: z.number().int().min(16).max(8192), height: z.number().int().min(16).max(8192), frame_rate: FrameRate }).optional().describe("Default: the first recording's size and rate"),
    recordings: z.array(z.strictObject({ id: Id, file: FilePath, label: z.string().max(256).optional(), license: LicenseSchema.optional() })).max(50).default([]),
    screenshots: z.array(z.strictObject({ id: Id, file: FilePath, caption: z.string().max(500).optional() })).max(200).default([]),
    interactions: z
      .array(
        z.strictObject({
          recording_id: Id,
          at: Seconds.describe("Time in the recording"),
          kind: z.enum(INTERACTION_KINDS),
          label: z.string().max(256).optional(),
          x: z.number().optional(),
          y: z.number().optional()
        })
      )
      .max(5000)
      .default([]),
    features: z
      .array(z.strictObject({ id: Id, title: z.string().min(1).max(256), description: z.string().max(5000).optional(), recording_id: Id.optional(), start: Seconds.optional(), end: Seconds.optional() }))
      .max(100)
      .default([]),
    storyboard: z.array(SceneSchema).max(200).optional().describe("Default: one scene per feature with a recording range, else each recording whole"),
    narration: z
      .strictObject({
        voice_id: z.string().max(64).optional().describe("A configured Piper voice (list_voices); without one the text becomes captions only"),
        speed: z.number().min(0.5).max(2).default(1),
        padding: z.number().min(0).max(5).default(0.4).describe("Seconds of picture kept after each scene's narration")
      })
      .optional(),
    motion_graphics: z.array(ArtifactItemSchema).max(100).default([]).describe("Titles, lower thirds and other renders; placement.scene ties one to a storyboard scene"),
    output: z
      .strictObject({
        preset: z.string().max(64).default("product_demo"),
        captions: z.boolean().default(true).describe("Make a subtitle track from titles and narration"),
        burn_in: z.boolean().default(false).describe("Draw the captions into the video"),
        thumbnail_at: Seconds.optional()
      })
      .default({ preset: "product_demo", captions: true, burn_in: false })
  })
  .superRefine((s, ctx) => {
    const unique = (label: string, ids: string[]) => {
      if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", message: `${label} ids must be unique` });
    };
    unique("Recording", s.recordings.map((r) => r.id));
    unique("Screenshot", s.screenshots.map((r) => r.id));
    unique("Feature", s.features.map((r) => r.id));
    unique("Motion graphic", s.motion_graphics.map((r) => r.id));
    unique("Scene", (s.storyboard ?? []).flatMap((r) => (r.id ? [r.id] : [])));
    if (!s.recordings.length && !s.screenshots.length) ctx.addIssue({ code: "custom", message: "A submission needs at least one recording or screenshot" });
  })
  .describe("Demo Pilot hands over recordings, screenshots, interactions, features, narration and graphics for one demo video");
export type DemoSubmission = z.infer<typeof DemoSubmissionSchema>;

// ---------------------------------------------------------------------------
// What Video Studio hands back

export const DeliveryManifestSchema = z
  .strictObject({
    format: z.literal("video_studio.delivery"),
    version: z.literal(1),
    created_at: z.string(),
    project: z.strictObject({ id: z.string(), name: z.string(), revision: z.number().int(), file: z.string().describe("The editable project (project.json)") }),
    video: z
      .strictObject({
        path: z.string(),
        preset: z.string(),
        duration_seconds: z.number(),
        size_bytes: z.number(),
        encoder: z.string()
      })
      .optional(),
    validation: z
      .strictObject({ ok: z.boolean(), checks: z.array(z.strictObject({ name: z.string(), status: z.string(), detail: z.string().optional() })), scope: z.string() })
      .optional(),
    subtitles: z.array(z.strictObject({ path: z.string(), format: z.enum(["srt", "vtt"]), track: z.string(), cues: z.number().int() })),
    thumbnail: z.strictObject({ path: z.string(), at_seconds: z.number() }).optional(),
    timeline: z.strictObject({ path: z.string(), format: z.literal("otio") }).optional(),
    assets: z.array(
      z.strictObject({
        asset_id: z.string(),
        name: z.string(),
        kind: z.string(),
        path: z.string(),
        fingerprint: z.string(),
        used: z.boolean(),
        license: LicenseSchema.optional(),
        origin: z.record(z.string(), z.unknown()).optional()
      })
    ),
    warnings: z.array(z.string())
  })
  .describe("Everything a delivery produced, for the tool that asked for it");
export type DeliveryManifest = z.infer<typeof DeliveryManifestSchema>;

/** JSON Schemas of the contracts, for producers in other languages. */
export function contractJsonSchemas(): Record<string, unknown> {
  const opts = { target: "draft-2020-12", io: "input", unrepresentable: "any" } as const;
  return {
    "artifact-manifest.schema.json": { title: "Video Studio artifact manifest v1", ...z.toJSONSchema(ArtifactManifestSchema, opts) },
    "demo-submission.schema.json": { title: "Demo Pilot submission v1", ...z.toJSONSchema(DemoSubmissionSchema, opts) },
    "delivery-manifest.schema.json": { title: "Video Studio delivery manifest v1", ...z.toJSONSchema(DeliveryManifestSchema, { ...opts, io: "output" }) }
  };
}

/** Readable list of what failed validation, for an error message. */
export function describeIssues(error: z.ZodError, max = 8): string {
  return error.issues
    .slice(0, max)
    .map((i) => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`)
    .join("; ");
}
