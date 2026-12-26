import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, test, vi } from "vitest";
import {
  anyApi,
  defineSchema,
  defineTable,
  mutationGeneric,
} from "convex/server";
import { v } from "convex/values";

const schema = defineSchema({
  items: defineTable({
    name: v.string(),
    rank: v.number(),
  }).index("by_rank", ["rank"]),
});

const itemsApi = (anyApi as any).items;

const modules = {
  "./convex/_generated/api.js": async () => ({}),
  "./convex/items.js": async () => ({
    add: mutationGeneric({
      args: { name: v.string(), rank: v.number() },
      handler: async (ctx, { name, rank }) => {
        return await ctx.db.insert("items", { name, rank });
      },
    }),
  }),
};

describe("built dist compatibility", () => {
  test("built dist/index.d.ts typechecks with 0 errors under strict Bundler and NodeNext with skipLibCheck: false", () => {
    const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
    const distDtsPath = join(repoRoot, "dist", "index.d.ts");
    expect(existsSync(distDtsPath)).toBe(true);

    const consumerFile = join(repoRoot, "__dts_consumer_check__.ts");
    const consumerSource = [
      `import { convexTest, defineTestApp, type TestConvex, type TestConvexSim, type ComponentRegistration } from "./dist/index.js";`,
      `import type { ComponentRegistration as StockComponentRegistration, TestConvex as StockTestConvex } from "convex-test";`,
      `import { defineSchema, defineTable } from "convex/server";`,
      `import { v } from "convex/values";`,
      `const s = defineSchema({ items: defineTable({ name: v.string() }) });`,
      `export async function check(stockReg: StockComponentRegistration<unknown>) {`,
      `  const t: TestConvex<typeof s> = convexTest(s, {});`,
      `  const ret: ReturnType<typeof convexTest<typeof s["tables"]>> = t;`,
      `  const back: TestConvex<typeof s> = ret;`,
      `  const alias: TestConvexSim<typeof s> = t;`,
      `  const asStock: StockTestConvex<typeof s> = t;`,
      `  const app = defineTestApp({ schema: s });`,
      `  const def = app.defineModules({`,
      `    items: {`,
      `      add: app.mutation({`,
      `        args: { name: v.string() },`,
      `        handler: async (ctx, { name }) => ctx.db.insert("items", { name }),`,
      `      }),`,
      `    },`,
      `  });`,
      `  const appTest: TestConvex<typeof s> = def.createTest();`,
      `  const snap = appTest.withIdentity({ subject: "a" }).withRequestMetadata({ ip: "1.1.1.1" }).snapshot();`,
      `  const forked: TestConvex<typeof s> = snap.fork();`,
      `  const reg: ComponentRegistration<unknown> = stockReg;`,
      `  const regInline: ComponentRegistration<unknown> = (_t, _name) => {};`,
      `  forked.dispose();`,
      `  return { back, alias, asStock, reg, regInline };`,
      `}`,
    ].join("\n");

    const configs: Array<{
      label: string;
      module: ts.ModuleKind;
      moduleResolution: ts.ModuleResolutionKind;
    }> = [
      {
        label: "bundler",
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
      },
      {
        label: "nodenext",
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
      },
    ];

    for (const cfg of configs) {
      const options: ts.CompilerOptions = {
        noEmit: true,
        strict: true,
        skipLibCheck: false,
        types: [],
        target: ts.ScriptTarget.ES2022,
        module: cfg.module,
        moduleResolution: cfg.moduleResolution,
        lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
      };

      const host = ts.createCompilerHost(options);
      const origGetSourceFile = host.getSourceFile.bind(host);
      const origFileExists = host.fileExists.bind(host);
      const origReadFile = host.readFile.bind(host);
      host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
        if (resolve(fileName) === consumerFile) {
          return ts.createSourceFile(fileName, consumerSource, languageVersion);
        }
        return origGetSourceFile(
          fileName,
          languageVersion,
          onError,
          shouldCreate,
        );
      };
      host.fileExists = (fileName) =>
        resolve(fileName) === consumerFile ? true : origFileExists(fileName);
      host.readFile = (fileName) =>
        resolve(fileName) === consumerFile
          ? consumerSource
          : origReadFile(fileName);

      const program = ts.createProgram([consumerFile], options, host);
      const diagnostics = ts.getPreEmitDiagnostics(program);
      const formatted = diagnostics.map(
        (d) =>
          `[${cfg.label}] ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`,
      );
      expect(formatted).toEqual([]);
    }
  });

  test("built dist/index.js and dist/transactionMetrics.js share identical TransactionMetricsTracker class", async () => {
    const distIndexUrl = new URL("../../dist/index.js", import.meta.url);
    const distMetricsUrl = new URL(
      "../../dist/transactionMetrics.js",
      import.meta.url,
    );
    expect(existsSync(distIndexUrl)).toBe(true);
    expect(existsSync(distMetricsUrl)).toBe(true);

    const [distIndex, distMetrics] = await Promise.all([
      import(distIndexUrl.href),
      import(distMetricsUrl.href),
    ]);

    const DistTracker = distMetrics.TransactionMetricsTracker;
    expect(typeof DistTracker).toBe("function");

    const seen: number[] = [];
    const orig = DistTracker.prototype.trackWrite as (size: number) => void;
    const spy = vi
      .spyOn(DistTracker.prototype, "trackWrite")
      .mockImplementation(function (this: unknown, size: unknown) {
        seen.push(size as number);
        return orig.call(this, size as number);
      });

    try {
      const t = distIndex.convexTest(schema, modules);
      await t.mutation(itemsApi.add, { name: "built-shared", rank: 42 });
      expect(seen.length).toBeGreaterThan(0);
      expect(seen[0]).toBeGreaterThan(0);
      t.dispose();
    } finally {
      spy.mockRestore();
    }
  });

  test("built dist/index.js uses native #private fields and avoids downleveled helpers, node:buffer, eval, and new Function", () => {
    const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
    const distIndexPath = join(repoRoot, "dist", "index.js");
    expect(existsSync(distIndexPath)).toBe(true);
    const source = readFileSync(distIndexPath, "utf8");

    expect(source).toContain("#internal");
    expect(source).toContain("#syscallBridge");
    expect(source).not.toContain("__privateGet");
    expect(source).not.toContain("__privateSet");
    expect(source).not.toContain("node:buffer");
    expect(source).not.toMatch(/\beval\s*\(/);
    expect(source).not.toMatch(/\bnew\s+Function\b/);
  });
});
