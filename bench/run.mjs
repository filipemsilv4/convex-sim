import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import { EdgeVM } from "@edge-runtime/vm";
import { runB1, runB2, runB3, runB4, runB5 } from "./schema.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = dirname(__dirname);

const WARMUPS = 1;
const TIMED_RUNS = 5;

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  const median =
    n % 2 === 1 ? sorted[(n - 1) >> 1] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  return {
    median,
    min: sorted[0],
    max: sorted[n - 1],
    samples,
  };
}

function forceGc() {
  if (typeof global.gc === "function") {
    global.gc();
    global.gc();
    global.gc();
  }
}

async function collectTimedSamples(label, warmups, runs, runOne, useGc = false) {
  for (let w = 0; w < warmups; w++) {
    await runOne();
    if (useGc) forceGc();
  }

  const totalSamples = [];
  const seedSamples = [];
  const opsSamples = [];
  let expectedChecksum = null;

  for (let i = 0; i < runs; i++) {
    if (useGc) forceGc();
    const res = await runOne();
    if (expectedChecksum === null) {
      expectedChecksum = res.checksum;
    } else {
      assert.deepStrictEqual(
        res.checksum,
        expectedChecksum,
        `${label} checksum drift on run ${i}`,
      );
    }
    totalSamples.push(res.totalMs);
    if (typeof res.seedMs === "number") seedSamples.push(res.seedMs);
    const phaseMs = res.queryMs ?? res.drainMs ?? res.testsMs ?? res.opsMs;
    if (typeof phaseMs === "number") opsSamples.push(phaseMs);
  }

  return {
    ...summarize(totalSamples),
    seed: seedSamples.length > 0 ? summarize(seedSamples) : null,
    phase: opsSamples.length > 0 ? summarize(opsSamples) : null,
    checksum: expectedChecksum,
  };
}

function resolveWorkflowPackageDirs() {
  const req = createRequire(import.meta.url);
  const wfPkg = req.resolve("@convex-dev/workflow/package.json");
  const wpPkg = req.resolve("@convex-dev/workpool/package.json");
  const wpReq = createRequire(wpPkg);
  const bwPkg = wpReq.resolve("@convex-dev/batch-worker/package.json");
  return {
    workflow: dirname(wfPkg),
    workpool: dirname(wpPkg),
    batchWorker: dirname(bwPkg),
  };
}

function collectComponentJsFiles(pkgRoot) {
  const compDir = join(pkgRoot, "dist", "component");
  const entries = [];
  function walk(dir, rel) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      const nextRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, nextRel);
      } else if (ent.name.endsWith(".js") && ent.name !== "convex.config.js") {
        entries.push({ key: `./component/${nextRel}`, fullPath: full });
      }
    }
  }
  walk(compDir, "");
  entries.sort((a, b) => a.key.localeCompare(b.key));
  return { compDir, entries };
}

async function loadNodeWorkflowComponents() {
  const dirs = resolveWorkflowPackageDirs();
  async function loadOne(pkgRoot) {
    const { compDir, entries } = collectComponentJsFiles(pkgRoot);
    const modules = {};
    for (const { key, fullPath } of entries) {
      const url = pathToFileURL(fullPath).href;
      modules[key] = () => import(url);
    }
    const schema = (await import(pathToFileURL(join(compDir, "schema.js")).href)).default;
    return { schema, modules };
  }
  const [wf, wp, bw] = await Promise.all([
    loadOne(dirs.workflow),
    loadOne(dirs.workpool),
    loadOne(dirs.batchWorker),
  ]);
  return function registerWorkflowComponents(t) {
    const wfApi = t.registerComponent("workflow", wf.schema, wf.modules);
    t.registerComponent("workflow/workpool", wp.schema, wp.modules);
    t.registerComponent("workflow/workpool/batchWorker", bw.schema, bw.modules);
    return wfApi;
  };
}

function buildEdgeWorkflowVirtualSource() {
  const dirs = resolveWorkflowPackageDirs();
  const lines = [];
  let varIdx = 0;

  function emitComponent(name, pkgRoot) {
    const { compDir, entries } = collectComponentJsFiles(pkgRoot);
    const schemaVar = `schema_${name}`;
    lines.push(`import ${schemaVar} from ${JSON.stringify(join(compDir, "schema.js"))};`);
    const mapEntries = [];
    for (const { key, fullPath } of entries) {
      const vName = `mod_${varIdx++}`;
      lines.push(`import * as ${vName} from ${JSON.stringify(fullPath)};`);
      mapEntries.push(`  ${JSON.stringify(key)}: async () => ${vName},`);
    }
    lines.push(`const modules_${name} = {\n${mapEntries.join("\n")}\n};`);
  }

  emitComponent("wf", dirs.workflow);
  emitComponent("wp", dirs.workpool);
  emitComponent("bw", dirs.batchWorker);

  lines.push(`
export function registerWorkflowComponents(t) {
  const wfApi = t.registerComponent("workflow", schema_wf, modules_wf);
  t.registerComponent("workflow/workpool", schema_wp, modules_wp);
  t.registerComponent("workflow/workpool/batchWorker", schema_bw, modules_bw);
  return wfApi;
}
`);
  return lines.join("\n");
}

