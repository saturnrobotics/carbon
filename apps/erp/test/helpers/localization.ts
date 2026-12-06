// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import { type Comment, type Node, parseSync, visitorKeys } from "oxc-parser";

// oxc's tree is ESTree with the TypeScript and JSX node types. A node's `start`
// and `end` are offsets into the parsed text, so slicing the text between them
// gives its source.
function parse(source: string) {
  return parseSync("screen.tsx", source);
}

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && "type" in value;

/** The direct child nodes of `node`, in source order. */
function childrenOf(node: Node): Node[] {
  const children: Node[] = [];
  for (const key of visitorKeys[node.type] ?? []) {
    const value: unknown = Reflect.get(node, key);
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) children.push(item);
    } else if (isNode(value)) {
      children.push(value);
    }
  }
  return children;
}

// Line breaks as the TypeScript scanner counts them.
const lineBreaks = /\r\n?|[\n\u2028\u2029]/g;

function location(source: string, start: number, description: string) {
  const line = (source.slice(0, start).match(lineBreaks)?.length ?? 0) + 1;
  return `line ${line}: ${description}`;
}

// JSX text is reported at its first character that is not white space.
const leadingSpace =
  /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff]*/;

type ImportDeclaration = Extract<Node, { type: "ImportDeclaration" }>;
type ImportSpecifier = Extract<Node, { type: "ImportSpecifier" }>;

/**
 * What an import binds besides a default: a namespace, a list of named imports
 * (possibly empty, as in `import {} from "m"`), or nothing, as in `import "m"`
 * and `import x from "m"`. ESTree lists no specifier for either of the last
 * two, so the braces, outside any comment, tell them apart.
 */
function namedBindings(
  source: string,
  comments: Comment[],
  node: ImportDeclaration
): { namespace: string } | { elements: ImportSpecifier[] } | undefined {
  const elements: ImportSpecifier[] = [];
  for (const specifier of node.specifiers) {
    if (specifier.type === "ImportNamespaceSpecifier")
      return { namespace: specifier.local.name };
    if (specifier.type === "ImportSpecifier") elements.push(specifier);
  }
  if (elements.length) return { elements };
  const from = node.specifiers.at(-1)?.end ?? node.start;
  for (
    let brace = source.indexOf("{", from);
    brace !== -1 && brace < node.source.start;
    brace = source.indexOf("{", brace + 1)
  ) {
    if (!comments.some(({ start, end }) => start <= brace && brace < end))
      return { elements };
  }
  return undefined;
}

function importedName(specifier: ImportSpecifier) {
  return specifier.imported.type === "Identifier"
    ? specifier.imported.name
    : specifier.imported.value;
}

/** A property's key as written, a computed key with its brackets. */
function keyText(
  source: string,
  property: { key: Node; computed: boolean }
): string {
  const text = source.slice(property.key.start, property.key.end);
  return property.computed ? `[${text}]` : text;
}

// msg only constructs a descriptor. useLingui from either React entry point
// reads the active provider; the unactivated core singleton is the unsafe path.
export function findUnsafeTranslations(source: string): string[] {
  const { program, comments } = parse(source);
  const issues: string[] = [];
  const coreNamespaces = new Set<string>();
  const macroNamespaces = new Set<string>();
  for (const node of program.body) {
    if (node.type !== "ImportDeclaration" || node.importKind === "type")
      continue;
    const module = node.source.value;
    const bindings = namedBindings(source, comments, node);
    if (module === "@lingui/core/macro") {
      if (bindings && "namespace" in bindings)
        macroNamespaces.add(bindings.namespace);
      else if (
        !bindings ||
        bindings.elements.some(
          (binding) =>
            binding.importKind !== "type" && importedName(binding) !== "msg"
        )
      ) {
        issues.push(
          location(
            source,
            node.start,
            "core translation macros use the unactivated global runtime; use the React macro hook"
          )
        );
      }
    }
    if (module === "@lingui/core" && bindings) {
      if ("namespace" in bindings) coreNamespaces.add(bindings.namespace);
      else if (
        bindings.elements.some(
          (binding) =>
            binding.importKind !== "type" && importedName(binding) === "i18n"
        )
      ) {
        issues.push(
          location(
            source,
            node.start,
            "global i18n singleton; obtain the runtime from useLingui"
          )
        );
      }
    }
  }
  function unsafeMember(namespace: string, member: string) {
    return (
      (coreNamespaces.has(namespace) && member === "i18n") ||
      (macroNamespaces.has(namespace) && member !== "msg")
    );
  }
  // `namespace.member`, in an expression or as a JSX tag name.
  function namespaceMember(node: Node): [string, string] | undefined {
    if (
      node.type === "MemberExpression" &&
      !node.computed &&
      node.object.type === "Identifier"
    ) {
      const member =
        node.property.type === "PrivateIdentifier"
          ? `#${node.property.name}`
          : node.property.name;
      return [node.object.name, member];
    }
    if (
      node.type === "JSXMemberExpression" &&
      node.object.type === "JSXIdentifier" &&
      node.object.name !== "this"
    )
      return [node.object.name, node.property.name];
    return undefined;
  }
  function visit(node: Node) {
    const member = namespaceMember(node);
    if (member && unsafeMember(...member)) {
      issues.push(
        location(
          source,
          node.start,
          "global translation runtime; obtain translations from useLingui"
        )
      );
    }
    if (
      node.type === "VariableDeclarator" &&
      node.init?.type === "Identifier" &&
      node.id.type === "ObjectPattern"
    ) {
      const namespace = node.init.name;
      if (
        node.id.properties.some((binding) =>
          unsafeMember(
            namespace,
            binding.type === "RestElement"
              ? source.slice(binding.argument.start, binding.argument.end)
              : keyText(source, binding)
          )
        )
      ) {
        issues.push(
          location(
            source,
            node.start,
            "global translation runtime; obtain translations from useLingui"
          )
        );
      }
    }
    for (const child of childrenOf(node)) visit(child);
  }
  visit(program);
  return issues;
}

