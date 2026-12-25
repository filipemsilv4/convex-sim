import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(__dirname);
const DEFAULT_RESULTS_PATH = join(__dirname, "oss-results.json");

const FALLBACK_MANIFEST = [
  {
    repo: "agent",
    github: "get-convex/agent",
    packageName: "@convex-dev/agent",
    sha: "f0eb948",
    fullSha: "f0eb948d35194b8fb7404799708b2caaad781188",
    pinnedConvexTestVersion: "0.0.75",
    testScript: "vitest run --typecheck",
    hasTypecheck: true,
    hotspotFile: "src/vercel/client/durable.test.ts",
  },
  {
    repo: "aggregate",
    github: "get-convex/aggregate",
    packageName: "@convex-dev/aggregate",
    sha: "fcf1832",
    fullSha: "fcf18321d060f74eae15cc132809240d50b44bbf",
    pinnedConvexTestVersion: "0.0.76",
    testScript: "vitest run --typecheck",
    hasTypecheck: true,
    hotspotFile: "src/component/worker.test.ts",
  },
  {
    repo: "rag",
    github: "get-convex/rag",
    packageName: "@convex-dev/rag",
    sha: "9262dbc",
    fullSha: "9262dbc0a9218d8ac1fce28dafcf15a359fae5e0",
    pinnedConvexTestVersion: "0.0.76",
    testScript: "vitest run --typecheck",
    hasTypecheck: true,
    hotspotFile: "src/client/index.test.ts",
  },
  {
    repo: "better-auth",
    github: "get-convex/better-auth",
    packageName: "@convex-dev/better-auth",
    sha: "e6bbde4",
    fullSha: "e6bbde4ee1498c298799976919d9efbf1a09e723",
    pinnedConvexTestVersion: "0.0.76",
    testScript: "vitest run --typecheck",
    hasTypecheck: true,
    hotspotFile: "src/client/adapter.test.ts",
  },
  {
    repo: "workpool",
    github: "get-convex/workpool",
    packageName: "@convex-dev/workpool",
    sha: "e082377",
    fullSha: "e0823770a390ea74543ca310fa95eb64df591b17",
    pinnedConvexTestVersion: "0.0.75",
    testScript: "vitest run --typecheck",
    hasTypecheck: true,
    hotspotFile: "src/client/index.test.ts",
  },
  {
    repo: "workflow",
    github: "get-convex/workflow",
    packageName: "@convex-dev/workflow",
    sha: "c97c44b",
    fullSha: "c97c44b276c4c12b2033c5a8ef20fa6057282291",
    pinnedConvexTestVersion: "0.0.76",
    testScript: "vitest run --typecheck",
    hasTypecheck: true,
    hotspotFile: "src/component/workflow.test.ts",
  },
  {
    repo: "convex-helpers",
    github: "get-convex/convex-helpers",
    packageName: "convex-helpers",
    sha: "d7a2b73",
    fullSha: "d7a2b73d2c6c07eac7cbb0b101bc95a59917778b",
    pinnedConvexTestVersion: "0.0.54",
    testScript: "vitest run",
    hasTypecheck: false,
    hotspotFile: "packages/convex-helpers/server/stream.property.test.ts",
  },
  {
    repo: "rate-limiter",
    github: "get-convex/rate-limiter",
    packageName: "@convex-dev/rate-limiter",
    sha: "6a70fc5",
    fullSha: "6a70fc514afd76087ea3ebcf760edf477ac2229f",
    pinnedConvexTestVersion: "0.0.62",
    testScript: "vitest run --typecheck",
    hasTypecheck: true,
    hotspotFile: "src/component/worker.test.ts",
  },
];

