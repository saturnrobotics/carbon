import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const checker = resolve(".fork/check-locales.ts");
// The workspace's TypeScript runner, as CI runs the checker.
const oxnode = resolve("node_modules/.bin/oxnode");
// The root installs no TypeScript parser of its own; the ERP app's is oxc's.
const { parseSync } = (await import(
  pathToFileURL(
    createRequire(resolve("apps/erp/package.json")).resolve("oxc-parser")
  ).href
)) as typeof import("oxc-parser");
const source = `import { Trans } from "@lingui/react/macro";
import { msg } from "@lingui/core/macro";
export const heading = msg({ id: "fixture.heading", message: "Fixture heading" });
export const button = <Trans id="fixture.button">Fixture button</Trans>;
`;
const messages = `#. js-lingui-explicit-id
msgid "fixture.heading"
msgstr "Fixture heading"

#. js-lingui-explicit-id
msgid "fixture.button"
msgstr "Fixture button"
`;

// Lingui leaves a catalog's own folder out of its sources, so the catalogs
// sit apart from screen.tsx.
function catalog(directory: string, locale: string) {
  return join(directory, "locales", `${locale}.po`);
}

function fixture(run: (directory: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), "carbon-locales-"));
  try {
    writeFileSync(join(directory, "screen.tsx"), source);
    mkdirSync(join(directory, "locales"));
    writeFileSync(
      join(directory, "lingui.config.cjs"),
      `module.exports = ${JSON.stringify({
        rootDir: directory,
        sourceLocale: "en",
        locales: ["en", "es"],
        catalogs: [
          {
            path: join(directory, "locales", "{locale}"),
            include: [join(directory, "screen.tsx")]
          }
        ]
      })};`
    );
    for (const locale of ["en", "es"]) {
      writeFileSync(catalog(directory, locale), messages);
    }
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function check(directory: string) {
  return spawnSync(oxnode, [checker, join(directory, "lingui.config.cjs")], {
    encoding: "utf8",
    timeout: 30_000
  });
}

test("real Lingui extraction accepts covered Trans and msg descriptors without writes", () => {
  fixture((directory) => {
    const result = check(directory);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /2 source messages/);
    for (const locale of ["en", "es"]) {
      assert.equal(readFileSync(catalog(directory, locale), "utf8"), messages);
    }
    assert.equal(readFileSync(join(directory, "screen.tsx"), "utf8"), source);
  });
});

for (const [kind, added] of [
  ["Trans", "export const added = <Trans>New fixture button</Trans>;"],
  ["msg", "export const added = msg`New fixture heading`;"]
]) {
  test(`fails when a new ${kind} source message is entirely absent from catalogs`, () => {
    fixture((directory) => {
      writeFileSync(join(directory, "screen.tsx"), source + added);
      const result = check(directory);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Missing source message/);
      assert.match(result.stderr, /en\.po/);
      assert.match(result.stderr, /es\.po/);
      assert.doesNotMatch(result.stderr, /New fixture/);
    });
  });
}

test("requires coverage in every configured locale", () => {
  fixture((directory) => {
    writeFileSync(catalog(directory, "es"), "");
    const result = check(directory);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Missing source message.*es\.po/);
    assert.doesNotMatch(result.stderr, /Missing source message.*en\.po/);
  });
});

test("preserves unrelated authored obsolete translations", () => {
  fixture((directory) => {
    const previous = `${messages}\n#~ msgid "Retired fixture"\n#~ msgstr "Saved translation"\n`;
    writeFileSync(catalog(directory, "es"), previous);
    const result = check(directory);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(catalog(directory, "es"), "utf8"), previous);
  });
});

test("an obsolete catalog entry cannot cover an active source message", () => {
  fixture((directory) => {
    writeFileSync(
      catalog(directory, "es"),
      messages.replace(
        'msgid "fixture.button"\nmsgstr "Fixture button"',
        '#~ msgid "fixture.button"\n#~ msgstr "Fixture button"'
      )
    );
    const result = check(directory);
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stderr,
      /Obsolete source message.*es\.po.*fixture\.button/
    );
  });
});

test("a real source syntax error fails extraction instead of passing an empty catalog", () => {
  fixture((directory) => {
    writeFileSync(
      join(directory, "screen.tsx"),
      source + "export const broken = <Trans>;"
    );
    const result = check(directory);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Extraction failed/);
  });
});

test("matching source files without extracted messages cannot produce vacuous success", () => {
  fixture((directory) => {
    writeFileSync(join(directory, "screen.tsx"), "export const unrelated = 1;");
    const result = check(directory);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /No source messages extracted/);
  });
});

function assertLocaleInventory(configured: string[], runtimeSource: string) {
  const { program } = parseSync("config.ts", runtimeSource);
  const declarations = program.body
    .flatMap((statement) =>
      statement.type === "ExportNamedDeclaration" &&
      statement.declaration?.type === "VariableDeclaration"
        ? statement.declaration.declarations
        : []
    )
    .filter(
      (declaration) =>
        declaration.id.type === "Identifier" &&
        declaration.id.name === "supportedLanguages"
    );
  assert.equal(declarations.length, 1, "Expected exported supportedLanguages");
  let value = declarations[0]?.init;
  if (value?.type === "TSAsExpression") value = value.expression;
  assert(
    value?.type === "ArrayExpression",
    "supportedLanguages must remain a readable literal array"
  );
  const supported = value.elements.map((element) => {
    assert(
      element?.type === "Literal" && typeof element.value === "string",
      "Expected literal supported language"
    );
    return element.value;
  });
  assert(supported.length, "Expected at least one supported language");
  assert.equal(new Set(supported).size, supported.length);
  assert.deepEqual(
    [...configured].sort(),
    supported.sort(),
    "Lingui locales must match runtime supportedLanguages"
  );
}

test("real Lingui configuration covers exactly the runtime selectable languages", () => {
  const requireCli = createRequire(
    createRequire(import.meta.url).resolve("@lingui/cli")
  );
  const { getConfig } = requireCli("@lingui/conf") as {
    getConfig: () => { locales: string[] };
  };
  assertLocaleInventory(
    getConfig().locales,
    readFileSync("packages/locale/src/config.ts", "utf8")
  );
});

test("locale inventory rejects omitted selectable languages and unreadable exports", () => {
  assert.throws(
    () =>
      assertLocaleInventory(
        ["en"],
        'export const supportedLanguages = ["en", "es"] as const;'
      ),
    /Lingui locales must match/
  );
  assert.throws(
    () =>
      assertLocaleInventory(
        ["en"],
        "export const supportedLanguages = loadLanguages();"
      ),
    /readable literal array/
  );
});
