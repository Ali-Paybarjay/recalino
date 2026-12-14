// P12-13 AC-9: the checker rules on a build output. Rule 5 (the reverse rule) reads call sites of
// the claim destinations from the output itself, not from the source graph: a destination is
// found by a string literal that occurs only inside its definition, and a call is a call
// expression that resolves, through scope or through the bundler's module exports, to that
// definition. A definition alone, or a call inside a destination's own body, is not a call.
// Rule 2 counts a marker only in executable code the output's entrypoint reaches (class Reach).
import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import ts from "typescript";
import { COMMIT_SHA, canonicalJson, MARKER_PREFIX, PLACEHOLDER, sha256 } from "./common.ts";
import type { RunRecord } from "./generate.ts";
import {
  DESTINATION_MODULE,
  listHashHolds,
  type RunnerList,
  type SourceTree,
} from "./runner-contexts.ts";

/** One function of the build: an entrypoint with the executable files it loads. */
export interface OutputUnit {
  /** The page key, e.g. "/api/jobs/run/route". */
  id: string;
  group: string;
  runtime: string;
  entry: string;
  /** Absolute paths of the entrypoint, its chunks and the runtime it loads; no source maps. */
  files: string[];
}

export const CRON_OUTPUT = "/api/jobs/run/route";

/** String literals that occur once in the destination module, inside one destination each. */
export const FINGERPRINTS = {
  runDueJobs: "job_requeued",
  claimJobs: "Invalid job target",
} as const;
type Destination = keyof typeof FINGERPRINTS;

/** The fingerprints still hold for this commit's source (checked on every run). */
export function fingerprintProblems(tree: SourceTree): string[] {
  const text = tree.read(DESTINATION_MODULE);
  if (text === undefined) return [`${DESTINATION_MODULE}: missing`];
  const source = ts.createSourceFile(DESTINATION_MODULE, text, ts.ScriptTarget.Latest, true);
  const problems: string[] = [];
  for (const [destination, literal] of Object.entries(FINGERPRINTS)) {
    const owners: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isStringLiteralLike(node) && node.text === literal) {
        let owner: ts.Node | undefined = node.parent;
        while (owner && !ts.isFunctionDeclaration(owner)) owner = owner.parent;
        owners.push(owner && ts.isFunctionDeclaration(owner) ? (owner.name?.text ?? "?") : "?");
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (owners.length !== 1 || owners[0] !== destination)
      problems.push(
        `fingerprint "${literal}" is not unique to ${destination}: ${owners.join(", ")}`,
      );
  }
  return problems;
}

export interface Reader {
  read(path: string): string | undefined;
}

interface ParsedFile {
  path: string;
  text: string;
  source: ts.SourceFile | undefined;
}

class OutputFiles {
  private readonly cache = new Map<string, ParsedFile | null>();
  // A plain field, not a parameter property: node runs this file with type stripping only.
  private readonly reader: Reader;

  constructor(reader: Reader) {
    this.reader = reader;
  }

  text(path: string): string | undefined {
    return this.file(path, false)?.text;
  }

  parsed(path: string): ts.SourceFile | undefined {
    return this.file(path, true)?.source;
  }

  private file(path: string, parse: boolean): ParsedFile | null {
    let file = this.cache.get(path);
    if (file === undefined) {
      const text = this.reader.read(path);
      file = text === undefined ? null : { path, text, source: undefined };
      this.cache.set(path, file);
    }
    if (file && parse && !file.source)
      file.source = ts.createSourceFile(
        path,
        file.text,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.JS,
      );
    return file;
  }
}

const isFunctionLike = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(node) ||
  ts.isFunctionExpression(node) ||
  ts.isArrowFunction(node) ||
  ts.isMethodDeclaration(node) ||
  ts.isGetAccessor(node) ||
  ts.isSetAccessor(node) ||
  ts.isConstructorDeclaration(node);

const isLiteralId = (node: ts.Node | undefined): node is ts.NumericLiteral | ts.StringLiteral =>
  node !== undefined && (ts.isNumericLiteral(node) || ts.isStringLiteral(node));

function unwrapCallee(expression: ts.Expression): ts.Expression {
  let current = expression;
  for (;;) {
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (
      ts.isBinaryExpression(current) &&
      current.operatorToken.kind === ts.SyntaxKind.CommaToken
    )
      current = current.right;
    else return current;
  }
}

function within(outer: ts.Node, inner: ts.Node): boolean {
  return outer.pos <= inner.pos && inner.end <= outer.end;
}

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function bindsName(binding: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(binding)) return binding.text === name;
  return binding.elements.some(
    (element) => !ts.isOmittedExpression(element) && bindsName(element.name, name),
  );
}

const isLexical = (list: ts.VariableDeclarationList) =>
  (list.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== 0;

/** let, const, function and class among a block's own statements (and var there too). */
function declaresAmong(statements: ts.NodeArray<ts.Statement>, name: string): boolean {
  return statements.some((statement) => {
    if (ts.isVariableStatement(statement))
      return statement.declarationList.declarations.some((declaration) =>
        bindsName(declaration.name, name),
      );
    const declared = ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement);
    return declared && statement.name?.text === name;
  });
}

