// The walk over a project's own code: every name that means generated code,
// a Restate API or another package, and every call that makes a client.
import ts from "typescript";
import {
  ancestorTag, inArgument, isGeneratedFile, isHead, isMemberName, isTopLevel, memberKey, memberNameOf, nameText, ownerOf, rpcPath, tagOf,
} from "./members.mjs";
import { packageOf, posix } from "./projects.mjs";
import { asBindingOrigin, CONNECT, restateEntry, templateText } from "./trace.mjs";
import { RESTATE, real } from "./wrappers.mjs";

const RESTATE_CLIENT = /^(object|service|workflow)(Send)?Client$/;
const DEFINITIONS = { ServiceDefinition: "service", VirtualObjectDefinition: "object", WorkflowDefinition: "workflow" };

/** Record what the sources of `ctx` use and provide, into its member graph. */
export function walkUses(ctx, wrappers) {
  const { program, checker, sources, record, node, site, sdkOf, aliased, inPackage, isOwnDecl, calleeDecl, calleeName, trace, transportOrigins } = ctx;
  const { foreignUse, manifestFor, isValueUse } = wrappers;

  const isMessageType = (type) => !!type && (type.isUnion() ? type.types : [type]).some((part) => part.getProperty?.("$typeName"));
  const messagesOfType = (type) => (type.isUnion() ? type.types : [type]).flatMap((part) => {
    const property = part.getProperty?.("$typeName");
    const name = property && checker.getTypeOfSymbol(property);
    return name?.isStringLiteral() ? [{ message: name.value, sdk: sdkOf(property.declarations[0]) }] : [];
  });
  const wholeMessage = (expr) => {
    for (const { message, sdk } of messagesOfType(checker.getTypeAtLocation(expr)))
      record(ownerOf(expr), { type: "message", message, sdk, whole: true }, site(expr));
  };
  const enumEntry = (decl, tag) => {
    const [, value, number] = tag.text.match(/(\w+) = (-?\d+);/) ?? [];
    return { type: "enum", enum: ancestorTag(decl, "enum"), value, number: Number(number), sdk: sdkOf(decl) };
  };
  /** `x[key]` with a key only known at run time: any member of x may be read, any method called, any enum value meant. */
  const dynamicMember = (access) => {
    const type = checker.getTypeAtLocation(access.expression);
    if (isMessageType(type)) return wholeMessage(access.expression);
    for (const property of type.getNonNullableType().getProperties()) {
      for (const decl of property.declarations ?? []) {
        const tag = tagOf(decl);
        if (tag?.kind === "rpc") record(ownerOf(access), { type: "rpc", rpc: rpcPath(tag), sdk: sdkOf(decl) }, site(access));
        if (tag?.kind === "enum value") record(ownerOf(access), enumEntry(decl, tag), site(access));
        // A wrapper's member: what its manifest says it uses, as `x.name` would.
        const sf = decl.getSourceFile();
        if (!tag && !isOwnDecl(decl) && !program.isSourceFileDefaultLibrary(sf) && !isGeneratedFile(sf)) foreignUse(access, decl);
      }
    }
  };
  const inTypePosition = (id) => {
    let at = id;
    while (ts.isQualifiedName(at.parent) || (ts.isPropertyAccessExpression(at.parent) && ts.isExpressionWithTypeArguments(at.parent.parent))) at = at.parent;
    return ts.isTypeNode(at.parent) || ts.isExpressionWithTypeArguments(at.parent) || ts.isImportSpecifier(at.parent) ||
      ts.isExportSpecifier(at.parent) || ts.isImportClause(at.parent) || ts.isNamespaceImport(at.parent) || ts.isImportEqualsDeclaration(at.parent);
  };
  const isWrite = (id) => {
    const p = id.parent;
    if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name === id) return true;
    return isMemberName(id) && ts.isBinaryExpression(p.parent) && p.parent.left === p &&
      p.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  };
  /** The property symbol a name means: object-literal keys and destructuring by their type, other names directly. */
  const resolveName = (id) => {
    const p = id.parent;
    if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name === id && ts.isObjectLiteralExpression(p.parent)) {
      const contextual = checker.getContextualType(p.parent);
      if (!contextual) return null;
      for (const part of contextual.isUnion() ? contextual.types : [contextual]) {
        const property = checker.getPropertyOfType(part.getNonNullableType(), id.text);
        if (property) return property;
      }
      return null;
    }
    if (ts.isBindingElement(p) && (p.propertyName ?? p.name) === id && ts.isObjectBindingPattern(p.parent))
      return checker.getPropertyOfType(checker.getTypeAtLocation(p.parent), id.text) ?? null;
    return aliased(checker.getSymbolAtLocation(id)) ?? null;
  };

  function generatedUse(id, decls) {
    const owner = ownerOf(id);
    const ambiguous = decls.length > 1;
    const p = id.parent;
    for (const decl of decls) {
      const tag = tagOf(decl);
      const sdk = sdkOf(decl);
      if (tag.kind === "rpc") {
        const rpc = rpcPath(tag);
        if (p.name === id && p.parent && ts.isObjectLiteralExpression(p.parent)) record(owner, { type: "implements", rpc, sdk }, site(id));
        else if (isMemberName(id) || ts.isBindingElement(p)) record(owner, { type: "rpc", rpc, sdk }, site(id));
      } else if (tag.kind === "field") {
        const [, field, number] = tag.text.match(/(\w+) = (\d+);/) ?? [];
        record(owner, {
          type: "field", message: ancestorTag(decl, "message"), field, number: Number(number),
          access: isWrite(id) ? "write" : "read", sdk, ...(ambiguous && { ambiguous: true }),
        }, site(id));
      } else if (tag.kind === "enum value") {
        record(owner, enumEntry(decl, tag), site(id));
      } else if (tag.kind === "message") {
        record(owner, { type: "message", message: tag.text, sdk }, site(id));
      }
    }
  }

  const restateDefinition = (type) => {
    const alias = type?.aliasSymbol;
    const decl = alias?.declarations?.[0];
    return alias && DEFINITIONS[alias.name] && decl && inPackage(decl, RESTATE) ? { kind: DEFINITIONS[alias.name], args: type.aliasTypeArguments ?? [] } : null;
  };

  function handleCall(call) {
    const decl = calleeDecl(call);
    const owner = ownerOf(call);
    const callee = call.expression;
    const name = calleeName(call);
    const foreign = decl && !isOwnDecl(decl);

    // gRPC clients and where their transport's baseUrl comes from.
    if (foreign && inPackage(decl, CONNECT) && /^create(Promise|Callback)?Client$/.test(name ?? "") && call.arguments.length >= 2) {
      const service = aliased(checker.getSymbolAtLocation(call.arguments[0]))?.declarations?.map(tagOf).find((tag) => tag?.kind === "service");
      if (service) for (const origin of transportOrigins(call.arguments[1])) record(origin.owner ?? owner, { type: "binding", service: service.text, origin: asBindingOrigin(origin) }, site(call));
    }
    // Restate ingress.
    if (foreign && inPackage(decl, RESTATE) && name === "connect" && call.arguments[0]) {
      for (const origin of trace(call.arguments[0], ["url"])) record(origin.owner ?? owner, { type: "binding", service: "restate", origin: asBindingOrigin(origin) }, site(call));
    }
    // Restate definitions this code serves.
    const definition = foreign && restateDefinition(checker.getTypeAtLocation(call));
    if (definition) {
      const [nameType, handlersType] = definition.args;
      const handlers = handlersType ? checker.getPropertiesOfType(handlersType).map((p) => p.name).sort() : [];
      const names = nameType?.isStringLiteral() ? [{ literal: nameType.value }] : nameType && nameType.flags & ts.TypeFlags.TemplateLiteral
        ? [{ pattern: templateText(nameType) }]
        : call.arguments[0] && ts.isObjectLiteralExpression(call.arguments[0]) ? trace(call.arguments[0], ["name"]) : trace(call.arguments[0]);
      // A name the caller passes in: the caller's own call is a definition too, with its name.
      for (const origin of names.filter((origin) => !origin.param)) {
        const { handler: _, ...entry } = restateEntry({ type: "defines", kind: definition.kind, handlers }, origin);
        record(origin.owner ?? owner, entry, site(call));
      }
    }
    // Restate calls: client.handler(...) on a client from ctx/ingress.objectClient(definition, key).
    if (memberNameOf(callee) && decl && inPackage(decl, RESTATE)) {
      const receiverType = checker.getTypeAtLocation(callee.expression).getNonNullableType();
      const typeName = (receiverType.aliasSymbol ?? receiverType.getSymbol())?.name ?? "";
      if (/Client$/.test(typeName)) restateCall(owner, call, callee);
      const method = memberNameOf(callee).text;
      if (/^generic(Call|Send)$/.test(method) && call.arguments[0]) {
        const entry = { type: "restate", handler: null, kind: "generic", ...(method === "genericSend" && { send: true }) };
        const handlers = trace(call.arguments[0], ["method"]).map((origin) => origin.literal ?? null);
        for (const handler of handlers)
          for (const origin of trace(call.arguments[0], ["service"])) record(origin.owner ?? owner, restateEntry({ ...entry, handler }, origin), site(call));
      }
    }
    // A message handed whole to code that is not generated, not ours and has no manifest may read any field.
    if (decl && !isOwnDecl(decl) && !tagOf(decl)) {
      const sf = decl.getSourceFile();
      const lib = program.isSourceFileDefaultLibrary(sf);
      const pkg = lib ? null : packageOf(real(sf.fileName));
      const opaque = lib ? ["stringify", "structuredClone", "assign"].includes(name) : !manifestFor(pkg ?? { dir: "" })?.nodes && !/\/@bufbuild\/protobuf\//.test(posix(sf.fileName)) || ["toJson", "toBinary", "toJsonString", "equals", "clone"].includes(name);
      if (opaque) for (const arg of call.arguments) if (isMessageType(checker.getTypeAtLocation(arg))) wholeMessage(arg);
    }
  }

  function restateCall(owner, call, callee) {
    const handlerName = memberNameOf(callee).text;
    if (/^generic(Call|Send)$/.test(handlerName)) return;
    const clientCalls = trace(callee.expression, [], (inner) => RESTATE_CLIENT.test(calleeName(inner) ?? "") && !!calleeDecl(inner) && inPackage(calleeDecl(inner), RESTATE));
    for (const origin of clientCalls) {
      const handler = /^workflow(Submit|Attach|Output)$/.test(handlerName) ? "run" : handlerName;
      if (!origin.call) {
        record(owner, { type: "restate", service: null, handler, kind: "unknown" }, site(call));
        continue;
      }
      const clientName = calleeName(origin.call);
      const kind = clientName.replace(/(Send)?Client$/, "");
      const entry = { type: "restate", handler, kind, ...(clientName.includes("Send") && { send: true }) };
      for (const service of trace(origin.call.arguments[0], ["name"], undefined, 0, new Set(), origin.env)) record(service.owner ?? origin.owner ?? owner, restateEntry(entry, service), site(call));
    }
  }

  /** `"id"` in `{ "id": id }`: a key like `id` in `{ id: id }`. */
  const isQuotedKey = (n) => (ts.isPropertyAssignment(n.parent) || ts.isMethodDeclaration(n.parent)) && n.parent.name === n && ts.isObjectLiteralExpression(n.parent.parent);
  const isKey = (id) => (ts.isPropertyAssignment(id.parent) || ts.isShorthandPropertyAssignment(id.parent) || ts.isMethodDeclaration(id.parent) ||
    ts.isPropertyDeclaration(id.parent) || ts.isGetAccessor(id.parent) || ts.isSetAccessor(id.parent)) && id.parent.name === id;
  /** A name that means a declaration of this package (an edge of the member graph) or of a package with a manifest. */
  function reference(id, symbol) {
    const decl = aliased(symbol)?.declarations?.[0];
    if (!decl || decl.name === id || ts.isParameter(decl) || ts.isBindingElement(decl)) return;
    const sf = decl.getSourceFile();
    if (isOwnDecl(decl)) {
      const target = isHead(decl) ? memberKey(decl) : ts.isVariableDeclaration(decl) && !isTopLevel(decl) ? null : memberKey(decl);
      const owner = ownerOf(id);
      // A deep ref ("key.*") takes the members too: an object of handlers handed on as a value.
      if (target && target !== owner) node(owner).refs.add(isValueUse(id) ? `${target}.*` : target);
    } else if (!program.isSourceFileDefaultLibrary(sf) && !isGeneratedFile(sf)) foreignUse(id, decl);
  }

  /**
   * A value given to a place of a declared type: each member of the type
   * reaches the value's member of that name, and so on through their types and
   * type arguments. The value's path there needs no following: every place
   * that changes its type links the two.
   * ponytail: four levels down, and no link through `any`, `unknown` or what a
   * signature returns; such a value's members are reached only as before.
   */
  function reaches(to, from, depth = 0) {
    const args = (type) => (type.objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(type) : type.aliasTypeArguments) ?? [];
    for (const part of to.isUnion() ? to.types : [to]) {
      const target = part.getNonNullableType();
      if (target === from || !(target.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) || depth > 3) continue;
      args(target).forEach((arg, i) => args(from)[i] && reaches(arg, args(from)[i], depth + 1));
      for (const property of checker.getPropertiesOfType(target)) {
        const declared = (property.declarations ?? []).filter(isOwnDecl);
        const given = declared.length ? checker.getPropertyOfType(from, property.name) : undefined;
        if (!given) continue;
        for (const impl of (given.declarations ?? []).filter(isOwnDecl))
          for (const decl of declared) if (memberKey(decl) !== memberKey(impl)) node(memberKey(decl)).aliases.add(memberKey(impl));
        reaches(checker.getTypeOfSymbol(property), checker.getTypeOfSymbol(given), depth + 1);
      }
    }
  }

  for (const sf of sources) {
    const visit = (n) => {
      if (ts.isExpression(n) && !ts.isObjectLiteralExpression(n) && !inTypePosition(n)) {
        const to = checker.getContextualType(n);
        if (to) reaches(to, checker.getTypeAtLocation(n));
      }
      if ((ts.isIdentifier(n) || (ts.isStringLiteralLike(n) && (isMemberName(n) || isQuotedKey(n)))) && !inTypePosition(n)) {
        const symbol = resolveName(n);
        const generated = (symbol?.declarations ?? []).filter((decl) => tagOf(decl));
        if (generated.length) generatedUse(n, generated);
        else if (!isKey(n)) reference(n, symbol);
        // `{ handler }` is a key and a reference to `handler` at once.
        if (ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n) reference(n, checker.getShorthandAssignmentValueSymbol(n.parent));
      }
      if (ts.isCallExpression(n)) handleCall(n);
      if ((ts.isSpreadAssignment(n) || ts.isSpreadElement(n)) && isMessageType(checker.getTypeAtLocation(n.expression))) wholeMessage(n.expression);
      if (ts.isElementAccessExpression(n) && !memberNameOf(n) && !ts.isNumericLiteral(n.argumentExpression)) dynamicMember(n);
      // An object literal implementing an interface declared here: the interface member reaches the implementation.
      if ((ts.isPropertyAssignment(n) || ts.isMethodDeclaration(n) || ts.isShorthandPropertyAssignment(n)) && ts.isObjectLiteralExpression(n.parent) &&
        !inArgument(n.parent) && n.name && !ts.isComputedPropertyName(n.name)) {
        const contextual = checker.getContextualType(n.parent);
        const parts = !contextual ? [] : contextual.isUnion() ? contextual.types : [contextual];
        for (const decl of parts.flatMap((part) => checker.getPropertyOfType(part.getNonNullableType(), nameText(n.name))?.declarations ?? [])) {
          if (!isOwnDecl(decl) || decl === n) continue;
          const from = memberKey(decl);
          const to = memberKey(n);
          if (from !== to) node(from).aliases.add(to);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
}
