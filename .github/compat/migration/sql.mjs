// What a PostgreSQL migration removes, read with Postgres's own parser
// (libpg-query). Only removals matter here: the org-wide Squawk check
// (photon-hq/.github check-postgres-migrations.yml) reports renames, type
// changes, constraints and locks on its own.
import { parse, parsePlPgSQL } from "libpg-query";

const qualified = (names) => names.length > 1 ? names.join(".") : `public.${names[0]}`;
const strings = (list) => list.map((item) => item.String.sval);
const relation = (node) => `${node.schemaname || "public"}.${node.relname}`;

/** The 1-based line of the first token at or after `offset`, past blanks and comments. */
function lineAt(sql, offset) {
  const rest = sql.slice(offset);
  const skipped = /^(?:\s+|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*/.exec(rest)[0].length;
  return sql.slice(0, offset + skipped).split("\n").length;
}

/** The SQL statements inside a DO block, or undefined when one is built at run time. */
async function doBlock(node) {
  const body = node.args.find((arg) => arg.DefElem.defname === "as")?.DefElem.arg.String.sval;
  if (body === undefined) return undefined;
  const fn = await parsePlPgSQL(`CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $compat$${body}$compat$`);
  const queries = [];
  let dynamic = false;
  JSON.stringify(fn, (key, value) => {
    if (value?.PLpgSQL_stmt_execsql) queries.push(value.PLpgSQL_stmt_execsql.sqlstmt.PLpgSQL_expr.query);
    if (value?.PLpgSQL_stmt_dynexecute) dynamic = true;
    return value;
  });
  return dynamic ? undefined : queries;
}

/** One statement's removals: [{ op, table?, column?, type? }], or [{ op: "dynamic" }]. */
async function removals(stmt) {
  const [[kind, node]] = Object.entries(stmt);
  switch (kind) {
    case "DropStmt":
      if (node.removeType === "OBJECT_TABLE") return node.objects.map((object) => ({ op: "drop-table", table: qualified(strings(object.List.items)) }));
      if (node.removeType === "OBJECT_TYPE") return node.objects.map((object) => ({ op: "drop-type", type: qualified(strings(object.TypeName.names)) }));
      return [];
    case "AlterTableStmt":
      if (node.objtype !== "OBJECT_TABLE") return [];
      return node.cmds.filter((cmd) => cmd.AlterTableCmd.subtype === "AT_DropColumn")
        .map((cmd) => ({ op: "drop-column", table: relation(node.relation), column: cmd.AlterTableCmd.name }));
    case "RenameStmt":
      return node.renameType === "OBJECT_TYPE" ? [{ op: "rename-type", type: qualified(strings(node.object.List.items)), to: qualified([...strings(node.object.List.items).slice(0, -1), node.newname]) }] : [];
    case "CreateEnumStmt":
      return [{ op: "create-enum", type: qualified(strings(node.typeName)), values: strings(node.vals) }];
    case "DoStmt": {
      const queries = await doBlock(node);
      if (!queries) return [{ op: "dynamic" }];
      const found = [];
      for (const query of queries) {
        // A PL/pgSQL expression may use variables Postgres's SQL parser rejects.
        const tree = await parse(query).catch(() => undefined);
        if (!tree) found.push({ op: "dynamic" });
        for (const { stmt: inner } of tree?.stmts ?? []) found.push(...await removals(inner));
      }
      return found;
    }
    default:
      return [];
  }
}

/**
 * What a migration file removes, each with its line: drop-table, drop-column,
 * drop-type, enum (a type rebuilt with fewer or other values, as drizzle-kit
 * writes a value's removal) and dynamic (SQL the check cannot read). Throws
 * when the file does not parse.
 */
export async function migrationRemovals(sql) {
  const tree = await parse(sql);
  const found = [];
  for (const { stmt, stmt_location: offset = 0 } of tree.stmts) {
    const line = lineAt(sql, offset);
    for (const removal of await removals(stmt)) found.push({ ...removal, line });
  }
  // drizzle-kit rebuilds an enum without a value: RENAME TYPE t TO t_old (or
  // DROP TYPE t after moving its columns to text), CREATE TYPE t, DROP TYPE
  // t_old. That is one change, the enum's new values, not a drop and a rename.
  const rebuilt = new Set(found.filter((entry) => entry.op === "create-enum").map((entry) => entry.type));
  const set = (op) => found.filter((entry) => entry.op === op);
  const aside = new Set(set("rename-type").filter((entry) => rebuilt.has(entry.type)).map((entry) => entry.to));
  const replaced = new Set([...set("rename-type"), ...set("drop-type")].filter((entry) => rebuilt.has(entry.type)).map((entry) => entry.type));
  return found.flatMap((entry, index) => {
    if (entry.op === "create-enum") return replaced.has(entry.type) ? [{ op: "enum", type: entry.type, values: entry.values, line: entry.line }] : [];
    // Renaming a type away is how drizzle-kit begins a rebuild; any other rename is Squawk's.
    if (entry.op === "rename-type") return [];
    // Dropping the old type before its recreation is the rebuild; dropping the recreated one is a removal.
    const recreated = found.slice(index + 1).some((later) => later.op === "create-enum" && later.type === entry.type);
    if (entry.op === "drop-type" && (aside.has(entry.type) || (replaced.has(entry.type) && recreated))) return [];
    return [entry];
  });
}
