// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { createHash } from "node:crypto";

export type CacheScope = {
  companyId: string;
  actorId: string;
  callerId: string;
  capability: string;
  intent: string;
  entities: string[];
  query: string;
  locale: string;
  businessTimezone: string;
  modelVersion: string;
  promptVersion: string;
  indexVersion: string;
};
export function cacheKey(
  scope: CacheScope,
  snapshot: { policyVersion: string; epochs: Record<string, string> }
): string {
  const canonical = {
    ...scope,
    query: scope.query.normalize("NFC").trim(),
    entities: [...scope.entities].sort(),
    policyVersion: snapshot.policyVersion,
    epochs: Object.fromEntries(
      Object.entries(snapshot.epochs).sort(([a], [b]) =>
        a.localeCompare(b, "en")
      )
    )
  };
  return (
    "portal:v1:" +
    createHash("sha256").update(JSON.stringify(canonical)).digest("hex")
  );
}
