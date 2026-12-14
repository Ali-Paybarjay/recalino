// P12-13: a small build output in the shape Next 16 with webpack writes for the server (minified
// module factories, `require.d` export getters with mangled keys, shared chunks and .nft.json
// traces), for the checker tests. Not a copy of a real build: the real shape is checked by stage C
// in CI on the real output.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ROOT } from "../common.ts";
import { type Member, type RunnerList, sealList, type WiringRow } from "../runner-contexts.ts";

export const CRON = "/api/jobs/run/route";
export const HEALTH = "/api/health/route";
export const SHA = "0123456789abcdef0123456789abcdef01234567";
export const OTHER_SHA = "89abcdef0123456789abcdef0123456789abcdef";

export const CI = { ciRunner: "true" };
export const PLATFORM = { platform: "1", adapter: "/vercel/adapter.js", commit: SHA };

/** A temporary repository root with the destination module the fingerprints are checked on. */
export function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "recalino-build-id-"));
  const destination = "packages/core/src/plt/jobs.ts";
  mkdirSync(join(root, dirname(destination)), { recursive: true });
  writeFileSync(join(root, destination), readFileSync(join(ROOT, destination)));
  return root;
}

const marker = (value: string) => `"recalino-build-id:v1:${value}"`;
const PARSE = "/^[a-z-]+:v1:(.*)$/s.exec";

/** Module 200 in chunk 300: claimJobs (key Cd) and runDueJobs (key Ab), which calls claimJobs. */
export const DESTINATIONS_CHUNK = [
  `"use strict";exports.id=300,exports.ids=[300],exports.modules={200:(e,t,r)=>{`,
  `r.d(t,{Ab:()=>a,Cd:()=>i});`,
  `async function i(e,t,n,o,s,l){if(s&&!s.userId)throw Error("Invalid job target");return[]}`,
  `async function a(e,t,r){for(;;){let[n]=await i(e,[],1,new Date,r.target,r.build);`,
  `if(!n)break;r.log?.("info","job_requeued",{})}return{}}}};`,
].join("");

/** Module 210 in chunk 310: a barrel that re-exports runDueJobs under another key. */
export const BARREL_CHUNK = `"use strict";exports.id=310,exports.ids=[310],exports.modules={210:(e,t,r)=>{r.d(t,{Zz:()=>n.Ab});var n=r(200)}};`;

/** Chunk 310 with a second module, 220, that holds the marker and exports it (key M). */
export const markerChunk = (value: string) =>
  BARREL_CHUNK.replace(
    "var n=r(200)}};",
    `var n=r(200)},220:(e,t,r)=>{r.d(t,{M:()=>n});let n=${marker(value)}}};`,
  );

/** Chunk 310 with the marker module under another id. */
export const markerChunkAt = (value: string, id: string) =>
  BARREL_CHUNK.replace(
    "var n=r(200)}};",
    `var n=r(200)},${id}:(e,t,r)=>{r.d(t,{M:()=>n});let n=${marker(value)}}};`,
  );

interface RouteShape {
  /** The bootstrap's start: `t.s=<start>`. */
  start?: string;
  /** The bootstrap's chunk call, `t.C(e)` by default. */
  chunkCall?: string;
  /** More module factories in the entry file, after the route's own. */
  modules?: string;
}

function route(id: number, body: string, shape: RouteShape = {}): string {
  const modules = shape.modules ? `,${shape.modules}` : "";
  return [
    `"use strict";(()=>{var e={};e.id=${id},e.ids=[${id}],`,
    `e.modules={${id}0:(e,t,r)=>{r.r(t),r.d(t,{GET:()=>o});${body}}${modules}};`,
    `var t=require("../../../../webpack-runtime.js");${shape.chunkCall ?? "t.C(e)"};`,
    `module.exports=t.X(0,[300],()=>t(t.s=${shape.start ?? `${id}0`}))})();`,
  ].join("");
}

