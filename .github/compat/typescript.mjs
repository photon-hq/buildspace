// The TypeScript parser some checks read source with. Only their check jobs
// install it (public-routes/package.json); Plan does not, so a check loads the
// module that needs it inside `evaluate`.
import { createRequire } from "node:module";

export const ts = createRequire(new URL("./public-routes/package.json", import.meta.url))("typescript");

/** An expression without the parentheses, type assertions and `await` around it. */
export const unwrap = (node) => {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
    || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node) || ts.isAwaitExpression(node))) node = node.expression;
  return node;
};
