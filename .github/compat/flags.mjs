// The feature flags a repository declares with `defineFlag`, the export of the
// organization's flag package (its `/define` module), read from the source's
// syntax alone: nothing is installed or run. One form is read, an imported
// `defineFlag` called with literals; anything else is returned as unreadable.
import { ts, unwrap } from "./typescript.mjs";

const MODULE = /^@photon-hq\/[a-z0-9-]+\/define$/;
const FIELDS = new Set(["key", "owner", "expires", "requires"]);

const text = (node) => ts.isStringLiteralLike(unwrap(node)) ? unwrap(node).text : undefined;
const list = (node) => {
  const entries = ts.isArrayLiteralExpression(unwrap(node)) ? unwrap(node).elements.map(text) : [undefined];
  return entries.includes(undefined) ? undefined : entries;
};

/** Whether an import or export of the module names what it takes, so a `defineFlag` among it is seen by name. */
const named = (node) => ts.isLiteralTypeNode(node)
  || (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause))
  || (ts.isImportDeclaration(node) && !node.importClause?.name && !(node.importClause?.namedBindings && ts.isNamespaceImport(node.importClause.namedBindings)));

/**
 * The flags `files` declare; `read(path)` gives a file's text:
 *
 *   { flags: [{ key, owner?, expires?, requires, file, line }],
 *     unreadable: [{ kind, field?, key?, file, line }] }
 *
 * `kind`: "flag-not-literal", the value of `field` is not a literal;
 * "flag-not-object", the definition is a variable, or has a spread or a
 * computed name; "flag-not-direct", `defineFlag` is used other than by
 * importing it by name and calling it, so it may declare flags anywhere.
 */
export async function flagsAt({ files, read }) {
  const flags = [];
  const unreadable = [];
  for (const file of files) {
    const source = ts.createSourceFile(file, await read(file), ts.ScriptTarget.Latest, true);
    const at = (node) => ({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });

    const declaration = (call) => {
      const spec = call.arguments[0] && unwrap(call.arguments[0]);
      if (!spec || !ts.isObjectLiteralExpression(spec)) return unreadable.push({ kind: "flag-not-object", ...at(call) });
      const flag = { requires: [] };
      const missed = [];
      for (const property of spec.properties) {
        const field = property.name && !ts.isComputedPropertyName(property.name) ? property.name.text : undefined;
        if (field === undefined) missed.push({ kind: "flag-not-object", ...at(property) });
        if (!FIELDS.has(field)) continue;
        const value = ts.isPropertyAssignment(property) ? (field === "requires" ? list : text)(property.initializer) : undefined;
        if (value === undefined) missed.push({ kind: "flag-not-literal", field, ...at(property) });
        else flag[field] = value;
      }
      unreadable.push(...missed.map((entry) => ({ ...entry, key: flag.key })));
      if (flag.key !== undefined) flags.push({ ...flag, ...at(call) });
    };

    const visit = (node) => {
      const { parent } = node;
      if (node.text === "defineFlag") {
        if (ts.isCallExpression(parent) && parent.expression === node) declaration(parent);
        else if (!(ts.isImportSpecifier(parent) && !parent.propertyName) && !ts.isTypeQueryNode(parent)) unreadable.push({ kind: "flag-not-direct", ...at(node) });
      } else if (ts.isStringLiteralLike(node) && MODULE.test(node.text) && !named(parent)) {
        unreadable.push({ kind: "flag-not-direct", ...at(node) });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { flags, unreadable };
}
