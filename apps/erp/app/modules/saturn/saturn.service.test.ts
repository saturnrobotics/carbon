// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import type { KyselyDatabase } from "@carbon/database/client";
import {
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult
} from "kysely";
import { describe, expect, it } from "vitest";
import {
  ensureSystemEmployeeType,
  getAuthzManagement,
  prepareConsoleMode
} from "./saturn.service";

const ACCESS_URL = "https://hq.example.com/admin/access";

type Status = { enabled: boolean; access_url: string | null };

/**
 * carbon_private's two functions over in-memory state: the lock's status, and
 * the writer that keeps one system employee type per company and type. With
 * `writerAnswers: false` the writer returns no id, as it does when it refused.
 */
function fakeCarbonPrivate(
  options: { status?: Status | Error; writerAnswers?: boolean } = {}
) {
  const state = {
    status: options.status ?? { enabled: false, access_url: null },
    types: new Map<string, string>()
  };
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      if (query.sql.includes("authz_projection_status")) {
        if (state.status instanceof Error) throw state.status;
        return { rows: [state.status] as R[] };
      }
      if (query.sql.includes("authz_ensure_system_employee_type")) {
        const [companyId, systemType] = query.parameters as string[];
        if (options.writerAnswers === false) {
          return { rows: [{ id: null }] as R[] };
        }
        const key = `${companyId}:${systemType}`;
        const id = state.types.get(key) ?? `et_${state.types.size + 1}`;
        state.types.set(key, id);
        return { rows: [{ id }] as R[] };
      }
      throw new Error(`Unexpected query: ${query.sql}`);
    },
    streamQuery() {
      throw new Error("not used");
    }
  };
  const nothing = async () => undefined;
  const driver: Driver = {
    init: nothing,
    acquireConnection: async () => connection,
    beginTransaction: nothing,
    commitTransaction: nothing,
    rollbackTransaction: nothing,
    releaseConnection: nothing,
    destroy: nothing
  };
  const db = new Kysely<KyselyDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler()
    }
  });
  return { db, state };
}

const MANAGED: Status = { enabled: true, access_url: ACCESS_URL };

describe("whether HQ manages permissions", () => {
  it("is managed, with HQ's access page, while the lock is on", async () => {
    const { db } = fakeCarbonPrivate({ status: MANAGED });
    await expect(getAuthzManagement(db)).resolves.toEqual({
      managed: true,
      accessUrl: ACCESS_URL
    });
  });

  // The database lock still refuses the write, so upstream's flow fails
  // loudly rather than slipping past it.
  it("reads as not managed when the status cannot be read", async () => {
    const { db } = fakeCarbonPrivate({ status: new Error("refused") });
    await expect(getAuthzManagement(db)).resolves.toEqual({
      managed: false,
      accessUrl: null
    });
  });
});

describe("the system employee type", () => {
  it("is one type per company and kind, however often it is asked for", async () => {
    const { db, state } = fakeCarbonPrivate();
    const first = await ensureSystemEmployeeType(db, "cmp_1", "Admin");
    const again = await ensureSystemEmployeeType(db, "cmp_1", "Admin");
    const operator = await ensureSystemEmployeeType(
      db,
      "cmp_1",
      "Console Operator"
    );
    expect(again).toBe(first);
    expect(operator).not.toBe(first);
    expect([...state.types.keys()]).toEqual([
      "cmp_1:Admin",
      "cmp_1:Console Operator"
    ]);
  });

  // employee."employeeTypeId" is NOT NULL: membership without a type must
  // fail here, not insert an employee pointing at nothing.
  it("refuses when the writer returns no type", async () => {
    const { db } = fakeCarbonPrivate({ writerAnswers: false });
    await expect(
      ensureSystemEmployeeType(db, "cmp_1", "Admin")
    ).rejects.toThrow("Failed to ensure the Admin employee type");
  });
});

describe("console mode", () => {
  it("creates the Console Operator type before enabling while HQ manages permissions", async () => {
    const { db, state } = fakeCarbonPrivate({ status: MANAGED });
    await expect(prepareConsoleMode(db, "cmp_1", true)).resolves.toEqual({
      managed: true,
      accessUrl: ACCESS_URL
    });
    expect([...state.types.keys()]).toEqual(["cmp_1:Console Operator"]);
  });

  it.each([
    {
      when: "enabling with the lock off",
      status: { enabled: false, access_url: null },
      enabled: true
    },
    { when: "disabling", status: MANAGED, enabled: false }
  ])("leaves the types to upstream when $when", async ({ status, enabled }) => {
    const { db, state } = fakeCarbonPrivate({ status });
    await prepareConsoleMode(db, "cmp_1", enabled);
    expect(state.types.size).toBe(0);
  });
});
