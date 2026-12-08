// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

// The contract the fork's CI relies on from the root `postinstall`: every
// install builds the document fonts (the gitignored font data typecheck and
// tests read), and a failed font build fails the install. A developer's install
// and a Vercel build also build the MCP manifest; a CI install does not, since
// the Lint job runs `pnpm run generate:mcp` itself, and neither does a Vercel
// build of the MES. It asserts what the command reaches, not how it is spelled.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const command = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  .scripts.postinstall;

// Stand-ins for the two runners the postinstall may call. Each records its
// arguments and, when asked, fails the font build.
const stub = (name) =>
  `#!/bin/sh\nprintf '${name} %s\\n' "$*" >> "$POSTINSTALL_TEST_LOG"\n` +
  'case "$*" in *@carbon/documents*) [ "$POSTINSTALL_TEST_FAIL" = "1" ] && exit 7;; esac\nexit 0\n';

function install(environment = {}, failFonts = false) {
  const directory = mkdtempSync(join(tmpdir(), "carbon-postinstall-"));
  try {
    const log = join(directory, "commands");
    writeFileSync(log, "");
    for (const name of ["pnpm", "turbo"]) {
      writeFileSync(join(directory, name), stub(name), { mode: 0o755 });
    }
    const result = spawnSync("sh", ["-c", command], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        CI: "",
        VERCEL: "",
        INIT_CWD: root,
        ...environment,
        PATH: `${directory}:${process.env.PATH}`,
        POSTINSTALL_TEST_LOG: log,
        POSTINSTALL_TEST_FAIL: failFonts ? "1" : "0"
      }
    });
    const commands = readFileSync(log, "utf8");
    return {
      status: result.status,
      fonts: commands.includes("@carbon/documents"),
      mcp: commands.includes("generate:mcp")
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("a CI install builds the fonts but not the MCP manifest", () => {
  assert.deepEqual(install({ CI: "true" }), {
    status: 0,
    fonts: true,
    mcp: false
  });
});

test("a developer install builds the fonts and the MCP manifest", () => {
  assert.deepEqual(install(), { status: 0, fonts: true, mcp: true });
});

test("a Vercel build keeps both generators", () => {
  assert.deepEqual(install({ CI: "1", VERCEL: "1" }), {
    status: 0,
    fonts: true,
    mcp: true
  });
});

test("the MES's Vercel build skips the MCP manifest", () => {
  assert.deepEqual(
    install({ CI: "1", VERCEL: "1", INIT_CWD: join(root, "apps", "mes") }),
    { status: 0, fonts: true, mcp: false }
  );
});

test("a failed font build fails the installation", () => {
  const result = install({}, true);
  assert.notEqual(result.status, 0);
  assert.equal(result.fonts, true);
});