function parseArgs(argv) {
  const opts = {
    repos: null,
    warmups: 1,
    runs: 3,
    keepTmp: false,
    dryRun: false,
    outPath: DEFAULT_RESULTS_PATH,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--repos") {
      const val = argv[++i];
      if (!val) throw new Error("--repos requires a comma-separated list");
      opts.repos = val
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith("--repos=")) {
      opts.repos = arg
        .slice("--repos=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === "--warmups") {
      opts.warmups = Number(argv[++i]);
    } else if (arg.startsWith("--warmups=")) {
      opts.warmups = Number(arg.slice("--warmups=".length));
    } else if (arg === "--runs") {
      opts.runs = Number(argv[++i]);
    } else if (arg.startsWith("--runs=")) {
      opts.runs = Number(arg.slice("--runs=".length));
    } else if (arg === "--out") {
      opts.outPath = resolve(argv[++i]);
    } else if (arg.startsWith("--out=")) {
      opts.outPath = resolve(arg.slice("--out=".length));
    } else if (arg === "--keep-tmp") {
      opts.keepTmp = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node bench/oss-bench.mjs [options]",
          "",
          "Options:",
          "  --repos <list>   Comma-separated repo filter (e.g. rag,aggregate)",
          "  --warmups <n>    Warmup runs per measurement (default: 1)",
          "  --runs <n>       Timed runs per measurement (default: 3)",
          "  --out <path>     Output JSON path (default: bench/oss-results.json)",
          "  --dry-run        Run benchmarks without writing results JSON",
          "  --keep-tmp       Preserve os.tmpdir()/convex-sim-oss-bench after exit",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!Number.isInteger(opts.warmups) || opts.warmups < 0) {
    throw new Error(`Invalid --warmups value: ${opts.warmups}`);
  }
  if (!Number.isInteger(opts.runs) || opts.runs < 1) {
    throw new Error(`Invalid --runs value: ${opts.runs}`);
  }
  return opts;
}

function loadManifest(resultsPath) {
  if (!existsSync(resultsPath)) {
    return { existing: null, specs: FALLBACK_MANIFEST };
  }
  const existing = JSON.parse(readFileSync(resultsPath, "utf8"));
  if (!Array.isArray(existing.repos) || existing.repos.length === 0) {
    return { existing, specs: FALLBACK_MANIFEST };
  }
  const specs = existing.repos.map((r) => ({
    repo: r.repo,
    github: r.github,
    packageName: r.packageName,
    sha: r.sha,
    fullSha: r.fullSha,
    pinnedConvexTestVersion: r.pinnedConvexTestVersion,
    testScript: r.testScript,
    hasTypecheck: Boolean(r.hasTypecheck),
    hotspotFile: r.hotspot.file,
  }));
  return { existing, specs };
}

function median(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const n = sorted.length;
  return n % 2 === 1 ? sorted[(n - 1) >> 1] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function stripAnsi(text) {
  return text.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "");
}

function parseVitestCounts(line) {
  const passed = Number(line.match(/(\d+)\s+passed/)?.[1] ?? 0);
  const failed = Number(line.match(/(\d+)\s+failed/)?.[1] ?? 0);
  const skipped = Number(line.match(/(\d+)\s+skipped/)?.[1] ?? 0);
  const total = Number(line.match(/\((\d+)\)/)?.[1] ?? passed + failed + skipped);
  return { passed, failed, skipped, total };
}

function parseTypeErrors(clean, exitCode, testFiles, tests, hasTypecheck) {
  const typeErrorsMatch = clean.match(/^\s*Type Errors\s+(\d+)\s+(?:errors?|failed)\b/m);
  const summaryTypeErrors = typeErrorsMatch ? Number(typeErrorsMatch[1]) : 0;

  if (!hasTypecheck) {
    return summaryTypeErrors;
  }

  const tsDiagMatches = clean.match(/\berror TS\d+:/g);
  const tsCodeHeadingMatches = clean.match(/^\s*TS\d{4,5}:/gm);
  const typeCheckErrorMatches = clean.match(/^\s*TypeCheckError:/gm);
  const errorsSummaryMatch = clean.match(/^\s*Errors\s+(\d+)\s+error/m);
  const unhandledErrors = errorsSummaryMatch ? Number(errorsSummaryMatch[1]) : 0;
  const diagCount = Math.max(
    tsDiagMatches ? tsDiagMatches.length : 0,
    tsCodeHeadingMatches ? tsCodeHeadingMatches.length : 0,
    typeCheckErrorMatches ? typeCheckErrorMatches.length : 0,
  );
  const hasTypecheckErrorBanner = /Typecheck Error/.test(clean);

  const detected = Math.max(
    summaryTypeErrors,
    diagCount,
    hasTypecheckErrorBanner ? Math.max(1, unhandledErrors) : unhandledErrors,
  );

  if (detected > 0) {
    return detected;
  }

  if (exitCode !== 0 && tests.failed === 0 && testFiles.failed === 0) {
    throw new Error(
      `Vitest --typecheck exited with code ${exitCode} and 0 runtime test failures, ` +
        `but type errors could not be parsed:\n${clean.slice(-2000)}`,
    );
  }
  return 0;
}

function parseVitestOutput(rawOutput, exitCode, { hasTypecheck = false } = {}) {
  const clean = stripAnsi(rawOutput);
  const testFilesMatch = clean.match(/Test Files\s+([^\n]+)/);
  const testsMatch = clean.match(/^\s*Tests\s+([^\n]+)/m);

  const testFiles = testFilesMatch
    ? parseVitestCounts(testFilesMatch[1])
    : { passed: 0, failed: 0, skipped: 0, total: 0 };
  const tests = testsMatch
    ? parseVitestCounts(testsMatch[1])
    : { passed: 0, failed: 0, skipped: 0, total: 0 };
  const typeErrors = parseTypeErrors(
    clean,
    exitCode,
    testFiles,
    tests,
    hasTypecheck,
  );

  return {
    exitCode,
    testFiles,
    tests,
    typeErrors,
  };
}

function extractTestsMsFromJsonReport(reportPath) {
  if (!existsSync(reportPath)) {
    throw new Error(`Vitest JSON report not found at ${reportPath}`);
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  if (!Array.isArray(report.testResults)) {
    throw new Error(
      `Vitest JSON report at ${reportPath} is missing a testResults array`,
    );
  }
  let fileSumMs = 0;
  let assertionSumMs = 0;
  let validFileCount = 0;
  let validAssertionCount = 0;

  for (const fileResult of report.testResults) {
    if (
      typeof fileResult.startTime === "number" &&
      typeof fileResult.endTime === "number" &&
      fileResult.startTime > 0 &&
      fileResult.endTime >= fileResult.startTime
    ) {
      fileSumMs += fileResult.endTime - fileResult.startTime;
      validFileCount += 1;
    }
    if (Array.isArray(fileResult.assertionResults)) {
      for (const assertion of fileResult.assertionResults) {
        if (
          typeof assertion.duration === "number" &&
          Number.isFinite(assertion.duration) &&
          assertion.duration >= 0
        ) {
          assertionSumMs += assertion.duration;
          validAssertionCount += 1;
        }
      }
    }
  }

  if (validFileCount === 0 && validAssertionCount === 0) {
    throw new Error(
      `Failed to read test durations from Vitest JSON report at ${reportPath} (0 timed files or assertions)`,
    );
  }

  return Math.round(validFileCount > 0 ? fileSumMs : assertionSumMs);
}

function runCommand(cmd, args, cwd, { allowFailure = false } = {}) {
  const start = performance.now();
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, CI: "true", NO_COLOR: "1", FORCE_COLOR: "0" },
  });
  const wallMs = performance.now() - start;
  const status = res.status ?? 1;
  const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  if (!allowFailure && status !== 0) {
    throw new Error(
      `Command failed (exit ${status}): ${cmd} ${args.join(" ")} in ${cwd}\n${output.slice(-2000)}`,
    );
  }
  return { status, wallMs, output };
}

