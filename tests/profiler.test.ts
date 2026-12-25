import { describe, expect, test } from "vitest";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { defineTestApp, type TestConvexSim } from "../src/index.js";

const schema = defineSchema({
  articles: defineTable({
    author: v.string(),
    category: v.string(),
    title: v.string(),
    views: v.number(),
  })
    .index("by_category_views", ["category", "views"])
    .searchIndex("search_title", {
      searchField: "title",
      filterFields: ["category"],
    }),
});

const app = defineTestApp({ schema });

const { api, createTest: _createTest } = app.defineModules({
  articles: {
    seed: app.mutation({
      args: {},
      handler: async (ctx) => {
        const ids = [];
        for (let i = 1; i <= 10; i++) {
          ids.push(
            await ctx.db.insert("articles", {
              author: i % 2 === 0 ? "alice" : "bob",
              category: i <= 4 ? "tech" : "news",
              title: i <= 4 ? `tech post ${i}` : `news story ${i}`,
              views: i * 10,
            }),
          );
        }
        return ids;
      },
    }),
    fullScanFiltered: app.query({
      args: { author: v.string() },
      handler: async (ctx, { author }) => {
        return await ctx.db
          .query("articles")
          .filter((q) => q.eq(q.field("author"), author))
          .collect();
      },
    }),
    indexedRange: app.query({
      args: { category: v.string(), minViews: v.number() },
      handler: async (ctx, { category, minViews }) => {
        return await ctx.db
          .query("articles")
          .withIndex("by_category_views", (q) =>
            q.eq("category", category).gte("views", minViews),
          )
          .collect();
      },
    }),
    indexedTop2: app.query({
      args: { category: v.string() },
      handler: async (ctx, { category }) => {
        return await ctx.db
          .query("articles")
          .withIndex("by_category_views", (q) => q.eq("category", category))
          .take(2);
      },
    }),
    searchTech: app.query({
      args: { q: v.string() },
      handler: async (ctx, { q }) => {
        return await ctx.db
          .query("articles")
          .withSearchIndex("search_title", (s) =>
            s.search("title", q).eq("category", "tech"),
          )
          .collect();
      },
    }),
  },
});

const createTest = (options?: Parameters<typeof _createTest>[0]) =>
  _createTest(options) as TestConvexSim<typeof schema>;