const CALL = "(await (0,n.Ab)(null,[],{deadline:new Date";
const PARSE_BUILD = (read: string) =>
  `function s(){let e=${PARSE}(${read})?.[1]??"";return/^[0-9a-f]{40}$/.test(e)?e:void 0}`;
const RUN = `let o=async()=>${CALL},build:s()}),new Response)`;
const RUN_BARE = `let o=async()=>${CALL}}),new Response)`;

/**
 * S2 (review 052): cron entries for the rule-2 load shapes. The marker is in module 220 of chunk
 * 310 (markerChunk) unless the shape says otherwise; each name is the review's.
 */
export const loadShapes = {
  /** V2: r(220) inside a function nobody references. */
  V2: () => route(1, `var n=r(200);function u(){return r(220)}${RUN_BARE}`),
  /** V3: a chunk id in r.e(220), not a module id. */
  V3: () => route(1, `var n=r(200);r.e(220);${RUN_BARE}`),
  /** V4: a root that is not a literal, the marker module in the entry file itself. */
  V4: (value: string) =>
    route(1, `var n=r(200);${PARSE_BUILD(marker(value))}${RUN}`, { start: "k" }),
  /** V4b: a literal root that names no factory. */
  V4b: (value: string) =>
    route(1, `var n=r(200);${PARSE_BUILD(marker(value))}${RUN}`, { start: "11" }),
  /** X1: a mode number in r.t(210,19), with the marker module under id 19 (markerChunkAt). */
  X1: () => route(1, `var n=r(200),g=r.t(210,19);${RUN_BARE}`),
  /** X2: a nested function's parameter with the require name. */
  X2: () => route(1, `var n=r(200);[1].map(r=>r.toFixed(220));${RUN_BARE}`),
  /** X3: a nested module table inside the running module, never used. */
  X3: () => route(1, `var n=r(200),q={5:(e,t,r)=>{r(220)}};${RUN_BARE}`),
  /** X5: r(220) inside a function called only by another unreferenced function. */
  X5: () => route(1, `var n=r(200);function u(){return r(220)}function w(){return u()}${RUN_BARE}`),
  /** X6: the id as a number in another bootstrap call. */
  X6: () => route(1, `var n=r(200);${RUN_BARE}`, { chunkCall: "t.C(e,220)" }),
  /** X7: a lazy load stored in a variable nobody reads. */
  X7: () => route(1, `var n=r(200);let L=()=>r(220);${RUN_BARE}`),
  /** X8: a string equal to the id in a helper call. */
  X8: () => route(1, `var n=r(200);r.o(n,"220");${RUN_BARE}`),
  /** C1: a known literal root, the marker module in the entry file and never loaded. */
  C1: (value: string) =>
    route(1, `var n=r(200);${RUN_BARE}`, {
      modules: `11:(e,t,r)=>{r.d(t,{M:()=>n});let n=${marker(value)}}`,
    }),
  /** X4: r(220) inside a factory nothing loads. */
  X4: () => route(1, `var n=r(200);${RUN_BARE}`, { modules: `11:(e,t,r)=>{var g=r(220);t.M=g.M}` }),
  /** X9: r(220) on the factory's own parameter, with `let r` in another inner block. */
  X9: () =>
    route(
      1,
      `var n=r(200);function s(){if(n){let r=1}let e=${PARSE}(r(220).M)?.[1]??"";return/^[0-9a-f]{40}$/.test(e)?e:void 0}${RUN}`,
    ),
  /** L1: a lazy load that the handler calls. */
  L1: () => route(1, `var n=r(200);let L=()=>r(220);${PARSE_BUILD("L().M")}${RUN}`),
  /** r.bind(r, 220) and r.t.bind(r, 220, 2), handed to a then the handler awaits. */
  bound: () =>
    route(
      1,
      `var n=r(200);async function L(){return(await Promise.resolve().then(r.bind(r,220))).M}${PARSE_BUILD("await L()").replace("function s", "async function s")}let o=async()=>${CALL},build:await s()}),new Response)`,
    ),
};