function cloneAtSha(github, fullSha, destDir) {
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });
  const url = `https://github.com/${github}.git`;
  execFileSync("git", ["init", "-q"], { cwd: destDir, stdio: "inherit" });
  execFileSync("git", ["remote", "add", "origin", url], { cwd: destDir, stdio: "inherit" });
  execFileSync("git", ["fetch", "--depth", "1", "origin", fullSha], {
    cwd: destDir,
    stdio: "inherit",
  });
  execFileSync("git", ["checkout", "-q", "--detach", "FETCH_HEAD"], {
    cwd: destDir,
    stdio: "inherit",
  });
}

function installAndBuildRepo(repoDir) {
  if (existsSync(join(repoDir, "package-lock.json"))) {
    runCommand("npm", ["ci", "--no-audit", "--no-fund"], repoDir);
  } else if (existsSync(join(repoDir, "pnpm-lock.yaml"))) {
    runCommand("pnpm", ["install", "--frozen-lockfile"], repoDir);
  } else {
    runCommand("npm", ["install", "--no-audit", "--no-fund"], repoDir);
  }

  const pkg = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8"));
  if (pkg.scripts?.build) {
    runCommand("npm", ["run", "build"], repoDir);
  }
  return pkg;
}

function findConvexTestDirs(repoDir) {
  const found = [];
  const rootTarget = join(repoDir, "node_modules", "convex-test");
  if (existsSync(rootTarget)) found.push(rootTarget);

  const packagesDir = join(repoDir, "packages");
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir)) {
      const nested = join(packagesDir, entry, "node_modules", "convex-test");
      if (existsSync(nested)) found.push(nested);
    }
  }
  if (found.length === 0) {
    throw new Error(`Could not locate node_modules/convex-test in ${repoDir}`);
  }
  return found;
}