const actionLabels = new Set([
  "Edit",
  "Delete",
  "Delete Customer",
  "Delete RFQ",
  "Delete Quote",
  "Delete Sales Order",
  "Delete Purchase Invoice",
  "Share",
  "Preview",
  "Finalize",
  "Won",
  "Lost",
  "Cancel",
  "Reopen",
  "Ready for Quote",
  "Quote",
  "No Quote",
  "Post",
  "Payment",
  "Purchase Order",
  "Purchase Orders",
  "Receipt",
  "Receipts",
  "Confirm",
  "New Shipment",
  "New Invoice",
  "Shipments",
  "Ship",
  "Invoices",
  "Invoice",
  "Create Jobs",
  "Edit Shipping",
  "Add Shipping"
]);
const labelElements = new Set(["CardAttributeLabel", "Status"]);
const labelAttributes = new Set(["title", "label", "aria-label", "text"]);

function literalTexts(source: string, node: Node): string[] {
  if (node.type === "Literal" && typeof node.value === "string")
    return [node.value];
  if (node.type === "TemplateLiteral") {
    const [quasi] = node.quasis;
    return node.expressions.length || !quasi
      ? [source.slice(node.start, node.end)]
      : [quasi.value.cooked ?? quasi.value.raw];
  }
  if (node.type === "ConditionalExpression")
    return [
      ...literalTexts(source, node.consequent),
      ...literalTexts(source, node.alternate)
    ];
  if (node.type === "ParenthesizedExpression")
    return literalTexts(source, node.expression);
  return [];
}

// A JSX attribute string is its source between the quotes: JSX applies no
// escapes to it.
function attributeTexts(source: string, value: Node): string[] {
  if (value.type === "Literal")
    return [source.slice(value.start + 1, value.end - 1)];
  return literalTexts(
    source,
    value.type === "JSXExpressionContainer" ? value.expression : value
  );
}

export function findUntranslatedUi(source: string): string[] {
  const { program } = parse(source);
  const transNames = new Set<string>();
  for (const node of program.body) {
    if (
      node.type !== "ImportDeclaration" ||
      node.importKind === "type" ||
      !["@lingui/react", "@lingui/react/macro"].includes(node.source.value)
    )
      continue;
    for (const binding of node.specifiers) {
      if (
        binding.type === "ImportSpecifier" &&
        binding.importKind !== "type" &&
        importedName(binding) === "Trans"
      )
        transNames.add(binding.local.name);
      else if (binding.type === "ImportNamespaceSpecifier")
        transNames.add(`${binding.local.name}.Trans`);
    }
  }
  // The tag of an element written with a closing tag; a self-closing element
  // has no message children to translate.
  function elementTag(node: Node | undefined) {
    return node?.type === "JSXElement" && node.closingElement
      ? source.slice(
          node.openingElement.name.start,
          node.openingElement.name.end
        )
      : undefined;
  }
  const issues: string[] = [];
  function visit(node: Node, parent: Node | undefined, translated: boolean) {
    const tag = elementTag(node);
    const insideTrans =
      translated || (tag !== undefined && transNames.has(tag));
    if (!insideTrans) {
      const texts =
        node.type === "JSXText"
          ? [source.slice(node.start, node.end)]
          : node.type === "JSXExpressionContainer" ||
              node.type === "JSXSpreadChild"
            ? literalTexts(source, node.expression)
            : [];
      const parentTag = elementTag(parent) ?? "";
      for (const text of texts) {
        if (
          /\p{L}/u.test(text) &&
          (actionLabels.has(text.trim()) || labelElements.has(parentTag))
        ) {
          const start =
            node.type === "JSXText"
              ? node.start + (leadingSpace.exec(text)?.[0].length ?? 0)
              : node.start;
          issues.push(
            location(source, start, `untranslated label: ${text.trim()}`)
          );
        }
      }
    }
    // Trans translates its message children, not arbitrary child attributes.
    if (node.type === "JSXAttribute" && node.value) {
      const name = source.slice(node.name.start, node.name.end);
      if (
        labelAttributes.has(name) &&
        attributeTexts(source, node.value).some((text) => text.trim())
      )
        issues.push(
          location(source, node.start, `untranslated ${name} attribute`)
        );
    }
    if (
      node.type === "Property" &&
      node.kind === "init" &&
      !node.method &&
      !node.shorthand &&
      ["header", "pluralHeader"].includes(
        keyText(source, node).replaceAll('"', "").replaceAll("'", "")
      ) &&
      literalTexts(source, node.value).some((text) => text.trim())
    ) {
      issues.push(location(source, node.start, "untranslated table header"));
    }
    for (const child of childrenOf(node)) visit(child, node, insideTrans);
  }
  visit(program, undefined, false);
  return issues;
}