/** `var` anywhere in a function body, outside nested functions and classes. */
function declaresVar(body: ts.Node, name: string): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (node !== body && (isFunctionLike(node) || ts.isClassLike(node))) return;
    if (
      ts.isVariableDeclarationList(node) &&
      !isLexical(node) &&
      node.declarations.some((declaration) => bindsName(declaration.name, name))
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(body);
  return found;
}

/** A node that opens a scope: a function, a block, a catch clause or a for loop. */
const isScoping = (node: ts.Node) =>
  isFunctionLike(node) ||
  ts.isBlock(node) ||
  ts.isCatchClause(node) ||
  ts.isForStatement(node) ||
  ts.isForInStatement(node) ||
  ts.isForOfStatement(node);

/**
 * Names a scope node declares itself. A function: its parameters, its own name (a function
 * expression), `var` anywhere in its body outside nested functions, and let, const, function and
 * class among its body's own statements. A block: let, const, function and class among its own
 * statements, not in blocks inside it. A catch clause: its variable. A for loop: a let or const
 * in its head. A let in an inner block is that block's, not the function's.
 */
function declares(scope: ts.Node, name: string): boolean {
  if (ts.isCatchClause(scope))
    return (
      scope.variableDeclaration !== undefined && bindsName(scope.variableDeclaration.name, name)
    );
  if (ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope)) {
    const head = scope.initializer;
    return (
      head !== undefined &&
      ts.isVariableDeclarationList(head) &&
      isLexical(head) &&
      head.declarations.some((declaration) => bindsName(declaration.name, name))
    );
  }
  if (ts.isBlock(scope))
    return scope.statements.some((statement) => {
      if (ts.isVariableStatement(statement))
        return (
          isLexical(statement.declarationList) &&
          statement.declarationList.declarations.some((declaration) =>
            bindsName(declaration.name, name),
          )
        );
      const declared = ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement);
      return declared && statement.name?.text === name;
    });
  if (!isFunctionLike(scope)) return false;
  for (const parameter of scope.parameters) if (bindsName(parameter.name, name)) return true;
  if (ts.isFunctionExpression(scope) && scope.name?.text === name) return true;
  const body = scope.body;
  if (!body || !ts.isBlock(body)) return false;
  return declaresAmong(body.statements, name) || declaresVar(body, name);
}

/** The node whose scope a name declared at or above `from` lives in. */
function scopeOf(from: ts.Node, name: string): ts.Node | undefined {
  for (let current: ts.Node | undefined = from; current; current = current.parent)
    if (ts.isSourceFile(current) || (isScoping(current) && declares(current, name))) return current;
  return undefined;
}

/**
 * A scope between the call and the definition's scope binds the same name again. The scope's own
 * body, and a block that holds the definition itself, do not count.
 */
function shadowed(call: ts.Node, scope: ts.Node, name: string, definition: ts.Node): boolean {
  for (let current = call.parent; current && current !== scope; current = current.parent) {
    if (current.parent === scope && ts.isBlock(current)) continue;
    if (within(current, definition)) continue;
    if (isScoping(current) && declares(current, name)) return true;
  }
  return false;
}

interface Definition {
  destination: Destination;
  file: string;
  node: ts.Node;
  /** The local binding, when the definition has one. */
  name: string | undefined;
  /** The node whose scope the binding lives in. */
  scope: ts.Node | undefined;
  /** The bundler module id around the definition. */
  module: string | undefined;
}

export interface CallSite {
  destination: Destination;
  file: string;
  line: number;
}

interface Factory {
  id: string;
  factory: ts.FunctionLikeDeclaration;
}

/** A bundler module factory: `<id>: (module, exports, require) => {...}`. */
function asFactory(node: ts.Node): Factory | undefined {
  if (
    ts.isPropertyAssignment(node) &&
    isLiteralId(node.name) &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
  )
    return { id: node.name.text, factory: node.initializer };
  return undefined;
}

function moduleFactory(node: ts.Node): Factory | undefined {
  for (let current = node.parent; current; current = current.parent) {
    const factory = asFactory(current);
    if (factory) return factory;
  }
  return undefined;
}