function readInstalledVersion(repoDir, pkgName) {
  const pkgJsonPath = join(repoDir, "node_modules", pkgName, "package.json");
  if (!existsSync(pkgJsonPath)) return "unknown";
  return JSON.parse(readFileSync(pkgJsonPath, "utf8")).version ?? "unknown";
}

function installBuiltConvexSimInto(targetDirs) {
  const distDir = join(REPO_ROOT, "dist");
  if (!existsSync(join(distDir, "index.js")) || !existsSync(join(distDir, "index.d.ts"))) {
    throw new Error("Built dist/ artifacts not found. Run `pnpm build` before bench/oss-bench.mjs.");
  }
  const simPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const aliasedPkg = {
    ...simPkg,
    name: "convex-test",
  };
  delete aliasedPkg.devDependencies;
  delete aliasedPkg.scripts;

  for (const target of targetDirs) {
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    cpSync(distDir, join(target, "dist"), { recursive: true });
    writeFileSync(join(target, "package.json"), JSON.stringify(aliasedPkg, null, 2) + "\n", "utf8");
    for (const extra of ["UPSTREAM.json", "LICENSE", "NOTICE.txt"]) {
      const src = join(REPO_ROOT, extra);
      if (existsSync(src)) cpSync(src, join(target, extra));
    }
  }
}

function installStock076Into(targetDirs) {
  const localStock076 = join(REPO_ROOT, "node_modules", "convex-test");
  if (!existsSync(localStock076)) {
    throw new Error(
      `Expected stock convex-test in ${localStock076} for 0.0.76 baseline comparison.`,
    );
  }
  for (const target of targetDirs) {
    rmSync(target, { recursive: true, force: true });
    cpSync(localStock076, target, { recursive: true, dereference: true });
  }
}

function backupDirs(targetDirs, backupRoot) {
  return targetDirs.map((dir, idx) => {
    const backup = join(backupRoot, `convex-test-${idx}`);
    rmSync(backup, { recursive: true, force: true });
    cpSync(dir, backup, { recursive: true, dereference: true });
    return { dir, backup };
  });
}

function restoreDirs(backups) {
  for (const { dir, backup } of backups) {
    rmSync(dir, { recursive: true, force: true });
    cpSync(backup, dir, { recursive: true });
  }
}

function runCompatCheck(repoDir, hasTypecheck) {
  const args = hasTypecheck ? ["vitest", "run", "--typecheck"] : ["vitest", "run"];
  const res = runCommand("npx", args, repoDir, { allowFailure: true });
  const parsed = parseVitestOutput(res.output, res.status, { hasTypecheck });
  return {
    exitCode: parsed.exitCode,
    testFiles: parsed.testFiles,
    tests: parsed.tests,
    typeErrors: parsed.typeErrors,
  };
}