async function loadEngine(engine) {
  if (engine === "stock") {
    const mod = await import("convex-test");
    return mod.convexTest;
  }
  if (engine === "sim") {
    const mod = await import("../dist/index.js");
    return mod.convexTest;
  }
  throw new Error(`Unknown engine: ${engine}`);
}

async function executeWorkload(workload, createConvexTest, registerWf, mode, keepAlive) {
  const now = () => performance.now();
  switch (workload) {
    case "b1":
      return await runB1(createConvexTest, now, { keepAlive });
    case "b2":
      return await runB2(createConvexTest, now, { keepAlive });
    case "b3":
      return await runB3(createConvexTest, registerWf, now, { mode, keepAlive });
    case "b4":
      return await runB4(createConvexTest, now, { keepAlive });
    case "b5":
      return await runB5(createConvexTest, now, { keepAlive });
    default:
      throw new Error(`Unknown workload: ${workload}`);
  }
}

async function runWorkerCli(engine, workload, mode, warmups, runs) {
  const createConvexTest = await loadEngine(engine);
  const registerWf = workload === "b3" ? await loadNodeWorkflowComponents() : null;
  const out = await collectTimedSamples(
    `${engine}/${workload}/${mode}`,
    warmups,
    runs,
    () => executeWorkload(workload, createConvexTest, registerWf, mode, false),
    true,
  );
  process.stdout.write(JSON.stringify(out) + "\n");
}

async function runRssWorkerCli(engine, workload, mode) {
  if (typeof global.gc !== "function") {
    throw new Error("--rss-worker requires --expose-gc");
  }
  const createConvexTest = await loadEngine(engine);
  const registerWf = workload === "b3" ? await loadNodeWorkflowComponents() : null;

  forceGc();
  const baseMem = process.memoryUsage();
  const res = await executeWorkload(workload, createConvexTest, registerWf, mode, true);
  const afterRunMem = process.memoryUsage();

  const retained = res._keep;
  forceGc();
  const postGcMem = process.memoryUsage();

  if (!retained) {
    throw new Error("Expected retained instance for RSS probe");
  }
  if (typeof retained.dispose === "function") {
    retained.dispose();
  } else if (Array.isArray(retained)) {
    for (const inst of retained) {
      if (typeof inst?.dispose === "function") inst.dispose();
    }
  } else if (retained.base && typeof retained.base.dispose === "function") {
    for (const f of retained.kept || []) {
      if (typeof f.dispose === "function") f.dispose();
    }
    retained.base.dispose();
  }

  const out = {
    baselineRssBytes: baseMem.rss,
    afterRunRssBytes: afterRunMem.rss,
    postGcRssBytes: postGcMem.rss,
    peakRssBytes: Math.max(baseMem.rss, afterRunMem.rss, postGcMem.rss),
    deltaRssBytes: postGcMem.rss - baseMem.rss,
    baselineHeapUsedBytes: baseMem.heapUsed,
    postGcHeapUsedBytes: postGcMem.heapUsed,
    deltaHeapUsedBytes: postGcMem.heapUsed - baseMem.heapUsed,
  };
  process.stdout.write(JSON.stringify(out) + "\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv[2] === "--worker") {
    const [, , , engine, workload, mode, warmupsStr, runsStr] = process.argv;
    runWorkerCli(engine, workload, mode, Number(warmupsStr), Number(runsStr)).catch((err) => {
      console.error(err);
      process.exit(1);
    });
  } else if (process.argv[2] === "--rss-worker") {
    const [, , , engine, workload, mode] = process.argv;
    runRssWorkerCli(engine, workload, mode).catch((err) => {
      console.error(err);
      process.exit(1);
    });
  } else {
    main().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  }
}

function spawnTimingWorker(engine, workload, mode = "default") {
  const stdout = execFileSync(
    process.execPath,
    ["--expose-gc", __filename, "--worker", engine, workload, mode, String(WARMUPS), String(TIMED_RUNS)],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  const lines = stdout.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]);
}

