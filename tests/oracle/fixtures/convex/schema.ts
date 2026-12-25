import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  values: defineTable({
    label: v.string(),
    val: v.optional(v.any()),
  }),
  nums: defineTable({
    x: v.number(),
  }),
  items: defineTable({
    key: v.string(),
    group: v.string(),
    rank: v.optional(v.any()),
    num: v.number(),
    payload: v.optional(v.any()),
  })
    .index("by_key", ["key"])
    .index("by_group_rank", ["group", "rank"]),
  articles: defineTable({
    title: v.string(),
    category: v.string(),
    author: v.string(),
  }).searchIndex("search_title", {
    searchField: "title",
    filterFields: ["category"],
  }),
  logs: defineTable({
    msg: v.string(),
  }),
});
