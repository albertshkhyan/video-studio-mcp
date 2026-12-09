import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const pkg = (name: string) => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@video-studio/project-schema": pkg("project-schema"),
      "@video-studio/timeline": pkg("timeline"),
      "@video-studio/core": pkg("core"),
      "@video-studio/media-engine": pkg("media-engine"),
      "@video-studio/edit-planner": pkg("edit-planner")
    }
  },
  test: {
    include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts", "tests/**/*.test.ts"],
    testTimeout: 60_000
  }
});