function factories(source: ts.SourceFile): Factory[] {
  const found: Factory[] = [];
  const visit = (node: ts.Node) => {
    const factory = asFactory(node);
    if (factory) {
      found.push(factory);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function requireParam(factory: ts.FunctionLikeDeclaration): string | undefined {
  const parameter = factory.parameters[2]?.name;
  return parameter && ts.isIdentifier(parameter) ? parameter.text : undefined;
}

/** Export getters of a module factory: `require.d(exports, { key: () => target })`. */
function exportGetters(
  factory: ts.FunctionLikeDeclaration,
): Array<{ key: string; returns: ts.Expression }> {
  const found: Array<{ key: string; returns: ts.Expression }> = [];
  const visit = (node: ts.Node) => {
    const map = ts.isCallExpression(node) ? node.arguments[1] : undefined;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "d" &&
      node.arguments.length === 2 &&
      map &&
      ts.isObjectLiteralExpression(map)
    ) {
      for (const property of map.properties) {
        if (!ts.isPropertyAssignment(property)) continue;
        const named = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name);
        const key = named ? property.name.text : undefined;
        const getter = property.initializer;
        let returns: ts.Expression | undefined;
        if (ts.isArrowFunction(getter) && !ts.isBlock(getter.body)) returns = getter.body;
        else if (
          (ts.isFunctionExpression(getter) || ts.isArrowFunction(getter)) &&
          ts.isBlock(getter.body)
        ) {
          const [statement] = getter.body.statements;
          if (statement && ts.isReturnStatement(statement) && statement.expression)
            returns = statement.expression;
        }
        if (key && returns) found.push({ key, returns: unwrapCallee(returns) });
      }
    }
    ts.forEachChild(node, visit);
  };
  if (factory.body) visit(factory.body);
  return found;
}

/** The module id a `require(<id>)` call names, when the callee is the factory's require. */
function requiredId(expression: ts.Expression, req: string | undefined): string | undefined {
  const call = unwrapCallee(expression);
  if (
    req &&
    ts.isCallExpression(call) &&
    ts.isIdentifier(call.expression) &&
    call.expression.text === req &&
    call.arguments.length === 1 &&
    isLiteralId(call.arguments[0])
  )
    return call.arguments[0].text;
  return undefined;
}

/** Local names a module factory binds to `require(<id>)`. */
function requiredModules(factory: ts.FunctionLikeDeclaration): Map<string, string> {
  const required = new Map<string, string>();
  const req = requireParam(factory);
  if (!req || !factory.body) return required;
  const visit = (node: ts.Node) => {
    let name: string | undefined;
    let value: ts.Expression | undefined;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      name = node.name.text;
      value = node.initializer;
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      name = node.left.text;
      value = node.right;
    }
    const id = value ? requiredId(value, req) : undefined;
    if (name && id) required.set(name, id);
    ts.forEachChild(node, visit);
  };
  visit(factory.body);
  return required;
}

function definitionOf(destination: Destination, file: string, node: ts.Node): Definition {
  let name: string | undefined;
  let scopeFrom: ts.Node = node.parent;
  const parent = node.parent;
  if (ts.isFunctionDeclaration(node) && node.name) name = node.name.text;
  else if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
    name = parent.name.text;
    scopeFrom = parent.parent;
  } else if (
    parent &&
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isIdentifier(parent.left)
  ) {
    name = parent.left.text;
    scopeFrom = parent;
  }
  const scope = name ? scopeOf(scopeFrom, name) : undefined;
  return { destination, file, node, name, scope, module: moduleFactory(node)?.id };
}