describe("t.profile(fn) and t.explain(fn) query profiler", () => {
  test("detects FullTableScan vs IndexRange and counts rowsScanned vs rowsReturned accurately", async () => {
    const t = createTest();
    try {
      const ids = await t.mutation(api.articles.seed, {});

      const scanReport = await t.profile(async () => {
        return await t.query(api.articles.fullScanFiltered, {
          author: "alice",
        });
      });

      expect(scanReport.result).toHaveLength(5);
      expect(scanReport.queries).toHaveLength(1);
      expect(scanReport.fullTableScans).toHaveLength(1);
      expect(scanReport.queries[0]).toMatchObject({
        tableName: "articles",
        sourceType: "FullTableScan",
        indexName: null,
        rowsScanned: 10,
        rowsReturned: 5,
      });
      expect(scanReport.totalRowsScanned).toBe(10);
      expect(scanReport.totalRowsReturned).toBe(5);
      expect(scanReport.totalBytesRead).toBeGreaterThan(0);
      expect(scanReport.queries[0]!.bytesRead).toBe(scanReport.totalBytesRead);
      expect(scanReport.metrics).not.toBeNull();
      expect(scanReport.metrics!.databaseQueries).toBe(1);
      expect(scanReport.metrics!.documentsRead).toBe(10);
      expect(scanReport.metrics!.bytesRead).toBe(scanReport.totalBytesRead);

      const idxReport = await t.profile(async () => {
        return await t.query(api.articles.indexedRange, {
          category: "tech",
          minViews: 20,
        });
      });

      expect(idxReport.result).toHaveLength(3);
      expect(idxReport.fullTableScans).toEqual([]);
      expect(idxReport.queries).toHaveLength(1);
      expect(idxReport.queries[0]).toMatchObject({
        tableName: "articles",
        sourceType: "IndexRange",
        indexName: "by_category_views",
        rowsScanned: 3,
        rowsReturned: 3,
      });
      expect(idxReport.totalRowsScanned).toBe(3);
      expect(idxReport.totalRowsReturned).toBe(3);
      expect(idxReport.totalBytesRead).toBeGreaterThan(0);

      const takeReport = await t.explain(async () => {
        return await t.query(api.articles.indexedTop2, { category: "tech" });
      });

      expect(takeReport.result).toHaveLength(2);
      expect(takeReport.fullTableScans).toEqual([]);
      expect(takeReport.queries[0]).toMatchObject({
        sourceType: "IndexRange",
        indexName: "by_category_views",
        rowsScanned: 2,
        rowsReturned: 2,
      });

      const multiReport = await t.profile(async () => {
        const doc = await t.run(async (ctx) => {
          const got = await ctx.db.get(ids[0]!);
          await ctx.db.patch(ids[0]!, { views: 999 });
          return got;
        });
        const found = await t.query(api.articles.searchTech, { q: "post" });
        return { doc, found };
      });

      expect(multiReport.result.doc).not.toBeNull();
      expect(multiReport.result.found).toHaveLength(4);
      expect(multiReport.queries.map((q) => q.sourceType)).toEqual([
        "Get",
        "Search",
      ]);
      expect(multiReport.fullTableScans).toEqual([]);
      expect(multiReport.metrics).not.toBeNull();
      expect(multiReport.metrics!.documentsWritten).toBe(1);
      expect(multiReport.metrics!.bytesWritten).toBeGreaterThan(0);
      expect(multiReport.metrics!.databaseQueries).toBe(2);
    } finally {
      t.dispose();
    }
  });

  test("t.explain(fn) is an alias for t.profile(fn) and cleans up if fn throws", async () => {
    const t = createTest();
    try {
      await t.mutation(api.articles.seed, {});

      await expect(
        t.explain(async () => {
          await t.query(api.articles.fullScanFiltered, { author: "bob" });
          throw new Error("profiled-failure");
        }),
      ).rejects.toThrow("profiled-failure");

      const cleanReport = await t.explain(async () => {
        return await t.query(api.articles.indexedTop2, { category: "news" });
      });
      expect(cleanReport.queries).toHaveLength(1);
      expect(cleanReport.fullTableScans).toEqual([]);
      expect(cleanReport.totalRowsScanned).toBe(2);
    } finally {
      t.dispose();
    }
  });

  test("overlapping concurrent t.profile() calls stay isolated without corrupting each other's reports", async () => {
    const t = createTest();
    try {
      await t.mutation(api.articles.seed, {});

      let releaseA!: () => void;
      const gateA = new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      let aStarted!: () => void;
      const aStartedPromise = new Promise<void>((resolve) => {
        aStarted = resolve;
      });

      const profileA = t.profile(async () => {
        const first = await t.query(api.articles.fullScanFiltered, {
          author: "alice",
        });
        aStarted();
        await gateA;
        return first;
      });

      await aStartedPromise;

      const reportB = await t.profile(async () => {
        return await t.query(api.articles.indexedTop2, { category: "tech" });
      });

      releaseA();
      const reportA = await profileA;

      expect(reportA.result).toHaveLength(5);
      expect(reportA.queries).toHaveLength(1);
      expect(reportA.queries[0]!.sourceType).toBe("FullTableScan");
      expect(reportA.fullTableScans).toHaveLength(1);
      expect(reportA.totalRowsScanned).toBe(10);
      expect(reportA.metrics?.documentsRead).toBe(10);

      expect(reportB.result).toHaveLength(2);
      expect(reportB.queries).toHaveLength(1);
      expect(reportB.queries[0]!.sourceType).toBe("IndexRange");
      expect(reportB.fullTableScans).toEqual([]);
      expect(reportB.totalRowsScanned).toBe(2);
      expect(reportB.metrics?.documentsRead).toBe(2);
    } finally {
      t.dispose();
    }
  });
});
