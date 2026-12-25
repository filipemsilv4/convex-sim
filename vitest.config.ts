import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          include: [
            "convex/**/*.test.ts",
            "tests/**/*.test.ts",
          ],
          exclude: [
            "tests/oracle/**/*.test.ts",
            "**/node_modules/**",
            "**/dist/**",
          ],
          testTimeout: 30_000,
        },
      },
      {
        test: {
          name: "edge",
          environment: "edge-runtime",
          include: [
            "convex/**/*.test.ts",
            "tests/**/*.test.ts",
          ],
          exclude: [
            "tests/oracle/**/*.test.ts",
            "tests/node-only/**/*.test.ts",
            "**/node_modules/**",
            "**/dist/**",
          ],
          server: {
            deps: {
              inline: ["convex-helpers"],
            },
          },
          testTimeout: 30_000,
        },
      },
      {
        test: {
          name: "oracle",
          environment: "node",
          include: ["tests/oracle/**/*.test.ts"],
          testTimeout: 120_000,
        },
      },
    ],
  },
});