export const routes = {
  cron: (value: string) =>
    route(
      1,
      [
        `var n=r(200);function s(){let e=${PARSE}(${marker(value)})?.[1]??"";`,
        `return/^[0-9a-f]{40}$/.test(e)?e:void 0}`,
        `let o=async()=>${CALL},build:s()}),new Response)`,
      ].join(""),
    ),
  cronWithoutMarker: () => route(1, `var n=r(200);let o=async()=>${CALL}}),new Response)`),
  /** S2 shape A: the marker stays in s, but nothing calls s any more (the build option is gone). */
  cronDeadMarker: (value: string) =>
    route(
      1,
      [
        `var n=r(200);function s(){let e=${PARSE}(${marker(value)})?.[1]??"";`,
        `return/^[0-9a-f]{40}$/.test(e)?e:void 0}`,
        `let o=async()=>${CALL}}),new Response)`,
      ].join(""),
    ),
  /** s is called, but through a parameter of the same name: the marker's s is not. */
  cronShadowedMarker: (value: string) =>
    route(
      1,
      [
        `var n=r(200);function s(){let e=${PARSE}(${marker(value)})?.[1]??"";`,
        `return/^[0-9a-f]{40}$/.test(e)?e:void 0}`,
        `let o=async s=>${CALL},build:s()}),new Response)`,
      ].join(""),
    ),
  /** The marker in a variable nothing reads. */
  cronUnreadMarker: (value: string) =>
    route(1, `var n=r(200);let m=${marker(value)};let o=async()=>${CALL}}),new Response)`),
  /** The marker in a module-level constant that s reads, as module concatenation writes it. */
  cronConcatenated: (value: string) =>
    route(
      1,
      [
        `var n=r(200);let m=${marker(value)};function s(t=m){let e=${PARSE}(t)?.[1]??"";`,
        `return/^[0-9a-f]{40}$/.test(e)?e:void 0}`,
        `let o=async()=>${CALL},build:s()}),new Response)`,
      ].join(""),
    ),
  /** The marker in its own module (220 in chunk 310), loaded with require and read by s. */
  cronThroughModule: () =>
    route(
      1,
      [
        `var n=r(200),g=r(220);function s(t=g.M){let e=${PARSE}(t)?.[1]??"";`,
        `return/^[0-9a-f]{40}$/.test(e)?e:void 0}`,
        `let o=async()=>${CALL},build:s()}),new Response)`,
      ].join(""),
    ),
  health: (value: string) =>
    route(2, `let o=async()=>Response.json({status:"ok",build:${PARSE}(${marker(value)})?.[1]})`),
  /** Loads the destinations' chunk, calls nothing: a definition is not a discovery. */
  definitionOnly: () => route(3, `var n=r(200);let o=async()=>new Response(String(typeof n))`),
  /** A runner the list does not know, with no marker. */
  unlistedRunner: () =>
    route(4, `var n=r(200);let o=async()=>(await n.Ab(null,[],{}),new Response)`),
  /** The same through the barrel module. */
  unlistedThroughBarrel: () =>
    route(5, `var n=r(210);let o=async()=>(await (0,n.Zz)(null,[],{}),new Response)`),
  /** Definition and call concatenated into one module scope. */
  concatenatedRunner: () =>
    route(
      6,
      `async function a(e,t,r){r.log?.("info","job_requeued",{})}let o=async()=>(await a(null,[],{}),new Response)`,
    ),
  /** The same name bound again by a parameter: not a call of the definition. */
  shadowedName: () =>
    route(
      7,
      `async function a(e,t,r){r.log?.("info","job_requeued",{})}let o=async a=>(await a(),new Response)`,
    ),
  /** A comment and a regular expression with the marker text are not markers. */
  markerInComment: (value: string) =>
    route(
      8,
      `/* recalino-build-id:v1:${value} */let o=async()=>/recalino-build-id:v1:${value}/.test("")`,
    ),
};

