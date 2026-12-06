// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { describe, expect, it } from "vitest";
import { parseStoredExtraction } from "../intake/contracts";
import { buildDrivePublicationChunks } from "./drive-publication.server";

describe("Drive publication", () => {
  it("creates bounded citable lexical chunks from parser evidence", () => {
    expect(
      buildDrivePublicationChunks(
        parseStoredExtraction({
          fields: { title: "Manual" },
          evidence: {
            body: [{ page: 2, text: "Torque to 10 N m", region: "table-1" }],
            empty: [{ page: 3, text: "  " }]
          },
          unresolved: [],
          warnings: []
        })
      )
    ).toEqual([
      {
        ordinal: 0,
        page: 2,
        text: "Torque to 10 N m",
        heading: "body",
        bounds: { region: "table-1" },
        tokenCount: 4
      }
    ]);
  });
});
