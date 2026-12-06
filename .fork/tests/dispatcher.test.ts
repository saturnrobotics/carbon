import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

// The workspace's TypeScript runner compiles a file for its module runner:
// imports become `__vite_ssr_import__` calls and exports properties of
// `__vite_ssr_exports__`, so the route runs against the fixtures below alone.
const requireOxcNode = createRequire(
  createRequire(import.meta.url).resolve("@oxc-node/cli/package.json")
);
const { transformModuleRunner } = requireOxcNode("@oxc-node/core") as {
  transformModuleRunner: (
    path: string,
    source: string,
    sync: boolean
  ) => { code: string };
};

type Handler = (...args: unknown[]) => unknown;

test("Inngest wires each dispatcher once and preserves the current operation context", async () => {
  const workflow: Handler[] = [];
  const procurement: Handler[] = [];
  const validation: Handler[] = [];
  const tableJobs: unknown[] = [];
  const calls: unknown[][] = [];
  const claimReads: unknown[][] = [];
  const validated: unknown[] = [];
  const NO_ORIGIN = "fixture-no-origin";
  const tableJobHandlers = { fixture: "table-jobs" };
  const employee = { permissions: { fixture_view: true }, employee: true };
  let claims = employee;
  const dependencies = new Map<string, Record<string, unknown>>([
    ["@carbon/api/service-fn.server", { NO_ORIGIN }],
    [
      "@carbon/auth",
      {
        readClaimsFresh: async (...args: unknown[]) => {
          claimReads.push(args);
          return claims;
        }
      }
    ],
    [
      "@carbon/auth/client.server",
      {
        getCarbonServiceRole: () => {
          throw new Error("Only a PUT registration reads the service role");
        },
        getUserScopedClient: async () => "scoped-client"
      }
    ],
    [
      "@carbon/database/access",
      {
        userActor: (read: typeof employee) => read,
        admits: (actor: typeof employee, companyId: string, role: string) =>
          actor.employee &&
          companyId === "fixture-company" &&
          role === "employee"
      }
    ],
    [
      "@carbon/jobs/inngest",
      {
        functions: [],
        inngest: {},
        setWorkflowDispatch: (fn: Handler) => workflow.push(fn),
        setProcurementScheduleDispatch: (fn: Handler) => procurement.push(fn),
        setInvoiceIntakeValidation: (fn: Handler) => validation.push(fn),
        setTableJobHandlers: (handlers: unknown) => tableJobs.push(handlers)
      }
    ],
    ["@carbon/logger", { getLogger: () => ({ error: () => undefined }) }],
    ["@carbon/logger/context.server", { describeRequest: () => undefined }],
    ["@carbon/logger/span", { annotateRequestSpan: () => undefined }],
    ["inngest/remix", { serve: () => () => "handled" }],
    ["~/utils/table-jobs.server", { tableJobHandlers }],
    [
      "./v1+/lib/call.server",
      {
        callOperation: (...args: unknown[]) => {
          calls.push(args);
          return "result";
        }
      }
    ],
    [
      "~/modules/invoicing/intake/invoice-intake.server",
      {
        validateHydratedInvoiceIntake: (context: unknown) => {
          validated.push(context);
          return "validated";
        }
      }
    ]
  ]);
  function dependency(name: string, importedNames: string[] = []) {
    // Model the obsolete dispatcher as a separate dependency so the regression
    // fails on its observable overwrite, not on a missing-module import error.
    const module = name.endsWith("direct-executor")
      ? { executeFunction: () => "obsolete" }
      : dependencies.get(name);
    if (!module) throw new Error(`Unexpected dependency: ${name}`);
    for (const imported of importedNames) {
      if (!(imported in module))
        throw new Error(`Dependency ${name} has no export ${imported}`);
    }
    return module;
  }
  const route = resolve("apps/erp/app/routes/api+/inngest.ts");
  const { code } = transformModuleRunner(
    route,
    readFileSync(route, "utf8"),
    true
  );
  const exports: Record<string, Handler> = {};
  runInNewContext(`(function () {"use strict";\n${code}\n})();`, {
    URL,
    process: { env: {} },
    __vite_ssr_exports__: exports,
    __vite_ssr_import__: (name: string, meta?: { importedNames?: string[] }) =>
      dependency(name, meta?.importedNames),
    __vite_ssr_dynamic_import__: async (name: string) => dependency(name)
  });
  assert.equal(workflow.length, 0);
  assert.equal(exports.loader?.({}), "handled");
  assert.equal(
    await exports.action?.({
      request: { method: "POST", url: "https://erp.example.com/api/inngest" }
    }),
    "handled"
  );
  assert.equal(
    workflow.length,
    1,
    "one dispatch registration across loader and action"
  );
  assert.equal(procurement.length, 1);
  assert.equal(validation.length, 1);
  assert.equal(tableJobs.length, 1);
  assert.equal(tableJobs[0], tableJobHandlers);
  const context = {
    userId: "fixture-user",
    companyId: "fixture-company",
    companyGroupId: "fixture-group",
    client: "original-client"
  };
  assert.equal(
    await workflow[0]?.(
      "fixture_operation",
      { ...context, permissions: employee.permissions },
      { value: 1 }
    ),
    "result"
  );
  assert.equal(
    JSON.stringify(calls[0]),
    JSON.stringify([
      "fixture_operation",
      {
        ...context,
        authKind: "session",
        permissions: employee.permissions,
        role: "employee",
        origin: NO_ORIGIN
      },
      { value: 1 }
    ])
  );
  const schedule = {
    userId: "fixture-user",
    companyId: "fixture-company",
    companyGroupId: "fixture-group"
  };
  await procurement[0]?.(schedule, { fixture: true });
  assert.equal(
    JSON.stringify(claimReads[0]),
    JSON.stringify(["scoped-client", "fixture-user", "fixture-company"])
  );
  assert.equal(
    JSON.stringify(calls[1]),
    JSON.stringify([
      "portal_createProcurementDraft",
      {
        ...schedule,
        client: "scoped-client",
        authKind: "session",
        permissions: employee.permissions,
        role: "employee",
        origin: NO_ORIGIN
      },
      { fixture: true }
    ])
  );
  claims = { permissions: { fixture_view: true }, employee: false };
  const refused = (await procurement[0]?.(schedule, { fixture: true })) as {
    success: boolean;
  };
  assert.equal(refused.success, false);
  assert.equal(calls.length, 2, "a non-employee's schedule calls nothing");
  const intake = { intakeId: "fixture-intake", companyId: "fixture-company" };
  assert.equal(await validation[0]?.(intake), "validated");
  assert.equal(validated[0], intake);
});
