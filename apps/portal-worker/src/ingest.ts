// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import type { IntakeInput } from "@carbon/portal/intake";
import { type CapturedIntake, captureIdentity } from "@carbon/portal/intake";
import { validateFetchUrl } from "./fetch-policy";

export function captureIngest(
  input: Omit<CapturedIntake, "idempotencyKey" | "state">
): CapturedIntake {
  if (input.input.kind === "url") validateFetchUrl(input.input.url);
  return captureIdentity(input);
}

export type { IntakeInput };
