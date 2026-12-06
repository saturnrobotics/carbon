// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// Saturn fork: the environment variables only this fork reads, spread into
// `schema` (../schema.ts) so they are declared, typed and reported like
// upstream's. Their constants are exported from ../index.ts.
//
// Only a type is imported from ../schema: that module imports this one while
// it loads, so a value import from it would be read before it is defined.
import { z } from "zod";
import type { EnvVar } from "../schema";

export const saturnSchema = {
  SOURCE_CODE_URL: {
    group: "core",
    description:
      "Public HTTPS link to the source of the deployed revision (AGPL §13); shown on the sign-in pages",
    type: z.url({ protocol: /^https$/ }),
    browser: true
  },

  // Optional community payment importer. Server-only, including the company
  // binding and mailbox list, which contain private deployment data.
  PAYMENT_SYNC_COMPANY_ID: {
    group: "core",
    description: "Company whose payments the Mercury importer records",
    secret: true
  },
  MERCURY_API_TOKEN: {
    group: "core",
    description: "Mercury API token for the payment importer",
    secret: true
  },
  GMAIL_ACCOUNTS_JSON: {
    group: "core",
    description: "Gmail mailboxes the payment importer matches invoices in",
    secret: true
  },

  // Managed document inference for invoice intake. Server-only.
  INVOICE_INTAKE_ENABLED: {
    group: "core",
    description: "true turns on invoice intake",
    type: z.enum(["true", "false"])
  },
  INVOICE_AI_PROJECT: {
    group: "core",
    description: "Cloud project that runs invoice inference"
  },
  INVOICE_AI_LOCATION: {
    group: "core",
    description: "Region of invoice inference (us)"
  },
  INVOICE_AI_MODEL: {
    group: "core",
    description: "Model that reads invoices"
  },
  INVOICE_AI_INPUT_PRICE_USD_PER_MILLION: {
    group: "core",
    description: "Input price per million tokens, in USD",
    type: z.coerce.number()
  },
  INVOICE_AI_OUTPUT_PRICE_USD_PER_MILLION: {
    group: "core",
    description: "Output price per million tokens, in USD",
    type: z.coerce.number()
  },
  INVOICE_AI_PRICE_VERIFIED_AT: {
    group: "core",
    description: "Date the two prices were last checked"
  },
  INVOICE_AI_MAX_INPUT_TOKENS: {
    group: "core",
    description: "Input token cap per invoice (32768)",
    type: z.coerce.number()
  },
  INVOICE_AI_MAX_OUTPUT_TOKENS: {
    group: "core",
    description: "Output token cap per invoice (16384)",
    type: z.coerce.number()
  }
} as const satisfies Record<string, EnvVar>;
