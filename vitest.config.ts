import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const pkg = (name: string, dir = "packages") => fileURLToPath(new URL(`./${dir}/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@video-studio/project-schema": pkg("project-schema"),
      "@video-studio/timeline": pkg("timeline"),
      "@video-studio/core": pkg("core"),
      "@video-studio/media-engine": pkg("media-engine"),
      "@video-studio/edit-planner": pkg("edit-planner"),
      "@video-studio/subtitle-engine": pkg("subtitle-engine"),
      "@video-studio/exporters": pkg("exporters"),
      "@video-studio/integration-sdk": pkg("integration-sdk"),
      "@video-studio/visual-qa": pkg("visual-qa"),
      "@video-studio/ai-analysis": pkg("ai-analysis"),
      "@video-studio/whisper": pkg("whisper", "integrations"),
      "@video-studio/piper": pkg("piper", "integrations"),
      "@video-studio/tesseract": pkg("tesseract", "integrations"),
      "@video-studio/ollama": pkg("ollama", "integrations"),
      "@video-studio/sherpa-onnx": pkg("sherpa-onnx", "integrations"),
      "@video-studio/onnx-detect": pkg("onnx-detect", "integrations")
    }
  },
  test: {
    include: ["packages/*/src/**/*.test.ts", "integrations/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts", "tests/**/*.test.ts"],
    testTimeout: 60_000
  }
});
