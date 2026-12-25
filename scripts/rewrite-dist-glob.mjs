import { readFileSync, writeFileSync } from "node:fs";

const target = new URL("../dist/index.js", import.meta.url);
const src = readFileSync(target, "utf8");
const from = 'import.meta.glob("../convex/**/*.*s")';
const to = 'import.meta.glob(["../../../convex/**/*.*s", "/convex/**/*.*s"])';

if (!src.includes(from)) {
  throw new Error(`Expected ${from} in dist/index.js for default glob rewrite.`);
}

const rewritten = src.replaceAll(from, to);
const globMatches = rewritten.match(/import\.meta\.glob\(/g) ?? [];
if (globMatches.length !== 1) {
  throw new Error(
    `Expected exactly 1 import.meta.glob( occurrence in dist/index.js, found ${globMatches.length}.`,
  );
}

writeFileSync(target, rewritten, "utf8");
console.log(
  "Rewrote default convex glob path in dist/index.js (verified 1 import.meta.glob occurrence)",
);

const dtsTarget = new URL("../dist/index.d.ts", import.meta.url);
const dtsSrc = readFileSync(dtsTarget, "utf8");
const disposableRef = '/// <reference lib="esnext.disposable" />';
if (!dtsSrc.startsWith(disposableRef)) {
  writeFileSync(dtsTarget, `${disposableRef}\n${dtsSrc}`, "utf8");
  console.log(
    'Prepended `/// <reference lib="esnext.disposable" />` to dist/index.d.ts',
  );
}
