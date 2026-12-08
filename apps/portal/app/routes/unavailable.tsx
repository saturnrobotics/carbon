// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { Trans } from "@lingui/react/macro";
import { data } from "react-router";

export function loader() {
  return data({ error: "not_found" }, { status: 404 });
}

export const action = loader;

export default function UnavailableRoute() {
  return (
    <main style={{ margin: "4rem auto", maxWidth: 720, padding: "0 1.5rem" }}>
      <h1>
        <Trans>Portal</Trans>
      </h1>
      <p>
        <Trans>Page not found.</Trans>
      </p>
    </main>
  );
}
