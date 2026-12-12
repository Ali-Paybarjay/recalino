import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { GENERATED, PLACEHOLDER, ROOT, sha256 } from "./common.ts";
import { buildIdModule, generate, RUN_FILE, type RunRecord } from "./generate.ts";
import { checkOutputs, fingerprintProblems } from "./output.ts";
import { analyzeRunnerContexts, diskTree, listHashHolds } from "./runner-contexts.ts";
import { CI, OTHER_SHA, PLATFORM, SHA } from "./test/fixture.ts";

// P12-13 rework B1 (PR #217): in release mode the generator's list hash must equal the hash stage A
// and stage C recompute from disk (rule 8, list_differs_from_generator). Nothing is injected here:
// the generator analyses a real source tree on disk, a temporary copy of the release domain, and the
// list is then recomputed from that disk the way the stages do. The repository's committed
// generated file is never written.
const root = mkdtempSync(join(tmpdir(), "recalino-build-id-list-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const committed = readFileSync(join(ROOT, GENERATED), "utf8");

const reader = {
  read(path: string) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
};

describe("one list hash across the generator and the stages, on a real tree (AC-12, B1)", {
  timeout: 600_000,
}, () => {
  it("copies the release domain and the destination package into a temporary root", () => {
    const paths = [
      "apps/web/src",
      "packages/core/src",
      "packages/core/test",
      "packages/core/package.json",
    ];
    for (const path of paths) cpSync(join(ROOT, path), join(root, path), { recursive: true });
    expect(readFileSync(join(root, GENERATED), "utf8")).toBe(committed);
  });

  const runs = [
    { name: "release with a commit", signals: PLATFORM, value: SHA },
    {
      name: "release with another commit",
      signals: { ...PLATFORM, commit: OTHER_SHA },
      value: OTHER_SHA,
    },
    { name: "no identifier", signals: CI, value: PLACEHOLDER },
  ];
  const hashes: string[] = [];

  for (const { name, signals, value } of runs)
    it(`${name}: the stage recomputes from disk the list hash the generator recorded`, () => {
      const stateDir = join(root, "state");
      const result = generate({ root, signals, stateDir });
      expect(result.ok, JSON.stringify(result.line)).toBe(true);
      const run = result.run as RunRecord;
      expect(run.value).toBe(value);
      const generatedText = readFileSync(join(root, GENERATED), "utf8");
      expect(generatedText).toBe(buildIdModule(value));
      expect(sha256(generatedText)).toBe(run.generatedSha256);
      const recorded = JSON.parse(readFileSync(join(stateDir, RUN_FILE), "utf8")) as RunRecord;
      expect(recorded.listSha256).toBe(run.listSha256);

      // What stage A and stage C do (stages.ts): analyse the tree on disk after the generator.
      const stage = analyzeRunnerContexts({ tree: diskTree(root) }).list;
      expect(listHashHolds(stage)).toBe(true);
      expect(stage.failures).toEqual([]);
      expect(stage.members.length).toBe(run.listMembers);
      expect(stage.sha256).toBe(run.listSha256);
      expect(result.line.listSha256).toBe(stage.sha256);

      // Rule 8 itself, on that list and this run: no list_differs_from_generator.
      const checked = checkOutputs({
        list: stage,
        run,
        generatedText,
        outputs: [],
        unknownGroups: [],
        reader,
        fingerprintProblems: fingerprintProblems(diskTree(root)),
        baseDir: root,
      });
      expect(checked.reasons).not.toContain("list_differs_from_generator");
      expect(checked.reasons).not.toContain("list_hash_mismatch");
      expect(checked.reasons).not.toContain("generated_file_not_from_this_run");
      hashes.push(stage.sha256);
    });

  it("binds the list hash to the generated value, and leaves the committed file as it is", () => {
    expect(hashes).toHaveLength(3);
    expect(new Set(hashes).size).toBe(3);
    expect(readFileSync(join(ROOT, GENERATED), "utf8")).toBe(committed);
    expect(committed).toBe(buildIdModule(PLACEHOLDER));
  });
});
