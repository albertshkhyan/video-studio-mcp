import { describe, expect, it } from "vitest";
import { ArtifactManifestSchema, DemoSubmissionSchema, captionChunks, contractJsonSchemas, planDemo, resolvePlacement } from "./index.js";

const submission = (extra: Record<string, unknown> = {}) =>
  DemoSubmissionSchema.parse({
    format: "demo_pilot.submission",
    version: 1,
    title: "Invoices",
    recordings: [{ id: "rec1", file: "rec1.mp4" }],
    screenshots: [{ id: "shot1", file: "shot1.png", caption: "Settings" }],
    interactions: [
      { recording_id: "rec1", at: 2.5, kind: "click", label: "New invoice" },
      { recording_id: "rec1", at: 30, kind: "screen_change" }
    ],
    features: [{ id: "f1", title: "Create an invoice", description: "From the dashboard" }],
    ...extra
  });

const media = { recordings: new Map([["rec1", 20]]), screenshots: new Set(["shot1"]) };

describe("contracts", () => {
  it("validate artifact manifests", () => {
    const ok = { format: "video_studio.artifacts", version: 1, producer: { name: "blender" }, items: [{ id: "a", file: "a.mov", placement: { marker: "Intro" } }] };
    expect(ArtifactManifestSchema.safeParse(ok).success).toBe(true);
    const both = { ...ok, items: [{ id: "a", file: "a.mov", sequence: { first_frame: "f_0001.png", frame_rate: 24 } }] };
    expect(ArtifactManifestSchema.safeParse(both).success).toBe(false);
    const twoAnchors = { ...ok, items: [{ id: "a", file: "a.mov", placement: { at: 1, marker: "x" } }] };
    expect(ArtifactManifestSchema.safeParse(twoAnchors).success).toBe(false);
    const dup = { ...ok, items: [ok.items[0], ok.items[0]] };
    expect(ArtifactManifestSchema.safeParse(dup).success).toBe(false);
    expect(ArtifactManifestSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });

  it("export JSON Schemas for other languages", () => {
    const schemas = contractJsonSchemas() as Record<string, { type?: string; properties?: Record<string, unknown> }>;
    expect(Object.keys(schemas)).toEqual(["artifact-manifest.schema.json", "demo-submission.schema.json", "delivery-manifest.schema.json"]);
    expect(schemas["demo-submission.schema.json"]!.properties).toHaveProperty("storyboard");
  });

  it("resolve placements against markers and scenes", () => {
    const markers = [{ label: "Intro", at: 4 }];
    expect(resolvePlacement({ marker: "Intro", offset: 0.5 }, { markers })).toEqual({ at: 4.5 });
    expect(resolvePlacement({ marker: "Outro", offset: 0 }, { markers })).toHaveProperty("error");
    expect(resolvePlacement({ at: 1, offset: -2 }, { markers })).toHaveProperty("error");
    expect(resolvePlacement({ scene: "s2", offset: 0 }, { markers, scenes: new Map([["s2", 7]]) })).toEqual({ at: 7 });
  });
});

describe("demo planning", () => {
  it("uses each recording whole without a storyboard, then screenshots", () => {
    const plan = planDemo(submission(), media);
    expect(plan.scenes.map((s) => [s.id, s.start, s.duration])).toEqual([
      ["rec1", 0, 20],
      ["shot1", 20, 4]
    ]);
    // Interactions land where their recording time is shown; one outside the recording is dropped.
    expect(plan.markers).toEqual([{ at: 2.5, label: "click: New invoice" }]);
    // Titles become short captions where nothing is said (the recording has no label).
    expect(plan.captions).toEqual([{ start: 20, end: 23, text: "Settings" }]);
  });

  it("stretches scenes to fit their narration and holds the last frame of recordings", () => {
    const s = submission({
      storyboard: [
        { id: "s1", feature_id: "f1", source: { recording_id: "rec1", start: 2, end: 4 }, narration: "Click New invoice. Then fill in the customer and the amount, and press save." },
        { id: "s2", source: { screenshot_id: "shot1", duration: 1 }, narration: "Done.", transition: "cross_dissolve" },
        { id: "s3", source: { recording_id: "missing", start: 0, end: 1 } }
      ],
      narration: { voice_id: "en", padding: 0.5 }
    });
    const plan = planDemo(s, media, new Map([[0, 5], [1, 0.6]]));
    const [s1, s2] = plan.scenes;
    expect(s1).toMatchObject({ start: 0, duration: 5.75, hold: 3.75, narrationAt: 0.25, narrationSeconds: 5, transition: "cut" });
    expect(s2).toMatchObject({ start: 5.75, duration: 1.35, hold: 0, narrationAt: 6, transition: "cross_dissolve" });
    expect(plan.duration).toBe(7.1);
    expect(plan.warnings.join(" ")).toMatch(/missing/);
    expect(plan.markers[0]).toEqual({ at: 0, label: "Feature: Create an invoice", note: "From the dashboard" });
    expect(plan.markers[1]).toEqual({ at: 0.5, label: "click: New invoice" });
    // Narration captions run over the spoken part, split by sentence.
    const firstScene = plan.captions.filter((c) => c.start < 5.75);
    expect(firstScene.map((c) => c.text)).toEqual(["Click New invoice.", "Then fill in the customer and the amount, and press save."]);
    expect(firstScene[0]!.start).toBe(0.25);
    expect(firstScene.at(-1)!.end).toBeCloseTo(5.25, 3);
  });

  it("estimates reading time when there is no voice, and breaks long sentences", () => {
    const text = "word ".repeat(40).trim();
    const plan = planDemo(submission({ storyboard: [{ source: { screenshot_id: "shot1", duration: 1 }, narration: text }] }), media);
    expect(plan.scenes[0]!.duration).toBeCloseTo(0.25 + text.length / 15 + 0.4, 3);
    expect(captionChunks(text).every((c) => c.length <= 84)).toBe(true);
  });

  it("rejects submissions without media and with duplicate ids", () => {
    expect(DemoSubmissionSchema.safeParse({ format: "demo_pilot.submission", version: 1, title: "x" }).success).toBe(false);
    expect(
      DemoSubmissionSchema.safeParse({
        format: "demo_pilot.submission",
        version: 1,
        title: "x",
        recordings: [
          { id: "a", file: "a.mp4" },
          { id: "a", file: "b.mp4" }
        ]
      }).success
    ).toBe(false);
  });
});
