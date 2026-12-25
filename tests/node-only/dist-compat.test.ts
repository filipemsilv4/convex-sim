import { existsSync } from "node:fs";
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
  test("built dist/index.d.ts typechecks with 0 errors under strict ES2022+DOM and skipLibCheck: false", () => {
    const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
    const distDtsPath = join(repoRoot, "dist", "index.d.ts");
    expect(existsSync(distDtsPath)).toBe(true);

    const consumerFile = join(repoRoot, "__dts_consumer_check__.ts");
    const consumerSource = [
      `import { convexTest, type TestConvex, type TestConvexSim, type ComponentRegistration } from "./dist/index.js";`,
      `import { defineSchema, defineTable } from "convex/server";`,
      `import { v } from "convex/values";`,
      `const s = defineSchema({ items: defineTable({ name: v.string() }) });`,
      `export async function check() {`,
      `  const t: TestConvexSim<typeof s> = convexTest(s, {});`,
      `  const base: TestConvex<typeof s> = t;`,
      `  const snap = t.withIdentity({ subject: "a" }).withRequestMetadata({ ip: "1.1.1.1" }).snapshot();`,
      `  const forked = snap.fork();`,
      `  const reg: ComponentRegistration<unknown> = (_t, _name) => {};`,
      `  forked.dispose();`,
      `  return { base, reg };`,
      `}`,
    ].join("\n");

    const options: ts.CompilerOptions = {
      noEmit: true,
      strict: true,
      skipLibCheck: false,
      types: [],
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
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
      return origGetSourceFile(fileName, languageVersion, onError, shouldCreate);
    };
    host.fileExists = (fileName) =>
      resolve(fileName) === consumerFile ? true : origFileExists(fileName);
    host.readFile = (fileName) =>
      resolve(fileName) === consumerFile ? consumerSource : origReadFile(fileName);

    const program = ts.createProgram([consumerFile], options, host);
    const diagnostics = ts.getPreEmitDiagnostics(program);
    const formatted = diagnostics.map((d) =>
      ts.flattenDiagnosticMessageText(d.messageText, "\n"),
    );
    expect(formatted).toEqual([]);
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
});
