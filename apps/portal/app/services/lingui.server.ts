// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import type { Messages } from "@lingui/core";
import type { SupportedLanguage } from "./locale";

// Compiled at build time from packages/locale/locales/*/portal.po
// (`pnpm lingui:compile`); the source-language strings render when a
// compiled catalog is absent, exactly as in ERP and MES.
const catalogLoaders = import.meta.glob(
  "../../../../packages/locale/locales/*/portal.mjs",
  { import: "messages" }
) as Record<string, () => Promise<Messages>>;

export async function loadLinguiCatalog(
  language: SupportedLanguage
): Promise<Messages> {
  const load =
    catalogLoaders[
      `../../../../packages/locale/locales/${language}/portal.mjs`
    ];
  return load ? load() : {};
}