function runTimedVitest(repoDir, extraArgs, warmups, runs, tmpRoot) {
  const reportPath = join(tmpRoot, "vitest-report.json");
  const args = [
    "vitest",
    "run",
    "--reporter=default",
    "--reporter=json",
    `--outputFile=${reportPath}`,
    ...extraArgs,
  ];
  for (let w = 0; w < warmups; w++) {
    rmSync(reportPath, { force: true });
    runCommand("npx", args, repoDir, { allowFailure: true });
  }

  const wallSamples = [];
  const testsSamples = [];
  let lastParsed = null;

  for (let i = 0; i < runs; i++) {
    rmSync(reportPath, { force: true });
    const res = runCommand("npx", args, repoDir, { allowFailure: true });
    const parsed = parseVitestOutput(res.output, res.status);
    const jsonTestsMs = extractTestsMsFromJsonReport(reportPath);
    rmSync(reportPath, { force: true });
    lastParsed = parsed;
    wallSamples.push(round2(res.wallMs));
    testsSamples.push(jsonTestsMs);
  }

  return {
    exitCode: lastParsed.exitCode,
    testFiles: lastParsed.testFiles,
    tests: lastParsed.tests,
    wallMsMedian: round2(median(wallSamples)),
    wallMsSamples: wallSamples,
    testsMsMedian: Math.round(median(testsSamples)),
    testsMsSamples: testsSamples,
  };
}

function countsMatch(a, b) {
  return (
    a.exitCode === b.exitCode &&
    a.typeErrors === b.typeErrors &&
    a.tests.passed === b.tests.passed &&
    a.tests.failed === b.tests.failed &&
    a.tests.skipped === b.tests.skipped
  );
}

function benchmarkRepo(spec, tmpRoot, warmups, runs) {
  const repoDir = join(tmpRoot, spec.repo);
  const backupRoot = join(tmpRoot, `${spec.repo}-backup`);
  console.log(`\n=== [${spec.repo}] ${spec.github}@${spec.sha} ===`);

  cloneAtSha(spec.github, spec.fullSha, repoDir);
  installAndBuildRepo(repoDir);

  const targetDirs = findConvexTestDirs(repoDir);
  const pinnedVer = readInstalledVersion(repoDir, "convex-test");
  const convexVer = readInstalledVersion(repoDir, "convex");
  const vitestVer = readInstalledVersion(repoDir, "vitest");
  const isOlderPin = pinnedVer !== "0.0.75" && pinnedVer !== "0.0.76";

  const backups = backupDirs(targetDirs, backupRoot);

  try {
    console.log(`  [stock ${pinnedVer}] compat + full suite + hotspot (${spec.hotspotFile})...`);
    const compatStockPinned = runCompatCheck(repoDir, spec.hasTypecheck);
    const fullStockPinned = runTimedVitest(repoDir, [], warmups, runs, tmpRoot);
    const hotStockPinned = runTimedVitest(repoDir, [spec.hotspotFile], warmups, runs, tmpRoot);

    let compatStock076 = null;
    let fullStock076 = null;
    let hotStock076 = null;
    if (isOlderPin) {
      console.log("  [stock 0.0.76] compat + full suite + hotspot...");
      installStock076Into(targetDirs);
      compatStock076 = runCompatCheck(repoDir, spec.hasTypecheck);
      fullStock076 = runTimedVitest(repoDir, [], warmups, runs, tmpRoot);
      hotStock076 = runTimedVitest(repoDir, [spec.hotspotFile], warmups, runs, tmpRoot);
    }

    console.log("  [convex-sim] compat + full suite + hotspot...");
    installBuiltConvexSimInto(targetDirs);
    const compatSim = runCompatCheck(repoDir, spec.hasTypecheck);
    const fullSim = runTimedVitest(repoDir, [], warmups, runs, tmpRoot);
    const hotSim = runTimedVitest(repoDir, [spec.hotspotFile], warmups, runs, tmpRoot);

    const compatBaseline076 = compatStock076 ?? compatStockPinned;
    const fullBaseline076 = fullStock076 ?? fullStockPinned;
    const hotBaseline076 = hotStock076 ?? hotStockPinned;

    const entry = {
      repo: spec.repo,
      github: spec.github,
      packageName: spec.packageName,
      sha: spec.sha,
      fullSha: spec.fullSha,
      pinnedConvexTestVersion: pinnedVer,
      convexVersion: convexVer,
      vitestVersion: vitestVer,
      testScript: spec.testScript,
      hasTypecheck: spec.hasTypecheck,
      compat: {
        stockPinned: compatStockPinned,
        ...(compatStock076 ? { stock076: compatStock076 } : {}),
        sim: compatSim,
        matchesPinnedExactly: countsMatch(compatStockPinned, compatSim),
        matches076Exactly: countsMatch(compatBaseline076, compatSim),
      },
      fullSuite: {
        stockPinned: fullStockPinned,
        ...(fullStock076 ? { stock076: fullStock076 } : {}),
        sim: fullSim,
        speedupVsPinned: {
          wall: round2(fullStockPinned.wallMsMedian / fullSim.wallMsMedian),
          tests: round2(fullStockPinned.testsMsMedian / fullSim.testsMsMedian),
        },
        speedupVsBaseline076: {
          wall: round2(fullBaseline076.wallMsMedian / fullSim.wallMsMedian),
          tests: round2(fullBaseline076.testsMsMedian / fullSim.testsMsMedian),
        },
      },
      hotspot: {
        file: spec.hotspotFile,
        stockPinned: hotStockPinned,
        ...(hotStock076 ? { stock076: hotStock076 } : {}),
        sim: hotSim,
        speedupVsPinned: {
          wall: round2(hotStockPinned.wallMsMedian / hotSim.wallMsMedian),
          tests: round2(hotStockPinned.testsMsMedian / hotSim.testsMsMedian),
        },
        speedupVsBaseline076: {
          wall: round2(hotBaseline076.wallMsMedian / hotSim.wallMsMedian),
          tests: round2(hotBaseline076.testsMsMedian / hotSim.testsMsMedian),
        },
      },
    };

    console.log(
      `  Result: wall ${fullBaseline076.wallMsMedian}ms -> ${fullSim.wallMsMedian}ms (${entry.fullSuite.speedupVsBaseline076.wall}x) | tests ${fullBaseline076.testsMsMedian}ms -> ${fullSim.testsMsMedian}ms (${entry.fullSuite.speedupVsBaseline076.tests}x)`,
    );
    return entry;
  } finally {
    restoreDirs(backups);
  }
}