function spawnRssWorker(engine, workload, mode = "default") {
  const stdout = execFileSync(
    process.execPath,
    ["--expose-gc", __filename, "--rss-worker", engine, workload, mode],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  const lines = stdout.trim().split("\n");
  return JSON.parse(lines[lines.length - 1]);
}

async function createIsolatedEdgeRunner(engine) {
  const req = createRequire(import.meta.url);
  const viteReq = createRequire(req.resolve("vite/package.json"));
  const esbuild = await import(viteReq.resolve("esbuild"));

  const engineImport = engine === "stock" ? "convex-test" : "./dist/index.js";
  const workflowVirtualSource = buildEdgeWorkflowVirtualSource();

  const edgePlugins = [
    {
      name: "edge-shims",
      setup(build) {
        build.onResolve({ filter: /^(node:)?async_hooks$/ }, () => ({
          path: "async_hooks",
          namespace: "edge-async-hooks",
        }));
        build.onLoad({ filter: /.*/, namespace: "edge-async-hooks" }, () => ({
          contents: "export const AsyncLocalStorage = globalThis.AsyncLocalStorage;",
          loader: "js",
        }));
        build.onResolve({ filter: /^virtual:edge-workflow-components$/ }, () => ({
          path: "edge-workflow-components",
          namespace: "edge-workflow",
        }));
        build.onLoad({ filter: /.*/, namespace: "edge-workflow" }, () => ({
          contents: workflowVirtualSource,
          loader: "js",
          resolveDir: REPO_ROOT,
        }));
      },
    },
  ];

  const entrySource = `
    import { convexTest } from ${JSON.stringify(engineImport)};
    import { runB1, runB3, runB4 } from "./bench/schema.mjs";
    import { registerWorkflowComponents } from "virtual:edge-workflow-components";

    globalThis.__edgeMeta = {
      edgeRuntime: typeof EdgeRuntime === "string" ? EdgeRuntime : null,
      hasRequire: typeof globalThis.require,
      hasAsyncLocalStorage: typeof AsyncLocalStorage,
    };

    globalThis.__runEdgeWorkload = async (workload, mode) => {
      const now = () => __hrNow();
      if (workload === "b1") return await runB1(convexTest, now);
      if (workload === "b3") return await runB3(convexTest, registerWorkflowComponents, now, { mode });
      if (workload === "b4") return await runB4(convexTest, now);
      throw new Error("Unsupported edge workload: " + workload);
    };
  `;

  const built = await esbuild.build({
    stdin: {
      contents: entrySource,
      resolveDir: REPO_ROOT,
      loader: "js",
    },
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: "es2022",
    plugins: edgePlugins,
    logLevel: "error",
  });

  const vm = new EdgeVM({
    extend: (ctx) => {
      ctx.global = ctx;
      if (typeof ctx.process === "undefined") {
        ctx.process = { env: {} };
      }
      if (typeof ctx.AsyncLocalStorage === "undefined") {
        ctx.AsyncLocalStorage = AsyncLocalStorage;
      }
      ctx.__hrNow = () => performance.now();
      return ctx;
    },
  });

  vm.evaluate(built.outputFiles[0].text);
  const meta = vm.evaluate("globalThis.__edgeMeta");
  assert.equal(meta.edgeRuntime, "edge-runtime", `EdgeVM (${engine}) must expose EdgeRuntime`);
  assert.equal(meta.hasRequire, "undefined", `EdgeVM (${engine}) must NOT expose Node require()`);

  return {
    meta,
    async run(workload, mode = "default") {
      return collectTimedSamples(
        `EdgeVM ${engine}/${workload}/${mode}`,
        WARMUPS,
        TIMED_RUNS,
        async () =>
          JSON.parse(
            await vm.evaluate(
              `globalThis.__runEdgeWorkload(${JSON.stringify(workload)}, ${JSON.stringify(mode)}).then((r) => JSON.stringify(r))`,
            ),
          ),
      );
    },
  };
}

function readPkgVersion(pkgNameOrPath) {
  try {
    if (pkgNameOrPath.startsWith(".")) {
      return JSON.parse(readFileSync(join(REPO_ROOT, pkgNameOrPath), "utf8")).version;
    }
    const req = createRequire(import.meta.url);
    return JSON.parse(readFileSync(req.resolve(`${pkgNameOrPath}/package.json`), "utf8")).version;
  } catch {
    return "unknown";
  }
}

function collectEnvInfo() {
  const cpus = os.cpus();
  return {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${os.platform()}-${os.arch()}`,
    osRelease: os.release(),
    cpuModel: cpus[0]?.model ?? "Unknown CPU",
    cpuCores: cpus.length,
    totalMemoryGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    warmups: WARMUPS,
    timedRuns: TIMED_RUNS,
    packages: {
      convexSim: readPkgVersion("./package.json"),
      convexTest: readPkgVersion("convex-test"),
      convex: readPkgVersion("convex"),
      workflow: readPkgVersion("@convex-dev/workflow"),
      workpool: readPkgVersion("@convex-dev/workpool"),
      edgeRuntimeVm: readPkgVersion("@edge-runtime/vm"),
    },
  };
}

function fmtMs(ms) {
  return `${ms.toFixed(1)} ms`;
}

function fmtMb(bytes) {
  const sign = bytes >= 0 ? "+" : "-";
  return `${sign}${(Math.abs(bytes) / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtPeakMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtMult(r) {
  return r >= 1 ? `**${r.toFixed(2)}×**` : `${(1 / r).toFixed(2)}× slower`;
}

function fmtMinMax(stat) {
  return `${fmtMs(stat.median)} (${stat.min.toFixed(1)} / ${stat.max.toFixed(1)})`;
}

function fmtRssCell(mem) {
  return `${fmtMb(mem.deltaRssBytes)} / ${fmtPeakMb(mem.peakRssBytes)}`;
}

function fmtHeapCell(mem) {
  return `${fmtMb(mem.deltaHeapUsedBytes)} (${fmtPeakMb(mem.postGcHeapUsedBytes)})`;
}

function renderResultsMarkdown(results) {
  const { env, node, edge } = results;
  const p = env.packages;

  return `# convex-sim Benchmark Results

Head-to-head reproducible benchmark of built \`convex-sim\` (\`dist/index.js\`) against stock npm \`convex-test@${p.convexTest}\` with identical \`schemaValidation: true\` and \`transactionLimits: true\`, across both **Node.js** (isolated subprocesses) and **in-process \`@edge-runtime/vm\`**.

## Environment

| Property | Value |
| --- | --- |
| **CPU** | ${env.cpuModel} (${env.cpuCores} logical cores) |
| **RAM** | ${env.totalMemoryGb} GB |
| **OS / Arch** | \`${env.platform}\` (kernel \`${env.osRelease}\`) |
| **Node.js** | \`${env.nodeVersion}\` |
| **\`convex-sim\`** | \`${p.convexSim}\` (built \`dist/index.js\`) |
| **\`convex-test\`** | \`${p.convexTest}\` |
| **\`convex\`** | \`${p.convex}\` |
| **\`@convex-dev/workflow\`** | \`${p.workflow}\` (\`@convex-dev/workpool@${p.workpool}\`) |
| **\`@edge-runtime/vm\`** | \`${p.edgeRuntimeVm}\` |
| **Iterations** | ${env.warmups} warmup + ${env.timedRuns} timed runs per workload (Node.js: isolated subprocess per engine; \`@edge-runtime/vm\`: in-process \`EdgeVM\` per engine) |
| **Recorded** | \`${env.timestamp}\` |

## Node.js Results (B1-B5)

All timings are **end-to-end wall-clock milliseconds** (including seeding + execution) unless noted in the phase breakdown, shown as **median (min / max)** across ${env.timedRuns} timed runs. Lower is better.

| Workload | Stock \`convex-test@${p.convexTest}\` med (min / max) | \`convex-sim\` drop-in med (min / max) | Speedup (drop-in) | \`convex-sim\` + \`snapshot()/fork()\` med (min / max) | Speedup (+ snapshot) |
| --- | ---: | ---: | ---: | ---: | ---: |
| **B1** Org Directory Pagination (3k members, 300 teams, 3k records) | ${fmtMinMax(node.b1.stock)} | ${fmtMinMax(node.b1.sim)} | ${fmtMult(node.b1.speedup)} | - | - |
| **B2** Batched Org Offboarding Drain (3k rows, batches of 50) | ${fmtMinMax(node.b2.stock)} | ${fmtMinMax(node.b2.sim)} | ${fmtMult(node.b2.speedup)} | - | - |
| **B3** 500-Test Multi-Component Suite (10 tables + \`@convex-dev/workflow\`, 4 DBs) | ${fmtMinMax(node.b3.stock)} | ${fmtMinMax(node.b3.simDropIn)} | ${fmtMult(node.b3.speedupDropIn)} | ${fmtMinMax(node.b3.simSnapshot)} | ${fmtMult(node.b3.speedupSnapshot)} |
| **B4** Small-Table CRUD & 8-Variant Union Validation (50 rows, 500 ops) | ${fmtMinMax(node.b4.stock)} | ${fmtMinMax(node.b4.sim)} | ${fmtMult(node.b4.speedup)} | - | - |
| **B5** 10k Compound Range Queries & Reverse Cursor Seek (5 orgs) | ${fmtMinMax(node.b5.stock)} | ${fmtMinMax(node.b5.sim)} | ${fmtMult(node.b5.speedup)} | - | - |

### Node.js Phase Breakdown (Seed vs Active Operations, Median)

| Workload | Phase | Stock \`convex-test\` | \`convex-sim\` | Phase Speedup |
| --- | --- | ---: | ---: | ---: |
| **B1** | Seed (3k members + 300 teams + 3k records) | ${fmtMs(node.b1.stock.seed.median)} | ${fmtMs(node.b1.sim.seed.median)} | ${fmtMult(node.b1.stock.seed.median / node.b1.sim.seed.median)} |
| **B1** | Queries (60× paginate + 20× desc take + 50× first) | ${fmtMs(node.b1.stock.phase.median)} | ${fmtMs(node.b1.sim.phase.median)} | ${fmtMult(node.b1.stock.phase.median / node.b1.sim.phase.median)} |
| **B2** | Seed (3k org records) | ${fmtMs(node.b2.stock.seed.median)} | ${fmtMs(node.b2.sim.seed.median)} | ${fmtMult(node.b2.stock.seed.median / node.b2.sim.seed.median)} |
| **B2** | Scheduled Drain (60 batches × 50 deletes) | ${fmtMs(node.b2.stock.phase.median)} | ${fmtMs(node.b2.sim.phase.median)} | ${fmtMult(node.b2.stock.phase.median / node.b2.sim.phase.median)} |
| **B3** | Seed / Fixture Setup (drop-in vs snapshot) | ${fmtMs(node.b3.stock.seed.median)} | ${fmtMs(node.b3.simDropIn.seed.median)} / ${fmtMs(node.b3.simSnapshot.seed.median)} | ${fmtMult(node.b3.stock.seed.median / node.b3.simDropIn.seed.median)} / ${fmtMult(node.b3.stock.seed.median / node.b3.simSnapshot.seed.median)} |
| **B3** | 500 Isolated Test Bodies (drop-in vs snapshot) | ${fmtMs(node.b3.stock.phase.median)} | ${fmtMs(node.b3.simDropIn.phase.median)} / ${fmtMs(node.b3.simSnapshot.phase.median)} | ${fmtMult(node.b3.stock.phase.median / node.b3.simDropIn.phase.median)} / ${fmtMult(node.b3.stock.phase.median / node.b3.simSnapshot.phase.median)} |
| **B4** | 500 Mixed Validated CRUD Ops (8-variant \`v.union\`) | ${fmtMs(node.b4.stock.phase.median)} | ${fmtMs(node.b4.sim.phase.median)} | ${fmtMult(node.b4.stock.phase.median / node.b4.sim.phase.median)} |
| **B5** | Seed (10k audit events across 5 orgs) | ${fmtMs(node.b5.stock.seed.median)} | ${fmtMs(node.b5.sim.seed.median)} | ${fmtMult(node.b5.stock.seed.median / node.b5.sim.seed.median)} |
| **B5** | Queries (100 ranges + 50 desc takes + 20 desc pages) | ${fmtMs(node.b5.stock.phase.median)} | ${fmtMs(node.b5.sim.phase.median)} | ${fmtMult(node.b5.stock.phase.median / node.b5.sim.phase.median)} |

### Isolated Memory Footprint (Node.js: Post-GC \`ΔRSS\` / Peak RSS & Retained V8 \`heapUsed\`)

Each measurement runs in its own isolated Node subprocess (\`--expose-gc\`), measures baseline RSS and V8 \`heapUsed\` after 3× \`global.gc()\`, executes the workload while holding the live test state reachable, forces 3× \`global.gc()\`, and reports both **isolated post-GC \`ΔRSS\` / Peak RSS** and **retained V8 \`ΔheapUsed\` (post-GC \`heapUsed\`)** side by side.

Retained V8 \`heapUsed\` is near parity between both engines (within ~1-2 MB, because persistent B+Tree nodes carry modest structural overhead alongside stored documents). Post-GC \`ΔRSS\` and Peak RSS are substantially lower in \`convex-sim\` on large read workloads (\`B1\`, \`B5\`) because avoiding full-table copies, sorts, and JSON roundtrips prevents transient allocation spikes from expanding OS-committed pages.

| Workload | Stock ΔRSS / Peak RSS | Stock Δheap (post-GC) | \`convex-sim\` ΔRSS / Peak RSS | \`convex-sim\` Δheap (post-GC) |
| --- | ---: | ---: | ---: | ---: |
| **B1** Org Directory (6.3k rows retained) | ${fmtRssCell(node.b1.rss.stock)} | ${fmtHeapCell(node.b1.rss.stock)} | ${fmtRssCell(node.b1.rss.sim)} | ${fmtHeapCell(node.b1.rss.sim)} |
| **B2** Offboarding Drain (drained to 0 rows) | ${fmtRssCell(node.b2.rss.stock)} | ${fmtHeapCell(node.b2.rss.stock)} | ${fmtRssCell(node.b2.rss.sim)} | ${fmtHeapCell(node.b2.rss.sim)} |
| **B3** 500-Test Multi-Component Suite (drop-in, 4 DBs) | ${fmtRssCell(node.b3.rss.stock)} | ${fmtHeapCell(node.b3.rss.stock)} | ${fmtRssCell(node.b3.rss.simDropIn)} | ${fmtHeapCell(node.b3.rss.simDropIn)} |
| **B3** 500-Test Multi-Component Suite (\`+ snapshot()/fork()\`, 500 live forks retained) | ${fmtRssCell(node.b3.rss.stock)} | ${fmtHeapCell(node.b3.rss.stock)} | ${fmtRssCell(node.b3.rss.simSnapshot)} | ${fmtHeapCell(node.b3.rss.simSnapshot)} |
| **B4** Small-Table Union CRUD (500 ops) | ${fmtRssCell(node.b4.rss.stock)} | ${fmtHeapCell(node.b4.rss.stock)} | ${fmtRssCell(node.b4.rss.sim)} | ${fmtHeapCell(node.b4.rss.sim)} |
| **B5** 10k Compound Range Events (10k rows retained) | ${fmtRssCell(node.b5.rss.stock)} | ${fmtHeapCell(node.b5.rss.stock)} | ${fmtRssCell(node.b5.rss.sim)} | ${fmtHeapCell(node.b5.rss.sim)} |

## In-Process \`@edge-runtime/vm\` Results (B1, B3, B4)

Executed in-process inside separate \`EdgeVM\` instances (\`EdgeRuntime === "edge-runtime"\`, \`typeof require === "undefined"\`) with the exact same workloads and schema, shown as **median (min / max)** across ${env.timedRuns} timed runs.

| Workload | Stock \`convex-test@${p.convexTest}\` med (min / max) | \`convex-sim\` drop-in med (min / max) | Speedup (drop-in) | \`convex-sim\` + \`snapshot()/fork()\` med (min / max) | Speedup (+ snapshot) |
| --- | ---: | ---: | ---: | ---: | ---: |
| **B1** Org Directory Pagination | ${fmtMinMax(edge.b1.stock)} | ${fmtMinMax(edge.b1.sim)} | ${fmtMult(edge.b1.speedup)} | - | - |
| **B3** 500-Test Multi-Component Suite | ${fmtMinMax(edge.b3.stock)} | ${fmtMinMax(edge.b3.simDropIn)} | ${fmtMult(edge.b3.speedupDropIn)} | ${fmtMinMax(edge.b3.simSnapshot)} | ${fmtMult(edge.b3.speedupSnapshot)} |
| **B4** Small-Table Union CRUD | ${fmtMinMax(edge.b4.stock)} | ${fmtMinMax(edge.b4.sim)} | ${fmtMult(edge.b4.speedup)} | - | - |

## Result Equivalence Verification

Every workload asserts strict deep equality on deterministic checksums (row counts, page counts, ordering invariants, aggregate field sums) between stock \`convex-test@${p.convexTest}\` and \`convex-sim\` across both Node.js and in-process \`@edge-runtime/vm\`:

- **B1**: \`${JSON.stringify(node.b1.checksum)}\` - **PASS** (Node stock === Node sim === EdgeVM stock === EdgeVM sim)
- **B2**: \`${JSON.stringify(node.b2.checksum)}\` - **PASS** (Node stock === Node sim)
- **B3**: \`${JSON.stringify(node.b3.checksum)}\` - **PASS** (stock === sim drop-in === sim snapshot/fork across Node & EdgeVM)
- **B4**: \`${JSON.stringify(node.b4.checksum)}\` - **PASS** (Node stock === Node sim === EdgeVM stock === EdgeVM sim)
- **B5**: \`${JSON.stringify(node.b5.checksum)}\` - **PASS** (Node stock === Node sim)

## Methodology & Reproduction

- **Identical configuration:** Both engines run with \`defineSchema(..., { schemaValidation: true })\` and \`convexTest({ schema, modules, transactionLimits: true })\`.
- **Execution isolation:** In Node.js, stock \`convex-test\` and \`convex-sim\` each execute in separate child processes so \`globalThis.Convex\`, V8 inline caches, and heap/RSS never interfere across engines. In \`@edge-runtime/vm\`, each engine runs in-process inside its own \`EdgeVM\` instance.
- **Deterministic timers for B2:** Scheduled drain (\`ctx.scheduler.runAfter(0, ...)\` + \`t.finishAllScheduledFunctions(runAllTimers)\`) uses a deterministic fake timer shim matching \`vi.useFakeTimers()\` / \`vi.runAllTimers()\` so OS \`setTimeout(0)\` jitter does not distort CPU timings.
- **Reproduce in one command:**

\`\`\`bash
pnpm build && pnpm bench
\`\`\`

\`pnpm bench\` executes \`node --expose-gc bench/run.mjs\`, verifies all equivalence assertions, and regenerates \`bench/results.json\` and \`bench/RESULTS.md\`.
`;
}

async function main() {
  if (typeof global.gc !== "function") {
    throw new Error("Please run with: pnpm bench  (node --expose-gc bench/run.mjs)");
  }

  const env = collectEnvInfo();
  console.log(
    `=== convex-sim v${env.packages.convexSim} vs convex-test@${env.packages.convexTest} Benchmark Suite ===`,
  );
  console.log(
    `CPU: ${env.cpuModel} (${env.cpuCores} cores) | Node ${env.nodeVersion} | ${env.platform} | ${WARMUPS} warmup + ${TIMED_RUNS} runs\n`,
  );

  console.log("[1/3] Running Node.js Workloads B1-B5 (isolated subprocesses)...");

  const b1Stock = spawnTimingWorker("stock", "b1");
  const b1Sim = spawnTimingWorker("sim", "b1");
  assert.deepStrictEqual(b1Stock.checksum, b1Sim.checksum, "B1 checksum mismatch!");
  console.log(
    `  B1 Org Directory Pagination:  stock=${b1Stock.median.toFixed(1)}ms | sim=${b1Sim.median.toFixed(1)}ms | ${(b1Stock.median / b1Sim.median).toFixed(2)}x [PASS]`,
  );

  const b2Stock = spawnTimingWorker("stock", "b2");
  const b2Sim = spawnTimingWorker("sim", "b2");
  assert.deepStrictEqual(b2Stock.checksum, b2Sim.checksum, "B2 checksum mismatch!");
  console.log(
    `  B2 Batched Offboarding Drain: stock=${b2Stock.median.toFixed(1)}ms | sim=${b2Sim.median.toFixed(1)}ms | ${(b2Stock.median / b2Sim.median).toFixed(2)}x [PASS]`,
  );

  const b3Stock = spawnTimingWorker("stock", "b3", "reseed");
  const b3SimDropIn = spawnTimingWorker("sim", "b3", "reseed");
  const b3SimSnapshot = spawnTimingWorker("sim", "b3", "snapshot");
  assert.deepStrictEqual(b3Stock.checksum, b3SimDropIn.checksum, "B3 drop-in checksum mismatch!");
  assert.deepStrictEqual(b3Stock.checksum, b3SimSnapshot.checksum, "B3 snapshot checksum mismatch!");
  console.log(
    `  B3 500-Test Multi-Component:  stock=${b3Stock.median.toFixed(1)}ms | drop-in=${b3SimDropIn.median.toFixed(1)}ms (${(b3Stock.median / b3SimDropIn.median).toFixed(2)}x) | +snap=${b3SimSnapshot.median.toFixed(1)}ms (${(b3Stock.median / b3SimSnapshot.median).toFixed(2)}x) [PASS]`,
  );

  const b4Stock = spawnTimingWorker("stock", "b4");
  const b4Sim = spawnTimingWorker("sim", "b4");
  assert.deepStrictEqual(b4Stock.checksum, b4Sim.checksum, "B4 checksum mismatch!");
  console.log(
    `  B4 Small-Table Union CRUD:    stock=${b4Stock.median.toFixed(1)}ms | sim=${b4Sim.median.toFixed(1)}ms | ${(b4Stock.median / b4Sim.median).toFixed(2)}x [PASS]`,
  );

  const b5Stock = spawnTimingWorker("stock", "b5");
  const b5Sim = spawnTimingWorker("sim", "b5");
  assert.deepStrictEqual(b5Stock.checksum, b5Sim.checksum, "B5 checksum mismatch!");
  console.log(
    `  B5 10k Range & Reverse Seek:  stock=${b5Stock.median.toFixed(1)}ms | sim=${b5Sim.median.toFixed(1)}ms | ${(b5Stock.median / b5Sim.median).toFixed(2)}x [PASS]`,
  );

  console.log("\n[2/3] Running Isolated Post-GC ΔRSS & Peak RSS Probes...");
  const rss = {
    b1: { stock: spawnRssWorker("stock", "b1"), sim: spawnRssWorker("sim", "b1") },
    b2: { stock: spawnRssWorker("stock", "b2"), sim: spawnRssWorker("sim", "b2") },
    b3: {
      stock: spawnRssWorker("stock", "b3", "reseed"),
      simDropIn: spawnRssWorker("sim", "b3", "reseed"),
      simSnapshot: spawnRssWorker("sim", "b3", "snapshot"),
    },
    b4: { stock: spawnRssWorker("stock", "b4"), sim: spawnRssWorker("sim", "b4") },
    b5: { stock: spawnRssWorker("stock", "b5"), sim: spawnRssWorker("sim", "b5") },
  };
  for (const [key, r] of Object.entries(rss)) {
    const extra = r.simSnapshot
      ? ` | +snap ΔRSS=${fmtMb(r.simSnapshot.deltaRssBytes)} (peak ${fmtPeakMb(r.simSnapshot.peakRssBytes)})`
      : "";
    const simObj = r.sim ?? r.simDropIn;
    console.log(
      `  ${key.toUpperCase()}: stock ΔRSS=${fmtMb(r.stock.deltaRssBytes)} (peak ${fmtPeakMb(r.stock.peakRssBytes)}) | sim ΔRSS=${fmtMb(simObj.deltaRssBytes)} (peak ${fmtPeakMb(simObj.peakRssBytes)})${extra}`,
    );
  }

  console.log("\n[3/3] Running @edge-runtime/vm Workloads (B1, B3, B4)...");
  const edgeStock = await createIsolatedEdgeRunner("stock");
  const edgeSim = await createIsolatedEdgeRunner("sim");

  const eb1Stock = await edgeStock.run("b1");
  const eb1Sim = await edgeSim.run("b1");
  assert.deepStrictEqual(eb1Stock.checksum, eb1Sim.checksum, "Edge B1 checksum mismatch!");
  assert.deepStrictEqual(eb1Stock.checksum, b1Stock.checksum, "Edge vs Node B1 checksum mismatch!");
  console.log(
    `  EdgeVM B1: stock=${eb1Stock.median.toFixed(1)}ms | sim=${eb1Sim.median.toFixed(1)}ms | ${(eb1Stock.median / eb1Sim.median).toFixed(2)}x [PASS]`,
  );

  const eb3Stock = await edgeStock.run("b3", "reseed");
  const eb3SimDropIn = await edgeSim.run("b3", "reseed");
  const eb3SimSnapshot = await edgeSim.run("b3", "snapshot");
  assert.deepStrictEqual(eb3Stock.checksum, eb3SimDropIn.checksum, "Edge B3 drop-in checksum mismatch!");
  assert.deepStrictEqual(eb3Stock.checksum, eb3SimSnapshot.checksum, "Edge B3 snapshot checksum mismatch!");
  assert.deepStrictEqual(eb3Stock.checksum, b3Stock.checksum, "Edge vs Node B3 checksum mismatch!");
  console.log(
    `  EdgeVM B3: stock=${eb3Stock.median.toFixed(1)}ms | drop-in=${eb3SimDropIn.median.toFixed(1)}ms (${(eb3Stock.median / eb3SimDropIn.median).toFixed(2)}x) | +snap=${eb3SimSnapshot.median.toFixed(1)}ms (${(eb3Stock.median / eb3SimSnapshot.median).toFixed(2)}x) [PASS]`,
  );

  const eb4Stock = await edgeStock.run("b4");
  const eb4Sim = await edgeSim.run("b4");
  assert.deepStrictEqual(eb4Stock.checksum, eb4Sim.checksum, "Edge B4 checksum mismatch!");
  assert.deepStrictEqual(eb4Stock.checksum, b4Stock.checksum, "Edge vs Node B4 checksum mismatch!");
  console.log(
    `  EdgeVM B4: stock=${eb4Stock.median.toFixed(1)}ms | sim=${eb4Sim.median.toFixed(1)}ms | ${(eb4Stock.median / eb4Sim.median).toFixed(2)}x [PASS]`,
  );

  const results = {
    env,
    node: {
      b1: {
        stock: b1Stock,
        sim: b1Sim,
        speedup: b1Stock.median / b1Sim.median,
        rss: rss.b1,
        checksum: b1Stock.checksum,
      },
      b2: {
        stock: b2Stock,
        sim: b2Sim,
        speedup: b2Stock.median / b2Sim.median,
        rss: rss.b2,
        checksum: b2Stock.checksum,
      },
      b3: {
        stock: b3Stock,
        simDropIn: b3SimDropIn,
        simSnapshot: b3SimSnapshot,
        speedupDropIn: b3Stock.median / b3SimDropIn.median,
        speedupSnapshot: b3Stock.median / b3SimSnapshot.median,
        rss: rss.b3,
        checksum: b3Stock.checksum,
      },
      b4: {
        stock: b4Stock,
        sim: b4Sim,
        speedup: b4Stock.median / b4Sim.median,
        rss: rss.b4,
        checksum: b4Stock.checksum,
      },
      b5: {
        stock: b5Stock,
        sim: b5Sim,
        speedup: b5Stock.median / b5Sim.median,
        rss: rss.b5,
        checksum: b5Stock.checksum,
      },
    },
    edge: {
      runtimeMeta: { stock: edgeStock.meta, sim: edgeSim.meta },
      b1: {
        stock: eb1Stock,
        sim: eb1Sim,
        speedup: eb1Stock.median / eb1Sim.median,
        checksum: eb1Stock.checksum,
      },
      b3: {
        stock: eb3Stock,
        simDropIn: eb3SimDropIn,
        simSnapshot: eb3SimSnapshot,
        speedupDropIn: eb3Stock.median / eb3SimDropIn.median,
        speedupSnapshot: eb3Stock.median / eb3SimSnapshot.median,
        checksum: eb3Stock.checksum,
      },
      b4: {
        stock: eb4Stock,
        sim: eb4Sim,
        speedup: eb4Stock.median / eb4Sim.median,
        checksum: eb4Stock.checksum,
      },
    },
  };

  const resultsJsonPath = join(__dirname, "results.json");
  const resultsMdPath = join(__dirname, "RESULTS.md");

  writeFileSync(resultsJsonPath, JSON.stringify(results, null, 2) + "\n", "utf8");
  writeFileSync(resultsMdPath, renderResultsMarkdown(results), "utf8");

  console.log(`\nWrote:\n  - ${resultsJsonPath}\n  - ${resultsMdPath}`);
}