/** Every claim destination call in a set of output files (rule 5), with the definitions found. */
export function findClaimCalls(
  files: readonly string[],
  reader: Reader | OutputFiles,
): { calls: CallSite[]; definitions: number } {
  const output = reader instanceof OutputFiles ? reader : new OutputFiles(reader);
  const entries = Object.entries(FINGERPRINTS) as Array<[Destination, string]>;
  const definitions: Definition[] = [];
  for (const file of files) {
    const text = output.text(file);
    if (text === undefined) continue;
    const hits = entries.filter(([, literal]) => text.includes(literal));
    if (hits.length === 0) continue;
    const visit = (node: ts.Node) => {
      const hit = ts.isStringLiteralLike(node)
        ? hits.find(([, literal]) => node.text === literal)
        : undefined;
      if (hit) {
        let owner: ts.Node | undefined = node.parent;
        while (owner && !isFunctionLike(owner)) owner = owner.parent;
        if (owner) definitions.push(definitionOf(hit[0], file, owner));
      }
      ts.forEachChild(node, visit);
    };
    visit(output.parsed(file) as ts.SourceFile);
  }
  // Export keys of each destination, per bundler module id, followed through re-exports.
  const exported = new Map<string, Destination>();
  for (const definition of definitions) {
    const factory = definition.name ? moduleFactory(definition.node)?.factory : undefined;
    if (!factory || !definition.module) continue;
    for (const getter of exportGetters(factory))
      if (ts.isIdentifier(getter.returns) && getter.returns.text === definition.name)
        exported.set(`${definition.module}#${getter.key}`, definition.destination);
  }
  const calls: CallSite[] = [];
  const inDefinition = (file: string, node: ts.Node) =>
    definitions.some((definition) => definition.file === file && within(definition.node, node));
  // Calls through a local binding, in the definition's own scope.
  for (const definition of definitions) {
    const { name, scope } = definition;
    if (!name || !scope) continue;
    const source = output.parsed(definition.file) as ts.SourceFile;
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = unwrapCallee(node.expression);
        if (
          ts.isIdentifier(callee) &&
          callee.text === name &&
          !inDefinition(definition.file, node) &&
          !shadowed(node, scope, name, definition.node)
        )
          calls.push({
            destination: definition.destination,
            file: definition.file,
            line: lineOf(source, node),
          });
      }
      ts.forEachChild(node, visit);
    };
    visit(scope);
  }
  // Calls through `require(<id>).<key>` in other modules; re-exports extend the map until stable.
  const candidates = () => {
    const ids = [...new Set([...exported.keys()].map((key) => key.split("#")[0]))];
    return files.filter((file) => {
      const text = output.text(file);
      return (
        text !== undefined &&
        ids.some((id) => text.includes(`(${id})`) || text.includes(`("${id}")`))
      );
    });
  };
  for (let size = -1; size !== exported.size; ) {
    size = exported.size;
    for (const file of candidates()) {
      for (const factory of factories(output.parsed(file) as ts.SourceFile)) {
        const required = requiredModules(factory.factory);
        for (const getter of exportGetters(factory.factory)) {
          const target = getter.returns;
          if (!ts.isPropertyAccessExpression(target) || !ts.isIdentifier(target.expression))
            continue;
          const id = required.get(target.expression.text);
          const destination = id ? exported.get(`${id}#${target.name.text}`) : undefined;
          if (destination) exported.set(`${factory.id}#${getter.key}`, destination);
        }
      }
    }
  }
  for (const file of candidates()) {
    const source = output.parsed(file) as ts.SourceFile;
    for (const factory of factories(source)) {
      const required = requiredModules(factory.factory);
      const req = requireParam(factory.factory);
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          const callee = unwrapCallee(node.expression);
          let destination: Destination | undefined;
          if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
            let key: string | undefined;
            if (ts.isPropertyAccessExpression(callee)) key = callee.name.text;
            else if (ts.isStringLiteralLike(callee.argumentExpression))
              key = callee.argumentExpression.text;
            const object = unwrapCallee(callee.expression);
            const id = ts.isIdentifier(object)
              ? required.get(object.text)
              : requiredId(object, req);
            if (id && key) destination = exported.get(`${id}#${key}`);
          }
          if (destination && !inDefinition(file, node))
            calls.push({ destination, file, line: lineOf(source, node) });
        }
        ts.forEachChild(node, visit);
      };
      if (factory.factory.body) visit(factory.factory.body);
    }
  }
  const unique = new Map(
    calls.map((call) => [`${call.file}:${call.line}:${call.destination}`, call]),
  );
  return { calls: [...unique.values()], definitions: definitions.length };
}

interface MarkerLiteral {
  node: ts.StringLiteralLike;
  value: string;
  line: number;
}

/** Marker string literals of a file (comments, regular expressions and maps are not literals). */
function markerLiterals(path: string, output: OutputFiles): MarkerLiteral[] {
  const text = output.text(path);
  if (text === undefined || !text.includes(MARKER_PREFIX)) return [];
  const source = output.parsed(path) as ts.SourceFile;
  const found: MarkerLiteral[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) && node.text.startsWith(MARKER_PREFIX))
      found.push({
        node,
        value: node.text.slice(MARKER_PREFIX.length),
        line: lineOf(source, node),
      });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Marker string literals in executable code (comments, regular expressions and maps not counted). */
export function markerValues(path: string, reader: Reader | OutputFiles): string[] {
  const output = reader instanceof OutputFiles ? reader : new OutputFiles(reader);
  return markerLiterals(path, output).map((marker) => marker.value);
}

// Rule 2's reach. Assumptions about the bundler's server output (webpack, as `next build --webpack`
// writes it), the same for stage A and stage C because both read the files of the same build:
// (1) every module is a factory `<literal id>: (module, exports, require) => {...}` (or a method
// with a literal name) in the entrypoint or in a file it loads, and no two factories of one output
// share an id (module_id_duplicate, and nothing is taken to run); (2) the entrypoint's own bootstrap
// code, outside the factories, starts its first module by `<runtime>.s = <literal id>`: the only
// `.s = …` outside the factories, on the one name bound to `require("…webpack-runtime.js")`, the
// only argument of a call of that name (`t(t.s=id)`), in code the bootstrap reaches, and naming a
// factory of the output's files. Anything else (no start, a start that is not a literal, two
// starts, a start on another object, one not given to the runtime call, one in a function nothing
// references, one that names no factory) fails (entry_root_unknown) and nothing is taken to run;
// a number in any other bootstrap call is not a start; (3) a factory loads another module by
// a call through its own third parameter (not a name that only matches it), with the module id as
// a literal: `r(id)`, `r.t(id, mode)`, `r.bind(r, id)` or `r.t.bind(r, id, mode)`, and only the id
// argument counts; a chunk id in `r.e(id)`, a mode number or a string in another helper call is
// not a load; (4) a load counts only in code the module reaches, by the same rule as a marker
// below. A call the analysis does not classify loads nothing, so a module no load reached does not
// run and its markers do not count. Inside a running module a marker counts when every function,
// class or variable that holds it is referenced, outside itself and not shadowed, from code that
// counts in turn; an object or array literal that is a variable's value is such a holder, so a
// function inside it counts only when that variable is read; any other anonymous function (a
// callback, an export getter) counts with the code around it. Control flow inside a reached
// function is not weighed. A let or const in a block binds the name in that block only. A marker outside every factory
// counts only in the entrypoint file.

