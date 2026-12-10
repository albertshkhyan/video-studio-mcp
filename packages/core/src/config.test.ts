import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NON_COMMERCIAL_LICENSE, loadConfig } from "./config.js";

function configIn(engines: unknown) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "vs-config-")));
  writeFileSync(path.join(dir, "seg.onnx"), "x");
  writeFileSync(path.join(dir, "video-studio.config.json"), JSON.stringify({ allowedRoots: [dir], dataDir: path.join(dir, "data"), engines }));
  return { dir, config: loadConfig({ env: {}, cwd: dir }) };
}

describe("diarization config", () => {
  it("resolves model paths from the config folder and warns about missing files and non-commercial licences", () => {
    const { dir, config } = configIn({
      diarization: { segmentationModel: { path: "seg.onnx", license: "MIT" }, embeddingModel: { path: "models/emb.onnx", license: "CC-BY-NC-4.0" } }
    });
    expect(config.engines.diarization.segmentationModel?.path).toBe(path.join(dir, "seg.onnx"));
    expect(config.engines.diarization.path).toBe("sherpa-onnx-offline-speaker-diarization");
    expect(config.warnings.some((w) => /embedding model not found/.test(w))).toBe(true);
    expect(config.warnings.some((w) => /looks non-commercial/.test(w))).toBe(true);
    expect(config.warnings.some((w) => /segmentation/.test(w))).toBe(false);
  });

  it("is off by default and refuses unknown keys", () => {
    expect(configIn({}).config.engines.diarization.segmentationModel).toBeUndefined();
    expect(() => configIn({ diarization: { segmentationModel: { path: "seg.onnx" } } })).toThrow();
  });

  it("recognises non-commercial licence names", () => {
    for (const l of ["CC-BY-NC-4.0", "CC-BY-NC-SA-4.0", "LicenseRef-non-commercial", "Non Commercial"]) expect(NON_COMMERCIAL_LICENSE.test(l), l).toBe(true);
    for (const l of ["MIT", "Apache-2.0", "CC-BY-4.0", "LicenseRef-Sync"]) expect(NON_COMMERCIAL_LICENSE.test(l), l).toBe(false);
  });
});
