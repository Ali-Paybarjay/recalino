import { globSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import nextConfig, { nativeProcessingResourcesFor } from "../next.config";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(appRoot, "../..");

const ROOT_STORE_LIST = [
  "../../node_modules/.pnpm/ffmpeg-static@*/node_modules/ffmpeg-static/ffmpeg",
  "../../node_modules/.pnpm/@napi-rs+canvas-*@*/node_modules/@napi-rs/canvas-*/*.node",
  "../../node_modules/.pnpm/pdfjs-dist@*/node_modules/pdfjs-dist/package.json",
  "../../node_modules/.pnpm/pdfjs-dist@*/node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
  "../../node_modules/.pnpm/pdfjs-dist@*/node_modules/pdfjs-dist/wasm/**",
  "../../node_modules/.pnpm/pdfjs-dist@*/node_modules/pdfjs-dist/cmaps/**",
  "../../node_modules/.pnpm/pdfjs-dist@*/node_modules/pdfjs-dist/standard_fonts/**",
  "../../node_modules/.pnpm/sherpa-onnx-node@*/node_modules/sherpa-onnx-node/**",
  "../../node_modules/.pnpm/sherpa-onnx-*@*/node_modules/sherpa-onnx-*/*",
  "./src/server/voice-engine-worker.mjs",
  "./src/server/voice-engine-quality.mjs",
  "../../tools/voice/models/wespeaker_en_voxceleb_resnet34_LM.onnx",
  "../../tools/voice/models/sherpa-onnx-pyannote-segmentation-3-0/model.onnx",
  "../../tools/voice/models/sherpa-onnx-pyannote-segmentation-3-0/LICENSE",
  "../../tools/voice/models/models.manifest.json",
  "../../tools/voice/models/ATTRIBUTION.md",
];

const ROOT_PREFIX = "../../node_modules/.pnpm/";

describe("native package store paths (P12-20)", () => {
  it("every store pattern of the loaded config finds at least one installed file", () => {
    const includes = nextConfig.outputFileTracingIncludes ?? {};
    expect(Object.keys(includes)).toHaveLength(7);
    for (const [route, patterns] of Object.entries(includes)) {
      const storePatterns = patterns.filter((pattern) => pattern.includes("node_modules/.pnpm/"));
      expect(storePatterns, route).toHaveLength(9);
      for (const pattern of storePatterns) {
        const files = globSync(pattern, { cwd: appRoot }).filter((match) =>
          statSync(resolve(appRoot, match)).isFile(),
        );
        expect(files.length, `${route}: ${pattern}`).toBeGreaterThan(0);
      }
    }
  });

  it("prefixes the store patterns with the store under apps/web when it lives there", () => {
    const store = join(appRoot, "node_modules", ".pnpm");
    const list = nativeProcessingResourcesFor(
      join(store, "pdfjs-dist@6.4.299", "node_modules", "pdfjs-dist", "package.json"),
    );
    expect(list).toHaveLength(16);
    expect(list.filter((entry) => entry.startsWith("node_modules/.pnpm/"))).toHaveLength(9);
    expect(list.some((entry) => entry.startsWith(ROOT_PREFIX))).toBe(false);
    expect(list.slice(0, 9)).toEqual(
      ROOT_STORE_LIST.slice(0, 9).map(
        (entry) => `node_modules/.pnpm/${entry.slice(ROOT_PREFIX.length)}`,
      ),
    );
    expect(list.slice(9)).toEqual(ROOT_STORE_LIST.slice(9));
    // The directory itself gives the same list as a path beneath it.
    expect(nativeProcessingResourcesFor(store)).toEqual(list);
  });

  it("keeps the root-store list exactly as before when the store is at the repository root", () => {
    const store = join(repoRoot, "node_modules", ".pnpm");
    expect(nativeProcessingResourcesFor(store)).toEqual(ROOT_STORE_LIST);
    expect(
      nativeProcessingResourcesFor(join(store, "pdfjs-dist@6.4.299", "node_modules", "pdfjs-dist")),
    ).toEqual(ROOT_STORE_LIST);
  });

  it("refuses a location outside any .pnpm directory", () => {
    expect(() =>
      nativeProcessingResourcesFor(join(repoRoot, "node_modules", "pdfjs-dist", "package.json")),
    ).toThrow("native_package_store_unresolved");
  });
});
