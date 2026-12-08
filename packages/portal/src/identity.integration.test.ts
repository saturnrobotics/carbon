// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("source-owned workforce identity resolver", () => {
  it("bypasses private RLS only for trusted runtime roles", () => {
    expect(() =>
      execFileSync(
        "python3",
        [
          resolve(import.meta.dirname, "../scripts/test_schema.py"),
          "IdentityResolverTests"
        ],
        { stdio: "pipe" }
      )
    ).not.toThrow();
  });
});
