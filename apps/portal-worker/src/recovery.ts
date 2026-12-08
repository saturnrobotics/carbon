// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import type { RecoveryIndexInput } from "@carbon/portal/retention.server";

export type RecoveryIndexDependencies = {
  candidates: () => Promise<RecoveryIndexInput[]>;
  rebuild: (input: RecoveryIndexInput) => Promise<void>;
};

export async function runRecoveryIndexBatch(
  dependencies: RecoveryIndexDependencies
): Promise<{ rebuilt: number }> {
  const candidates = await dependencies.candidates();
  let rebuilt = 0;
  for (const candidate of candidates) {
    await dependencies.rebuild(candidate);
    rebuilt += 1;
  }
  return { rebuilt };
}