function collectEnv(warmups, runs) {
  const simPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const upstream = JSON.parse(readFileSync(join(REPO_ROOT, "UPSTREAM.json"), "utf8"));
  const cpus = os.cpus();
  return {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${os.platform()}-${os.arch()}`,
    osRelease: os.release(),
    cpuModel: cpus[0]?.model ?? "Unknown CPU",
    cpuCores: cpus.length,
    totalMemoryGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
    convexSimVersion: simPkg.version,
    convexTestTargetVersion: upstream.upstream.convexTest.version,
    warmups,
    timedRuns: runs,
    executionMode: "sequential-single-repo",
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { existing, specs } = loadManifest(opts.outPath);

  const selectedSpecs = opts.repos
    ? specs.filter((s) => opts.repos.includes(s.repo))
    : specs;

  if (selectedSpecs.length === 0) {
    const valid = specs.map((s) => s.repo).join(", ");
    throw new Error(`No matching repos for --repos. Valid values: ${valid}`);
  }

  const tmpRoot = join(os.tmpdir(), "convex-sim-oss-bench");
  rmSync(tmpRoot, { recursive: true, force: true });
  mkdirSync(tmpRoot, { recursive: true });

  try {
    const updatedMap = new Map();
    for (const spec of selectedSpecs) {
      const entry = benchmarkRepo(spec, tmpRoot, opts.warmups, opts.runs);
      updatedMap.set(spec.repo, entry);
    }

    let finalRepos;
    if (opts.repos && existing && Array.isArray(existing.repos)) {
      finalRepos = existing.repos.map((r) => updatedMap.get(r.repo) ?? r);
    } else {
      finalRepos = selectedSpecs.map((s) => updatedMap.get(s.repo));
    }

    const output = {
      env: collectEnv(opts.warmups, opts.runs),
      repos: finalRepos,
    };

    if (opts.dryRun) {
      console.log("\n[dry-run] Skipping write to results JSON.");
      console.log(JSON.stringify(Object.fromEntries(updatedMap), null, 2));
    } else {
      writeFileSync(opts.outPath, JSON.stringify(output, null, 2) + "\n", "utf8");
      console.log(`\nWrote ${opts.outPath}`);
    }
  } finally {
    if (!opts.keepTmp) {
      rmSync(tmpRoot, { recursive: true, force: true });
    } else {
      console.log(`Preserved temp workspace at ${tmpRoot}`);
    }
  }
}

main();
