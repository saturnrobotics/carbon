// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("private portal RLS on non-owner runtime roles", () => {
  it("enforces tenant, ACL intersection and transaction-local identity", () => {
    expect(() =>
      execFileSync(
        "python3",
        [
          resolve(import.meta.dirname, "../scripts/test_schema.py"),
          "PolicyTests"
        ],
        { stdio: "pipe" }
      )
    ).not.toThrow();
  });

  it("lets only the migrate role enroll or unbind workforce identities", () => {
    expect(() =>
      execFileSync(
        "python3",
        [resolve(import.meta.dirname, "../scripts/test_enrollment.py")],
        { stdio: "pipe" }
      )
    ).not.toThrow();
  });
});