/** A module factory, as a property with a function value or as a method with a literal name. */
function asModuleFactory(node: ts.Node): Factory | undefined {
  const factory = asFactory(node);
  if (factory) return factory;
  if (ts.isMethodDeclaration(node) && isLiteralId(node.name) && node.body)
    return { id: node.name.text, factory: node };
  return undefined;
}

/** The outermost module factory around a node: a bundler's module table is never nested. */
function outermostFactory(node: ts.Node): Factory | undefined {
  let found: Factory | undefined;
  for (let current = node.parent; current; current = current.parent) {
    const factory = asModuleFactory(current);
    if (factory) found = factory;
  }
  return found;
}

const isName = (node: ts.Node | undefined, name: string) =>
  node !== undefined && ts.isIdentifier(node) && node.text === name;

/**
 * The module id a call loads through the require name `req`, in the four shapes the server output
 * writes: `r(id)`, `r.t(id, mode)`, `r.bind(r, id)` and `r.t.bind(r, id, mode)`. Only the
 * argument that is the module id counts; whether `req` is the factory's own is checked apart.
 */
function loadedId(call: ts.CallExpression, req: string): string | undefined {
  const callee = call.expression;
  const [first, second] = call.arguments;
  if (isName(callee, req))
    return call.arguments.length === 1 && isLiteralId(first) ? first.text : undefined;
  if (!ts.isPropertyAccessExpression(callee)) return undefined;
  const property = callee.name.text;
  if (property === "t" && isName(callee.expression, req))
    return isLiteralId(first) ? first.text : undefined;
  if (property !== "bind" || !isName(first, req) || !isLiteralId(second)) return undefined;
  const target = callee.expression;
  if (isName(target, req)) return call.arguments.length === 2 ? second.text : undefined;
  if (
    ts.isPropertyAccessExpression(target) &&
    target.name.text === "t" &&
    isName(target.expression, req)
  )
    return second.text;
  return undefined;
}

function isReferenceName(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent)) return parent.expression === node;
  if (
    (ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isGetAccessor(parent) ||
      ts.isSetAccessor(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent)) &&
    parent.name === node
  )
    return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  if (
    ts.isLabeledStatement(parent) ||
    ts.isBreakStatement(parent) ||
    ts.isContinueStatement(parent)
  )
    return false;
  return true;
}

interface Holder {
  name: string;
  /** The declaration (or assignment), whose own text does not count as a reference. */
  declaration: ts.Node;
  scopeFrom: ts.Node;
}

/**
 * The name a node is held by when it is a named function or class, or a variable's literal: a
 * string, a function, a class, or an object or array literal (class B, rework 6: a function inside
 * such a literal counts only when the variable is read).
 */
