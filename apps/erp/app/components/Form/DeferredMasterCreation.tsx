// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { createContext, useContext } from "react";

/** Proposal forms may select existing definitions, but cannot create nested
 * master records before their enclosing document is approved. */
export const DeferredMasterCreation = createContext(false);
export const useDeferredMasterCreation = () =>
  useContext(DeferredMasterCreation);
