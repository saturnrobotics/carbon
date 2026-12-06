// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// While HQ manages Carbon's permissions (HQ plan 0006B B7), a flow that changes
// membership skips its permission write and says so. The status read itself
// and the lock it reports on are covered by
// tests/integration/sql/saturn-authz-projection.test.sql.
import { describe, expect, it } from "vitest";
import {
  managedInHqMessage,
  permissionsManagementFrom,
  skippedPermissionWrite,
  withPermissionsNotice
} from "./authz.server";

const ACCESS_URL = "https://hq.example.com/admin/access";
const OFF = { managed: false, accessUrl: null } as const;
const ON = { managed: true, accessUrl: ACCESS_URL } as const;

describe("whether HQ manages permissions", () => {
  it("is managed, with HQ's access page, when the projection is enabled", () => {
    expect(
      permissionsManagementFrom({ enabled: true, access_url: ACCESS_URL })
    ).toEqual(ON);
  });

  it("is managed with no link when HQ named no access page", () => {
    expect(
      permissionsManagementFrom({ enabled: true, access_url: null })
    ).toEqual({ managed: true, accessUrl: "" });
  });

  it.each([
    { status: { enabled: false, access_url: ACCESS_URL } },
    { status: undefined }
  ])("is not managed for $status", ({ status }) => {
    expect(permissionsManagementFrom(status)).toEqual(OFF);
  });
});

describe("a flow's permission write", () => {
  it("is sent as upstream sends it while Carbon manages permissions", () => {
    expect(skippedPermissionWrite(OFF)).toBeUndefined();
    expect(withPermissionsNotice("Done", OFF)).toBe("Done");
  });

  it("is skipped, and the outcome names HQ, while HQ manages permissions", async () => {
    await expect(skippedPermissionWrite(ON)).resolves.toEqual({
      data: null,
      error: null
    });
    expect(withPermissionsNotice("Done", ON)).toBe(
      `Done. ${managedInHqMessage(ACCESS_URL)}`
    );
  });
});