function holderOf(node: ts.Node): Holder | undefined {
  if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name)
    return { name: node.name.text, declaration: node, scopeFrom: node.parent };
  const value =
    ts.isStringLiteralLike(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isClassExpression(node) ||
    ts.isObjectLiteralExpression(node) ||
    ts.isArrayLiteralExpression(node);
  if (!value) return undefined;
  let outer: ts.Node = node;
  while (ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
  const parent = outer.parent;
  if (
    ts.isVariableDeclaration(parent) &&
    parent.initializer === outer &&
    ts.isIdentifier(parent.name)
  )
    return { name: parent.name.text, declaration: parent, scopeFrom: parent.parent };
  if (
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    parent.right === outer &&
    ts.isIdentifier(parent.left)
  )
    return { name: parent.left.text, declaration: parent, scopeFrom: parent };
  return undefined;
}

/** `require("…webpack-runtime.js")`: the call that loads the bundler's runtime in an entrypoint. */
function isRuntimeRequire(node: ts.Node): node is ts.CallExpression {
  const [argument] = ts.isCallExpression(node) ? node.arguments : [];
  return (
    ts.isCallExpression(node) &&
    isName(node.expression, "require") &&
    node.arguments.length === 1 &&
    argument !== undefined &&
    ts.isStringLiteralLike(argument) &&
    /(^|\/)webpack-runtime\.js$/.test(argument.text)
  );
}

/** The left side of a start: `<object>.s` or `<object>["s"]`, on any object. */
function isStartTarget(
  node: ts.Expression,
): node is ts.PropertyAccessExpression | ts.ElementAccessExpression {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === "s";
  return (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLike(node.argumentExpression) &&
    node.argumentExpression.text === "s"
  );
}

/** The variable a runtime load is the whole value of: `var t = require("…webpack-runtime.js")`. */
function runtimeBinding(
  load: ts.CallExpression,
): (ts.VariableDeclaration & { name: ts.Identifier }) | undefined {
  let value: ts.Node = load;
  while (ts.isParenthesizedExpression(value.parent)) value = value.parent;
  const parent = value.parent;
  return ts.isVariableDeclaration(parent) &&
    parent.initializer === value &&
    ts.isIdentifier(parent.name)
    ? (parent as ts.VariableDeclaration & { name: ts.Identifier })
    : undefined;
}

class Reach {
  private readonly output: OutputFiles;
  private readonly factoriesOf = new Map<string, Factory[]>();
  private readonly edges = new Map<ts.Node, string[]>();
  private readonly live = new Map<ts.Node, boolean>();
  private readonly busy = new Set<ts.Node>();
  private cut = false;

  constructor(output: OutputFiles) {
    this.output = output;
  }

  private fileFactories(file: string): Factory[] {
    let found = this.factoriesOf.get(file);
    if (!found) {
      found = [];
      const source = this.output.text(file) === undefined ? undefined : this.output.parsed(file);
      const visit = (node: ts.Node) => {
        const factory = asModuleFactory(node);
        if (factory) (found as Factory[]).push(factory);
        else ts.forEachChild(node, visit);
      };
      if (source) visit(source);
      this.factoriesOf.set(file, found);
    }
    return found;
  }

  /**
   * The module ids a factory loads: a call through its own require parameter (not a name that only
   * matches it, as a nested function's parameter), in one of four shapes, in code the module
   * reaches. Any other call (r.e(id) for a chunk, r.o(...), a mode number) is not a load.
   */
  private loads(factory: Factory): string[] {
    let ids = this.edges.get(factory.factory);
    if (!ids) {
      const found: string[] = [];
      const req = requireParam(factory.factory);
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && req) {
          const id = loadedId(node, req);
          if (
            id !== undefined &&
            !shadowed(node, factory.factory, req, factory.factory) &&
            this.liveIn(node, factory.factory)
          )
            found.push(id);
        }
        ts.forEachChild(node, visit);
      };
      if (req && factory.factory.body) visit(factory.factory.body);
      ids = found;
      this.edges.set(factory.factory, ids);
    }
    return ids;
  }

  /**
   * The module factories that run when the output's entrypoint is loaded, from the bootstrap's
   * start. The start counts only when it is the one `.s = …` assignment outside the factories, its
   * value a literal id, on the one name bound to `require("…webpack-runtime.js")`, the only argument
   * of a call of that same name, in code the bootstrap reaches, and naming a factory of the
   * output's files. Anything else is a problem (entry_root_unknown) and nothing is taken to run.
   * Two factories with one id in the output's files are a problem of their own (duplicates).
   */
  running(unit: OutputUnit): {
    running: Set<ts.Node>;
    problem: string | undefined;
    duplicates: Array<{ id: string; files: string[] }>;
  } {
    const byId = new Map<string, Array<{ factory: Factory; file: string }>>();
    for (const file of [...new Set(unit.files.map(realPath))])
      for (const factory of this.fileFactories(file))
        byId.set(factory.id, [...(byId.get(factory.id) ?? []), { factory, file }]);
    const duplicates = [...byId.entries()]
      .filter(([, found]) => found.length > 1)
      .map(([id, found]) => ({ id, files: found.map((item) => item.file) }));
    const entry = realPath(unit.entry);
    const source = this.output.text(entry) === undefined ? undefined : this.output.parsed(entry);
    const runtimes: ts.CallExpression[] = [];
    const starts: ts.BinaryExpression[] = [];
    const bootstrap = (node: ts.Node) => {
      if (asModuleFactory(node)) return;
      if (isRuntimeRequire(node)) runtimes.push(node);
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        isStartTarget(node.left)
      )
        starts.push(node);
      ts.forEachChild(node, bootstrap);
    };
    if (source) bootstrap(source);
    const text = (node: ts.Node) => node.getText(source).replace(/\s+/g, "");
    const problem = source ? this.startProblem(source, runtimes, starts, byId, text) : undefined;
    const running = new Set<ts.Node>();
    // With a problem, or with two factories of one id, nothing is taken to run: no assumption
    // stands in for the start or for the module a load names.
    const root = starts[0]?.right;
    const queue =
      !source || problem || duplicates.length > 0 || !root || !isLiteralId(root)
        ? []
        : (byId.get(root.text) ?? []).map((item) => item.factory);
    while (queue.length > 0) {
      const factory = queue.shift() as Factory;
      if (running.has(factory.factory)) continue;
      running.add(factory.factory);
      for (const id of this.loads(factory))
        queue.push(...(byId.get(id) ?? []).map((item) => item.factory));
    }
    return {
      running,
      problem: source ? problem : "the entrypoint cannot be read",
      duplicates,
    };
  }

  /** Why the bootstrap's start is not the one known start, or undefined when it is. */
  private startProblem(
    source: ts.SourceFile,
    runtimes: ts.CallExpression[],
    starts: ts.BinaryExpression[],
    byId: Map<string, unknown>,
    text: (node: ts.Node) => string,
  ): string | undefined {
    if (!starts.some((start) => isLiteralId(start.right)))
      return "no `<runtime>.s = <literal>` start outside the module factories";
    if (starts.length > 1)
      return `more than one \`.s =\` start outside the module factories: ${starts.map(text).join(", ")}`;
    const start = starts[0] as ts.BinaryExpression;
    const binding =
      runtimes.length === 1 ? runtimeBinding(runtimes[0] as ts.CallExpression) : undefined;
    if (!binding)
      return `no single name bound to require("…webpack-runtime.js") outside the module factories (${runtimes.length} loads of the runtime)`;
    const name = binding.name.text;
    const scope = scopeOf(binding.parent, name);
    const isRuntime = (node: ts.Node) =>
      isName(node, name) && scope !== undefined && !shadowed(node, scope, name, binding);
    const object = (start.left as ts.PropertyAccessExpression | ts.ElementAccessExpression)
      .expression;
    if (!isRuntime(object)) return `the start ${text(start)} is not on the runtime name ${name}`;
    let value: ts.Node = start;
    while (ts.isParenthesizedExpression(value.parent)) value = value.parent;
    const call = value.parent;
    if (
      !ts.isCallExpression(call) ||
      call.arguments.length !== 1 ||
      call.arguments[0] !== value ||
      !isRuntime(call.expression)
    )
      return `the start ${text(start)} is not the only argument of a call of the runtime ${name}`;
    if (!this.liveIn(call, source))
      return `the start ${text(start)} is in code the bootstrap does not reach`;
    const id = (start.right as ts.NumericLiteral | ts.StringLiteral).text;
    if (!byId.has(id)) return `start ${id} names no module factory of its files`;
    return undefined;
  }

  /** A marker counts: its module runs, and the code that holds it is reached. */
  counts(unit: OutputUnit, running: Set<ts.Node>, file: string, node: ts.Node): boolean {
    const factory = outermostFactory(node);
    if (factory) return running.has(factory.factory) && this.liveIn(node, factory.factory);
    return file === realPath(unit.entry) && this.liveIn(node, node.getSourceFile());
  }

  private liveIn(node: ts.Node, boundary: ts.Node): boolean {
    for (let current: ts.Node = node; current !== boundary; current = current.parent) {
      const holder = holderOf(current);
      if (holder && !this.held(holder, boundary)) return false;
      if (!current.parent) break;
    }
    return true;
  }

  /** The holder's name is referenced from code that counts. */
  private held(holder: Holder, boundary: ts.Node): boolean {
    const { name, declaration } = holder;
    const known = this.live.get(declaration);
    if (known !== undefined) return known;
    if (this.busy.has(declaration)) {
      // A reference cycle: not reached through this path; the result above it is not cached.
      this.cut = true;
      return false;
    }
    const scope = scopeOf(holder.scopeFrom, name);
    if (!scope) return false;
    const outerCut = this.cut;
    this.cut = false;
    this.busy.add(declaration);
    let result = false;
    const visit = (node: ts.Node) => {
      if (result) return;
      if (
        ts.isIdentifier(node) &&
        node.text === name &&
        isReferenceName(node) &&
        !within(declaration, node) &&
        // Only code of the same running module (or of the entrypoint's bootstrap) counts.
        (ts.isSourceFile(boundary) ? !outermostFactory(node) : within(boundary, node)) &&
        !shadowed(node, scope, name, declaration) &&
        this.liveIn(node, boundary)
      ) {
        result = true;
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(scope);
    this.busy.delete(declaration);
    if (result || !this.cut) this.live.set(declaration, result);
    this.cut = outerCut || this.cut;
    return result;
  }
}

export interface CheckInput {
  list: RunnerList;
  run: RunRecord;
  /** The generated module as it is now on disk. */
  generatedText: string | undefined;
  outputs: OutputUnit[];
  unknownGroups: string[];
  reader: Reader;
  /** The source checks of the destination fingerprints (fingerprintProblems). */
  fingerprintProblems: string[];
  /** Relative paths in the mapping are taken from this directory. */
  baseDir: string;
}

export interface CheckResult {
  ok: boolean;
  reasons: string[];
  outputsChecked: number;
  markerOccurrences: number;
  mappingSha256: string;
  calls: CallSite[];
}

interface MappingRow {
  member: string;
  output: string;
  entrypoint: string;
  files: string[];
}

/** Rules one to eight of AC-9 on one set of outputs. */
export function checkOutputs(input: CheckInput): CheckResult {
  const reasons: string[] = [];
  const { list, run } = input;
  const files = new OutputFiles(input.reader);
  const reach = new Reach(files);
  const rel = (path: string) => relative(input.baseDir, path).split(sep).join("/");
  // Rule 8 first: the list and its wiring table are the ones of this commit, and fully wired.
  if (!listHashHolds(list)) reasons.push("list_hash_mismatch");
  if (list.sha256 !== run.listSha256) reasons.push("list_differs_from_generator");
  for (const failure of list.failures) reasons.push(`unconnected: ${failure}`);
  for (const row of list.wiring)
    if (row.result === "unconnected") reasons.push(`unconnected_path: ${row.member} ${row.site}`);
  reasons.push(...input.fingerprintProblems.map((problem) => `fingerprint: ${problem}`));
  // Rule 6: reading.
  if (list.members.length === 0) reasons.push("list_empty");
  for (const group of input.unknownGroups) reasons.push(`unknown_output_group: ${group}`);
  // Rule 7: the mode's form of the value, and rule 4: the generated file of this run.
  const formed = run.mode === "release" ? COMMIT_SHA.test(run.value) : run.value === PLACEHOLDER;
  if (!formed) reasons.push(`value_form: ${run.mode} ${JSON.stringify(run.value)}`);
  if (input.generatedText === undefined) reasons.push("generated_file_missing");
  else if (sha256(input.generatedText) !== run.generatedSha256)
    reasons.push("generated_file_not_from_this_run");
  const byId = new Map(input.outputs.map((output) => [output.id, output]));
  const values = new Set<string>();
  let occurrences = 0;
  const mapping: MappingRow[] = [];
  for (const member of list.members) {
    const output = byId.get(member.output);
    // Rule 1: presence.
    if (!output) {
      reasons.push(`member_output_missing: ${member.entry} (${member.output})`);
      continue;
    }
    if (output.runtime !== "nodejs")
      reasons.push(`member_runtime: ${member.output} ${output.runtime}`);
    mapping.push({
      member: member.entry,
      output: output.id,
      entrypoint: rel(output.entry),
      files: output.files.map(rel).sort(),
    });
    // Rule 2: at least one marker in executable code the entrypoint reaches, in the entrypoint or
    // the files it loads. Rules 3 and 4 read every marker of those files, reached or not.
    const { running, problem, duplicates } = reach.running(output);
    if (problem) reasons.push(`entry_root_unknown: ${member.output} (${problem})`);
    for (const duplicate of duplicates)
      reasons.push(
        `module_id_duplicate: ${member.output} (${duplicate.id} in ${duplicate.files.map(rel).join(", ")})`,
      );
    let found = 0;
    const unreached: string[] = [];
    for (const file of output.files) {
      if (files.text(file) === undefined) {
        reasons.push(`file_unreadable: ${rel(file)} (${member.output})`);
        continue;
      }
      for (const marker of markerLiterals(file, files)) {
        values.add(marker.value);
        if (reach.counts(output, running, file, marker.node)) found++;
        else unreached.push(`${rel(file)}:${marker.line}`);
      }
    }
    occurrences += found;
    if (found === 0 && unreached.length === 0) reasons.push(`marker_missing: ${member.output}`);
    else if (found === 0)
      reasons.push(
        `marker_unreachable: ${member.output} (no marker in code reached from ${rel(output.entry)}; not reached: ${[...new Set(unreached)].join(", ")})`,
      );
  }
  // Rule 3: one value; rule 4: the value of this run's generated file.
  if (values.size > 1) reasons.push(`marker_values_differ: ${[...values].sort().join(", ")}`);
  for (const value of values)
    if (value !== run.value) reasons.push(`marker_value_not_generated: ${value}`);
  // Rule 5: claim calls in outputs outside the list.
  const runners = list.members.filter((member) => member.kind === "runner");
  const listed = new Set(runners.map((member) => member.output));
  const allFiles = [...new Set(input.outputs.flatMap((output) => output.files))];
  const { calls, definitions } = findClaimCalls(allFiles, files);
  const callsIn = (output: OutputUnit) => calls.filter((call) => output.files.includes(call.file));
  for (const output of input.outputs) {
    if (listed.has(output.id)) continue;
    const found = callsIn(output);
    if (found.length === 0) continue;
    const where = found.map((call) => `${rel(call.file)}:${call.line} ${call.destination}`);
    reasons.push(`unlisted_runner: ${output.id} (${where.join(", ")})`);
  }
  // The reverse rule must see the calls it is meant to see: the cron output calls runDueJobs.
  if (listed.has(CRON_OUTPUT)) {
    const cron = byId.get(CRON_OUTPUT);
    const cronCalls = cron ? callsIn(cron).filter((call) => call.destination === "runDueJobs") : [];
    if (definitions === 0)
      reasons.push("call_detection: no claim destination definition found in the output");
    else if (cronCalls.length === 0)
      reasons.push(
        "call_detection: no runDueJobs call found in the cron output; calls cannot be told from the definition",
      );
  }
  const mappingSha256 = sha256(canonicalJson({ list: list.sha256, mapping }));
  return {
    ok: reasons.length === 0,
    reasons: [...new Set(reasons)],
    outputsChecked: mapping.length,
    markerOccurrences: occurrences,
    mappingSha256,
    calls,
  };
}

/** The real path of a file, so a symlinked chunk is read at its target. */
export function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