export interface OutputFixture {
  projectDir: string;
  distDir: string;
  /** Absolute entry path per page key. */
  entries: Record<string, string>;
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Writes apps/web/.next with the given app routes (page key -> entry source). */
export function writeOutput(
  root: string,
  pages: Record<string, string>,
  options: {
    edge?: string[] | undefined;
    trace?: boolean | undefined;
    /** Chunk 310's text, when not the barrel alone. */
    chunk310?: string | undefined;
  } = {},
): OutputFixture {
  const projectDir = join(root, "apps/web");
  const distDir = join(projectDir, ".next");
  const server = join(distDir, "server");
  const chunks = {
    "chunks/300.js": DESTINATIONS_CHUNK,
    "chunks/310.js": options.chunk310 ?? BARREL_CHUNK,
  };
  for (const [name, text] of Object.entries(chunks)) write(join(server, name), text);
  write(join(server, "webpack-runtime.js"), `"use strict";(()=>{})();`);
  const map = { sources: [`recalino-build-id:v1:${"f".repeat(40)}`] };
  write(join(server, "chunks/300.js.map"), JSON.stringify(map));
  const manifest: Record<string, string> = {};
  const entries: Record<string, string> = {};
  for (const [id, text] of Object.entries(pages)) {
    const file = `app${id}.js`;
    manifest[id] = file;
    const entry = join(server, file);
    entries[id] = entry;
    write(entry, text);
    const up = "../".repeat(file.split("/").length - 1);
    const traced = [
      `${up}webpack-runtime.js`,
      ...Object.keys(chunks).map((chunk) => `${up}${chunk}`),
      `${up}chunks/300.js.map`,
    ];
    if (options.trace !== false)
      write(`${entry}.nft.json`, JSON.stringify({ version: 1, files: traced }));
  }
  write(join(server, "app-paths-manifest.json"), JSON.stringify(manifest));
  const pagesManifest = { "/_error": "pages/_error.js", "/404": "pages/404.html" };
  write(join(server, "pages-manifest.json"), JSON.stringify(pagesManifest));
  write(join(server, "pages/_error.js"), `"use strict";module.exports={};`);
  write(join(server, "pages/_error.js.nft.json"), JSON.stringify({ version: 1, files: [] }));
  const functions = Object.fromEntries((options.edge ?? []).map((id) => [id, {}]));
  const middleware = { version: 3, middleware: {}, functions };
  write(join(server, "middleware-manifest.json"), JSON.stringify(middleware));
  write(join(distDir, "BUILD_ID"), "fixture");
  return { projectDir, distDir, entries };
}

const connected = (member: string): WiringRow => ({
  member,
  site: "apps/web/src/server/jobs.ts:231",
  destination: "runDueJobs",
  enclosing: "runJobsHandler",
  call: true,
  build: "runnerBuild() (the generated constant)",
  result: "connected",
  reason: "build: runnerBuild(), which returns the constant of the generated file",
  route: [member, "apps/web/src/server/jobs.ts"],
});

/** A runner list with the cron route and the health route, fully wired, unless told otherwise. */
export function fixtureList(
  extra: { members?: Member[]; wiring?: WiringRow[]; failures?: string[] } = {},
): RunnerList {
  const cron = "apps/web/src/app/api/jobs/run/route.ts";
  return sealList({
    version: 1,
    method: "fixture",
    source: { modules: 2, sha256: "0".repeat(64) },
    members: [
      { entry: "apps/web/src/app/api/health/route.ts", kind: "health", output: HEALTH },
      { entry: cron, kind: "runner", output: CRON },
      ...(extra.members ?? []),
    ],
    wiring: [connected(cron), ...(extra.wiring ?? [])],
    exclusions: [],
    failures: extra.failures ?? [],
  });
}
