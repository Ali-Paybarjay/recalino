// P12-13: stage C, the last command of the web build (apps/web/package.json). It receives the same
// signals as the generator and prints one record line; a failure exits non-zero.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runStageC } from "./stages.ts";
import { parseArgs, signalsFromArgs } from "./state.ts";

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.stage !== "c") {
    console.error("usage: check.ts --stage=c --platform=… --adapter=… --commit=… --ci-runner=…");
    process.exitCode = 2;
  } else {
    const projectDir = join(dirname(fileURLToPath(import.meta.url)), "../../apps/web");
    const result = runStageC(projectDir, { signals: signalsFromArgs(args) });
    console.log(JSON.stringify(result.line));
    if (!result.ok) process.exitCode = 1;
  }
}
