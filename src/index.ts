import { setDefaultModulesProvider } from "./harness/runtime.js";

setDefaultModulesProvider(() => {
  try {
    return import.meta.glob("../convex/**/*.*s");
  } catch (err) {
    if (typeof import.meta.glob !== "function") {
      throw new Error(
        "Default convex modules discovery requires Vite/Vitest to transform `import.meta.glob`. " +
          'Add `server: { deps: { inline: ["convex-test", "convex-sim"] } }` to your Vitest config ' +
          "(both names are recommended for pnpm symlink resolution and direct `convex-sim` usage), " +
          "or pass `modules` explicitly as the second argument to `convexTest(schema, modules)`.",
        { cause: err },
      );
    }
    throw err;
  }
});

export {
  convexTest,
  defineTestApp,
  cancelScheduledFunctions,
  settleScheduledFunctions,
  abandonScheduledFunctions,
  unfinishedScheduledFunctions,
  onScheduledFunctionFailed,
  type TestApp,
  type TestAppDefinition,
  type TestConvex,
  type TestConvexRoot,
  type TestConvexForDataModel,
  type TestConvexForDataModelAndIdentity,
  type TestConvexSim,
  type TestConvexSimRoot,
  type TestConvexSimForDataModel,
  type ComponentRegistration,
  type WorldSnapshot,
  type ForkOptions,
  type RaceCandidate,
  type RaceOptions,
  type RaceOutcomeEntry,
  type RaceConflictEntry,
  type RaceOrderResult,
  type RaceResult,
  type ProfileReport,
  type UnfinishedScheduledFunction,
} from "./harness/runtime.js";

export type { DeploymentJwks, DeploymentJwk } from "./harness/context.js";

export type {
  ScheduledFunctionFailureEvent,
  ScheduledFunctionFailureInfo,
  ScheduledFunctionFailureListener,
} from "./harness/scheduler.js";

export { OccConflictError } from "./engine/occ.js";
export type { TransactionMetrics } from "./engine/transactionMetrics.js";
export type {
  OccConflictDetails,
  QueryProfileEntry,
} from "./engine/types.js";
