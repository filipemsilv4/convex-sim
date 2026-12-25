import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const convexDir = join(root, "convex");
const upstreamPath = join(root, "UPSTREAM.json");

function walk(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out.sort();
}

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function rewriteImports(content) {
  const next = content
    .replaceAll('from "../index"', 'from "../src/index"')
    .replaceAll("from '../index'", "from '../src/index'")
    .replaceAll('from "../index.js"', 'from "../src/index"')
    .replaceAll('from "../../index"', 'from "../../src/index"')
    .replaceAll('from "convex-test"', 'from "../src/index"')
    .replaceAll("from 'convex-test'", "from '../src/index'");
  return { content: next, changed: next !== content };
}

function parseArgs(argv) {
  const opts = {
    verify: false,
    localUpstream: null,
    commit: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--verify") {
      opts.verify = true;
    } else if (arg === "--local-upstream") {
      const val = argv[++i];
      if (!val) {
        throw new Error("--local-upstream requires a path argument");
      }
      opts.localUpstream = resolve(val);
    } else if (arg.startsWith("--local-upstream=")) {
      opts.localUpstream = resolve(arg.slice("--local-upstream=".length));
    } else if (arg === "--commit") {
      const val = argv[++i];
      if (!val) {
        throw new Error("--commit requires a commit SHA argument");
      }
      opts.commit = val;
    } else if (arg.startsWith("--commit=")) {
      opts.commit = arg.slice("--commit=".length);
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node scripts/sync-upstream.mjs [options]",
          "",
          "Options:",
          "  --verify                   Read-only CI check against UPSTREAM.json",
          "  --local-upstream <path>    Sync from a local convex/convex-test checkout",
          "  --commit <sha>             Override the upstream commit SHA from UPSTREAM.json",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function verifyUpstream() {
  const upstream = JSON.parse(readFileSync(upstreamPath, "utf8"));
  const tracked = upstream.syncedFiles ?? {};
  const trackedKeys = Object.keys(tracked).sort();

  const missing = [];
  const modified = [];
  const untracked = [];

  for (const rel of trackedKeys) {
    const full = join(root, rel);
    if (!existsSync(full)) {
      missing.push(rel);
      continue;
    }
    const entry = tracked[rel];
    const expected = entry.sha256;
    const actual = sha256(readFileSync(full));
    if (actual !== expected) {
      modified.push({ rel, expected, actual });
    }
  }

  const trackedSet = new Set(trackedKeys);
  for (const full of walk(convexDir)) {
    const rel = relative(root, full).split(sep).join("/");
    if (!trackedSet.has(rel)) {
      untracked.push(rel);
    }
  }

  if (missing.length > 0 || modified.length > 0 || untracked.length > 0) {
    console.error("Upstream conformance verification failed:");
    for (const rel of missing) {
      console.error(`  MISSING:   ${rel}`);
    }
    for (const item of modified) {
      console.error(
        `  MODIFIED:  ${item.rel} (expected ${item.expected.slice(0, 12)}, got ${item.actual.slice(0, 12)})`,
      );
    }
    for (const rel of untracked) {
      console.error(`  UNTRACKED: ${rel}`);
    }
    process.exit(1);
  }

  console.log(
    `Verified ${trackedKeys.length} upstream files against UPSTREAM.json (0 missing, 0 modified, 0 untracked).`,
  );
}

async function fetchUpstreamTarball(commitSha, tmpDir) {
  const url = `https://github.com/convex/convex-test/archive/${commitSha}.tar.gz`;
  const tarballPath = join(tmpDir, "upstream.tar.gz");
  const extractDir = join(tmpDir, "extracted");
  mkdirSync(extractDir, { recursive: true });

  console.log(`Downloading ${url}...`);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status} ${res.statusText}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  writeFileSync(tarballPath, bytes);

  execFileSync("tar", ["-xzf", tarballPath, "-C", extractDir], { stdio: "inherit" });

  const entries = readdirSync(extractDir);
  for (const entry of entries) {
    const candidate = join(extractDir, entry, "convex");
    if (existsSync(candidate) && statSync(candidate).isDirectory()) {
      return candidate;
    }
  }
  throw new Error(`Could not locate convex/ directory inside extracted archive from ${url}`);
}

async function syncUpstream(opts) {
  const upstream = JSON.parse(readFileSync(upstreamPath, "utf8"));
  const commitSha = opts.commit ?? upstream.upstream?.convexTest?.commit;
  if (!commitSha && !opts.localUpstream) {
    throw new Error("No upstream commit SHA found in UPSTREAM.json and no --local-upstream given");
  }

  let tmpDir = null;
  try {
    let sourceConvexDir;
    if (opts.localUpstream) {
      const direct = join(opts.localUpstream, "convex");
      sourceConvexDir = existsSync(direct) ? direct : opts.localUpstream;
      if (!existsSync(sourceConvexDir) || !statSync(sourceConvexDir).isDirectory()) {
        throw new Error(`Invalid --local-upstream directory: ${opts.localUpstream}`);
      }
      console.log(`Syncing pristine upstream files from ${sourceConvexDir}...`);
    } else {
      tmpDir = mkdtempSync(join(os.tmpdir(), "convex-sim-sync-"));
      sourceConvexDir = await fetchUpstreamTarball(commitSha, tmpDir);
    }

    const sourceFiles = walk(sourceConvexDir);
    if (sourceFiles.length === 0) {
      throw new Error(`No files found under ${sourceConvexDir}`);
    }

    rmSync(convexDir, { recursive: true, force: true });
    mkdirSync(convexDir, { recursive: true });

    const syncedFiles = {};
    let rewritten = 0;

    for (const srcFile of sourceFiles) {
      const relInsideConvex = relative(sourceConvexDir, srcFile).split(sep).join("/");
      const rel = `convex/${relInsideConvex}`;
      const dstFile = join(convexDir, relInsideConvex);
      mkdirSync(dirname(dstFile), { recursive: true });

      const pristineBuf = readFileSync(srcFile);
      const upstreamHash = sha256(pristineBuf);

      if (srcFile.endsWith(".ts") || srcFile.endsWith(".mts")) {
        const pristineText = pristineBuf.toString("utf8");
        const { content: rewrittenText, changed } = rewriteImports(pristineText);
        if (changed) rewritten++;
        writeFileSync(dstFile, rewrittenText, "utf8");
        const rewrittenHash = sha256(Buffer.from(rewrittenText, "utf8"));
        syncedFiles[rel] = {
          sha256: rewrittenHash,
          upstreamSha256: upstreamHash,
        };
      } else {
        cpSync(srcFile, dstFile);
        syncedFiles[rel] = {
          sha256: upstreamHash,
          upstreamSha256: upstreamHash,
        };
      }
    }

    if (opts.commit && upstream.upstream?.convexTest) {
      upstream.upstream.convexTest.commit = opts.commit;
    }
    upstream.syncedFiles = syncedFiles;
    writeFileSync(upstreamPath, JSON.stringify(upstream, null, 2) + "\n", "utf8");
    console.log(
      `Synced ${Object.keys(syncedFiles).length} upstream files (${rewritten} import rewrites) into UPSTREAM.json`,
    );
  } finally {
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.verify) {
  verifyUpstream();
} else {
  syncUpstream(opts).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
