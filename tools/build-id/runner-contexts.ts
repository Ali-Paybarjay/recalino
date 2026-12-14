// P12-13 AC-8: the runner-context list, taken from the import graph of the commit's source, not
// from markers in the build output. From the release entries (app route and page files) to the
// claim destinations (runDueJobs, claimJobs): every call site of a destination in code the
// entries reach is listed with the source of its build value, and every entry that reaches a
// claim path becomes a member whose build output must carry the identifier.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";
import { canonicalJson, METHOD, ROOT, sha256 } from "./common.ts";

export const APP_DIR = "apps/web/src/app";
export const HEALTH_ENTRY = "apps/web/src/app/api/health/route.ts";
export const GENERATED_MODULE = "apps/web/src/server/build-id.generated.ts";
export const DESTINATION_MODULE = "packages/core/src/plt/jobs.ts";
export const DESTINATIONS = ["runDueJobs", "claimJobs"] as const;
export const RUNNER_BUILD = { module: "apps/web/src/server/jobs.ts", name: "runnerBuild" };
const CORE_PACKAGE = "packages/core";

/** Repository-relative reads, so tests can analyse an in-memory tree. */
export interface SourceTree {
  read(path: string): string | undefined;
  /** Every file below a directory, repository-relative. */
  list(directory: string): string[];
}

export function diskTree(root = ROOT): SourceTree {
  return {
    read(path) {
      try {
        return statSync(join(root, path)).isFile()
          ? readFileSync(join(root, path), "utf8")
          : undefined;
      } catch {
        return undefined;
      }
    },
    list(directory) {
      const found: string[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
          const path = posix.join(dir, entry.name);
          if (entry.isDirectory()) walk(path);
          else found.push(path);
        }
      };
      walk(directory);
      return found;
    },
  };
}

interface Origin {
  module: string;
  /** A top-level name of `module`, or "*" for the module namespace. */
  name: string;
}

interface Binding {
  /** null: a package outside the analysed source. */
  module: string | null;
  name: string;
  /** The specifier as written. */
  specifier: string;
}

/** A form this analysis does not follow: an analysis failure at its file and line. */
interface Unsupported {
  line: number;
  text: string;
  /** The module it loads, or null when it may stand for any module. */
  target: string | null;
}

interface ParsedModule {
  path: string;
  text: string;
  source: ts.SourceFile;
  imports: Map<string, Binding>;
  localExports: Map<string, string>;
  reexports: Map<string, Binding>;
  starExports: string[];
  /** An `export *` from a package outside the source: an unknown name may come from there. */
  externalStar: boolean;
  deps: Set<string>;
  /** Import or require specifiers that are not a string literal: a path this analysis cannot follow. */
  unresolvedDynamic: number[];
  /** Workspace specifiers that name no source file. */
  unresolved: string[];
  unsupported: Unsupported[];
  topLevel: Map<string, ts.Node>;
}

/** The synthetic local name of a default export whose value is an expression, not a name. */
const DEFAULT_VALUE = "default";

/** A specifier that names a file of the source rather than a package outside it. */
const isWorkspaceSpecifier = (specifier: string) =>
  specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("@recalino/");

export type WiringResult = "connected" | "set aside" | "unconnected";

export interface ClaimSite {
  site: string;
  destination: (typeof DESTINATIONS)[number];
  /** The top-level function around the call; null at module level. */
  enclosing: string | null;
  call: boolean;
  build: string;
  result: WiringResult;
  reason: string;
}

export interface WiringRow extends ClaimSite {
  member: string;
  /** The import path from the member's entry to the module of the call. */
  route: string[];
}

export interface Member {
  entry: string;
  kind: "runner" | "health";
  /** The build output's page key, as in .next/server/app-paths-manifest.json. */
  output: string;
}

export interface RunnerList {
  version: 1;
  method: string;
  source: { modules: number; sha256: string };
  members: Member[];
  wiring: WiringRow[];
  exclusions: ClaimSite[];
  failures: string[];
  sha256: string;
}

export interface Analysis {
  list: RunnerList;
  /** Every module an entry reaches, the entry included. */
  closure(entry: string): Set<string>;
  sites: ClaimSite[];
}

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".js", ".mjs"];

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

/** "apps/web/src/app/api/jobs/run/route.ts" -> "/api/jobs/run/route". */
export function outputKey(entry: string): string {
  const relative = entry.slice(APP_DIR.length).replace(/\.(tsx?|jsx?)$/, "");
  return relative === "" ? "/" : relative;
}

export function isEntry(path: string): boolean {
  return path.startsWith(`${APP_DIR}/`) && /\/(route|page)\.(ts|tsx)$/.test(path);
}

class Graph {
  private readonly modules = new Map<string, ParsedModule | null>();
  private coreExports: Record<string, string> | undefined;

  // A plain field, not a parameter property: node runs this file with type stripping only.
  private readonly tree: SourceTree;

  constructor(tree: SourceTree) {
    this.tree = tree;
  }

  private corePackageExports(): Record<string, string> {
    if (this.coreExports) return this.coreExports;
    const text = this.tree.read(`${CORE_PACKAGE}/package.json`);
    const exports = text ? (JSON.parse(text) as { exports?: Record<string, string> }).exports : {};
    this.coreExports = exports ?? {};
    return this.coreExports;
  }

  /** Repository-relative module path, null for a package outside the source, "" for data files. */
  resolve(from: string, specifier: string): string | null {
    if (specifier === "@recalino/core" || specifier.startsWith("@recalino/core/")) {
      const key = `.${specifier.slice("@recalino/core".length)}`;
      const target = this.corePackageExports()[key];
      return target ? posix.normalize(posix.join(CORE_PACKAGE, target)) : null;
    }
    if (!specifier.startsWith(".")) return null;
    const base = posix.normalize(posix.join(posix.dirname(from), specifier));
    if (/\.(json|css|svg|png|txt|md|wasm|node)$/.test(base)) return "";
    const candidates = [
      base,
      ...SOURCE_EXTENSIONS.map((extension) => base + extension),
      ...SOURCE_EXTENSIONS.map((extension) => `${base}/index${extension}`),
    ];
    if (/\.m?js$/.test(base)) candidates.push(base.replace(/\.m?js$/, ".ts"));
    for (const candidate of candidates)
      if (
        SOURCE_EXTENSIONS.some((ext) => candidate.endsWith(ext)) &&
        this.tree.read(candidate) !== undefined
      )
        return candidate;
    return null;
  }

  get(path: string): ParsedModule | null {
    if (this.modules.has(path)) return this.modules.get(path) ?? null;
    const text = this.tree.read(path);
    const parsed = text === undefined ? null : this.parse(path, text);
    this.modules.set(path, parsed);
    return parsed;
  }

  private parse(path: string, text: string): ParsedModule {
    const kind = path.endsWith("x")
      ? ts.ScriptKind.TSX
      : path.endsWith("js")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
    const module: ParsedModule = {
      path,
      text,
      source,
      imports: new Map(),
      localExports: new Map(),
      reexports: new Map(),
      starExports: [],
      externalStar: false,
      deps: new Set(),
      unresolvedDynamic: [],
      unresolved: [],
      unsupported: [],
      topLevel: new Map(),
    };
    const dependency = (specifier: string): string | null => {
      const resolved = this.resolve(path, specifier);
      if (resolved) module.deps.add(resolved);
      // A relative path that names no file is a path this analysis cannot follow.
      else if (
        resolved === null &&
        (specifier.startsWith(".") || specifier.startsWith("@recalino/"))
      )
        module.unresolved.push(specifier);
      return resolved || null;
    };
    const exported = (node: ts.Node) =>
      ts.canHaveModifiers(node) &&
      (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const isDefault = (node: ts.Node) =>
      ts.canHaveModifiers(node) &&
      (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const specifier = statement.moduleSpecifier.text;
        const target = dependency(specifier);
        const clause = statement.importClause;
        if (!clause || clause.isTypeOnly) continue;
        if (clause.name)
          module.imports.set(clause.name.text, { module: target, name: "default", specifier });
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings))
          module.imports.set(bindings.name.text, { module: target, name: "*", specifier });
        if (bindings && ts.isNamedImports(bindings))
          for (const element of bindings.elements)
            if (!element.isTypeOnly)
              module.imports.set(element.name.text, {
                module: target,
                name: (element.propertyName ?? element.name).text,
                specifier,
              });
      } else if (ts.isImportEqualsDeclaration(statement)) {
        if (statement.isTypeOnly) continue;
        // `import x = require("...")` and `import x = A.B`: TypeScript-only forms this analysis
        // does not follow, so each is an explicit failure (type stripping refuses them as well).
        const reference = statement.moduleReference;
        const specifier =
          ts.isExternalModuleReference(reference) && ts.isStringLiteralLike(reference.expression)
            ? reference.expression.text
            : undefined;
        const target = specifier === undefined ? null : dependency(specifier);
        module.unsupported.push({
          line: lineOf(source, statement),
          text: `"${statement.getText(source)}": import = is not followed by this analysis`,
          target,
        });
      } else if (ts.isExportDeclaration(statement)) {
        if (statement.isTypeOnly) continue;
        const specifier =
          statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
            ? statement.moduleSpecifier.text
            : undefined;
        const target = specifier === undefined ? undefined : dependency(specifier);
        const clause = statement.exportClause;
        if (!clause) {
          if (target) module.starExports.push(target);
          else if (specifier !== undefined && !isWorkspaceSpecifier(specifier))
            module.externalStar = true;
        } else if (ts.isNamespaceExport(clause)) {
          module.reexports.set(clause.name.text, {
            module: target ?? null,
            name: "*",
            specifier: specifier ?? "",
          });
        } else {
          for (const element of clause.elements) {
            if (element.isTypeOnly) continue;
            const local = (element.propertyName ?? element.name).text;
            if (target !== undefined)
              module.reexports.set(element.name.text, {
                module: target,
                name: local,
                specifier: specifier ?? "",
              });
            else module.localExports.set(element.name.text, local);
          }
        }
      } else if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
        if (statement.name) {
          module.topLevel.set(statement.name.text, statement);
          if (exported(statement))
            module.localExports.set(
              isDefault(statement) ? "default" : statement.name.text,
              statement.name.text,
            );
        } else if (exported(statement) && isDefault(statement)) {
          // `export default function () {}`: a value of its own, with no name to follow.
          module.localExports.set("default", DEFAULT_VALUE);
        }
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations)
          for (const name of bindingNames(declaration.name)) {
            module.topLevel.set(name, declaration);
            if (exported(statement)) module.localExports.set(name, name);
          }
      } else if (ts.isEnumDeclaration(statement)) {
        module.topLevel.set(statement.name.text, statement);
        if (exported(statement)) module.localExports.set(statement.name.text, statement.name.text);
      } else if (ts.isExportAssignment(statement)) {
        if (statement.isExportEquals) {
          // `export = value`: a TypeScript-only form this analysis does not follow.
          module.unsupported.push({
            line: lineOf(source, statement),
            text: "export = is not followed by this analysis",
            target: null,
          });
          continue;
        }
        // `export default <name>`, also under the wrappers that keep its value: parentheses, `!`,
        // `as`, `satisfies` and a type assertion. Any other expression is a value of its own; a
        // module namespace object inside it is an analysis failure at its use (references()).
        const value = unwrap(statement.expression);
        module.localExports.set("default", ts.isIdentifier(value) ? value.text : DEFAULT_VALUE);
      }
    }
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const required = ts.isIdentifier(node.expression) && node.expression.text === "require";
        if (dynamicImport || required) {
          const [argument] = node.arguments;
          if (argument && ts.isStringLiteralLike(argument)) dependency(argument.text);
          else module.unresolvedDynamic.push(lineOf(source, node));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return module;
  }

  /** The declaration a module's export name ends at, through re-exports and star exports. */
  resolveExport(path: string, name: string): Origin | null {
    const found = this.exportStatus(path, name, new Set());
    return found === "external" ? null : found;
  }

  resolveBinding(binding: Binding): Origin | null {
    const found = this.bindingStatus(binding);
    return found === "external" ? null : found;
  }

  /**
   * Where a binding ends: a declaration of the source, "external" for a package outside it, or
   * null when it names nothing this analysis finds.
   */
  bindingStatus(binding: Binding, seen = new Set<string>()): Origin | "external" | null {
    if (binding.module === null) return "external";
    return this.exportStatus(binding.module, binding.name, seen);
  }

  private exportStatus(path: string, name: string, seen: Set<string>): Origin | "external" | null {
    const key = `${path}#${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const module = this.get(path);
    if (!module) return null;
    if (name === "*") return { module: path, name: "*" };
    const local = module.localExports.get(name);
    if (local !== undefined) {
      const imported = module.imports.get(local);
      return imported ? this.bindingStatus(imported, seen) : { module: path, name: local };
    }
    const forwarded = module.reexports.get(name);
    if (forwarded) return this.bindingStatus(forwarded, seen);
    if (name === "default") return null;
    let external = module.externalStar;
    for (const star of module.starExports) {
      const found = this.exportStatus(star, name, seen);
      if (found === "external") external = true;
      else if (found) return found;
    }
    return external ? "external" : null;
  }

  /** What a free identifier of a module refers to: an import, or its own top-level name. */
  resolveIdentifier(module: ParsedModule, name: string): Origin | null {
    const imported = module.imports.get(name);
    if (imported) return this.resolveBinding(imported);
    if (module.topLevel.has(name)) return { module: module.path, name };
    return null;
  }

  closure(entry: string): Set<string> {
    const reached = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const path = queue.shift() as string;
      if (reached.has(path)) continue;
      const module = this.get(path);
      if (!module) continue;
      reached.add(path);
      for (const dep of module.deps) if (!reached.has(dep)) queue.push(dep);
    }
    return reached;
  }

  /** The shortest import path from an entry to a module. */
  route(entry: string, target: string): string[] {
    const previous = new Map<string, string | null>([[entry, null]]);
    const queue = [entry];
    while (queue.length > 0) {
      const path = queue.shift() as string;
      if (path === target) break;
      for (const dep of this.get(path)?.deps ?? [])
        if (!previous.has(dep)) {
          previous.set(dep, path);
          queue.push(dep);
        }
    }
    if (!previous.has(target)) return [];
    const route: string[] = [];
    for (let at: string | null = target; at !== null; at = previous.get(at) ?? null)
      route.unshift(at);
    return route;
  }
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) =>
    ts.isOmittedExpression(element) ? [] : bindingNames(element.name),
  );
}

/** True when an identifier is a declared name, a property name or a module specifier name. */
function isNotAReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return true;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isQualifiedName(parent)) return true;
  if (
    (ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isParameter(parent) ||
      ts.isBindingElement(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isGetAccessor(parent) ||
      ts.isSetAccessor(parent) ||
      ts.isEnumMember(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isLabeledStatement(parent) ||
      ts.isJsxAttribute(parent)) &&
    (parent as { name?: ts.Node }).name === node
  )
    return true;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
  if (
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isNamespaceExport(parent)
  )
    return true;
  if ((ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) && parent.label === node)
    return true;
  return false;
}

interface Reference {
  module: ParsedModule;
  node: ts.Node;
  origin: Origin;
  line: number;
  /** The call this reference is the callee of. */
  call: ts.CallExpression | undefined;
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  )
    current = current.expression;
  return current;
}

/** The outermost expression with the same value as a node: parentheses, `!` and type assertions. */
function outermost(node: ts.Node): ts.Node {
  let current = node;
  while (
    current.parent &&
    (ts.isParenthesizedExpression(current.parent) ||
      ts.isNonNullExpression(current.parent) ||
      ts.isAsExpression(current.parent) ||
      ts.isSatisfiesExpression(current.parent) ||
      ts.isTypeAssertionExpression(current.parent))
  )
    current = current.parent;
  return current;
}

/**
 * A use of a module namespace object that the analysis cannot resolve to named exports: an alias,
 * an argument, a key that is not a literal, a rest element. Every such use is an analysis failure,
 * and every export reachable from `target` may be reached through it.
 */
export interface OpaqueUse {
  /** "path:line" of the use. */
  at: string;
  /** The module whose namespace object it is; null when it may be any module. */
  target: string | null;
  text: string;
}

/**
 * Names through which code can reach a require function or run text as code. Outside the known
 * forms (references()), every place they occur in a module of the release domain is an analysis
 * failure that may load any module.
 */
const LOADER_NAMES = new Set(["require", "createRequire", "getBuiltinModule", "eval", "Function"]);
const NODE_MODULE = new Set(["node:module", "module"]);
const BUNDLER_REQUIRE = "__non_webpack_require__";
const hasNodeModulesSegment = (path: string) => /(^|[\\/])node_modules([\\/]|$)/.test(path);

/** The literal text of a property key, or undefined when the key is computed from a non-literal. */
function literalKey(name: ts.PropertyName | ts.Expression): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))
    return name.text;
  if (ts.isComputedPropertyName(name)) {
    // `[expression]`: an identifier there is a variable, not a key.
    const expression = unwrap(name.expression);
    return ts.isStringLiteralLike(expression) || ts.isNumericLiteral(expression)
      ? expression.text
      : undefined;
  }
  return undefined;
}

/**
 * Every value reference of a module, resolved to its declaration where the analysis can. A module
 * namespace object (`import * as`, `export * as`, a dynamic `import()` or `require()` with a literal
 * path) is resolved when it is read by a dot, by a literal key in brackets or by destructuring with
 * literal keys; any other use of it is recorded in `opaque`.
 */
function references(graph: Graph, module: ParsedModule, opaque: OpaqueUse[] = []): Reference[] {
  const found: Reference[] = [];
  const at = (node: ts.Node) => `${module.path}:${lineOf(module.source, node)}`;
  const unresolved = (node: ts.Node, target: string | null, text: string) =>
    opaque.push({ at: at(node), target, text });
  const asCallee = (node: ts.Node): ts.CallExpression | undefined => {
    let parent = node.parent;
    let child: ts.Node = node;
    while (parent && (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent))) {
      child = parent;
      parent = parent.parent;
    }
    return parent &&
      ts.isCallExpression(parent) &&
      unwrap(parent.expression) === unwrap(child as ts.Expression)
      ? parent
      : undefined;
  };
  const push = (node: ts.Node, origin: Origin) =>
    found.push({ module, node, origin, line: lineOf(module.source, node), call: asCallee(node) });
  const isTypeOnly = (node: ts.Node) =>
    ts.isTypeNode(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isImportDeclaration(node) ||
    ts.isExportDeclaration(node);

  /** An export of `target` read by a literal key at `node`. */
  const member = (node: ts.Node, target: string, key: string) => {
    const origin = graph.resolveExport(target, key);
    if (!origin)
      unresolved(node, target, `"${key}" names no export of ${target} that this analysis finds`);
    else if (origin.name === "*") namespaceValue(node, origin.module);
    else push(node, origin);
  };

  const destructure = (pattern: ts.ObjectBindingPattern, target: string) => {
    for (const element of pattern.elements) {
      if (element.dotDotDotToken) {
        unresolved(element, target, `a rest element takes every export of ${target}`);
        continue;
      }
      const property =
        element.propertyName ?? (ts.isIdentifier(element.name) ? element.name : undefined);
      const key = property ? literalKey(property) : undefined;
      if (key === undefined) {
        unresolved(
          element,
          target,
          `an export of ${target} is read by a key that is not a literal`,
        );
        continue;
      }
      const origin = graph.resolveExport(target, key);
      if (!origin)
        unresolved(
          element,
          target,
          `"${key}" names no export of ${target} that this analysis finds`,
        );
      else if (origin.name !== "*") push(element, origin);
      else if (ts.isObjectBindingPattern(element.name)) destructure(element.name, origin.module);
      else
        unresolved(
          element,
          origin.module,
          `the module namespace object of ${origin.module} is bound to a name this analysis does not follow`,
        );
    }
  };

  /** A node whose value is the namespace object of `target`. */
  const namespaceValue = (node: ts.Node, target: string) => {
    const value = outermost(node);
    const parent = value.parent;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === value) {
      member(parent, target, parent.name.text);
      return;
    }
    if (ts.isElementAccessExpression(parent) && parent.expression === value) {
      // In brackets an identifier is a variable, not a key: only a literal is.
      const argument = unwrap(parent.argumentExpression);
      const key =
        ts.isStringLiteralLike(argument) || ts.isNumericLiteral(argument)
          ? argument.text
          : undefined;
      if (key === undefined)
        unresolved(
          parent,
          target,
          `the module namespace object of ${target} is read by a key that is not a literal`,
        );
      else member(parent, target, key);
      return;
    }
    if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer === value &&
      ts.isObjectBindingPattern(parent.name)
    ) {
      destructure(parent.name, target);
      return;
    }
    if (ts.isExportAssignment(parent)) {
      // `export default ns` (under parentheses, `!`, `as`, `satisfies` or a type assertion) is
      // recorded as the module's default export, and an importer resolves it through the exports.
      // Any other default expression, and `export =`, is not recorded: an analysis failure here.
      if (!parent.isExportEquals && ts.isIdentifier(unwrap(parent.expression))) return;
      unresolved(
        value,
        target,
        `the module namespace object of ${target} is exported by ${parent.isExportEquals ? "export =" : "export default inside an expression"}, which this analysis does not follow`,
      );
      return;
    }
    unresolved(
      value,
      target,
      `the module namespace object of ${target} is used in a way this analysis cannot resolve (an alias, an argument, a return value or another expression)`,
    );
  };

  /** A dynamic import: a promise of the namespace object, awaited or handed to `.then`. */
  const namespacePromise = (call: ts.CallExpression, target: string) => {
    const value = outermost(call);
    const parent = value.parent;
    if (ts.isAwaitExpression(parent)) {
      namespaceValue(parent, target);
      return;
    }
    const then = parent?.parent;
    if (
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === value &&
      parent.name.text === "then" &&
      then &&
      ts.isCallExpression(then) &&
      then.expression === parent &&
      then.arguments[0]
    ) {
      const callback = unwrap(then.arguments[0]);
      if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) {
        const parameter = callback.parameters[0];
        if (!parameter) return;
        if (ts.isObjectBindingPattern(parameter.name)) {
          destructure(parameter.name, target);
          return;
        }
        if (ts.isIdentifier(parameter.name) && !parameter.dotDotDotToken) {
          const name = parameter.name.text;
          const uses = (node: ts.Node) => {
            if (isTypeOnly(node)) return;
            if (ts.isIdentifier(node) && node.text === name && !isNotAReference(node))
              namespaceValue(node, target);
            ts.forEachChild(node, uses);
          };
          uses(callback.body);
          return;
        }
      }
    }
    unresolved(
      value,
      target,
      `the module namespace object of ${target} from a dynamic import is used in a way this analysis cannot resolve`,
    );
  };

  /** `createRequire` from node:module, by a named import or read from the module's namespace. */
  const isCreateRequire = (callee: ts.Expression): boolean => {
    const fromModule = (binding: Binding | undefined, names: string[]) =>
      binding !== undefined &&
      binding.module === null &&
      (binding.specifier === "node:module" || binding.specifier === "module") &&
      names.includes(binding.name);
    const expression = unwrap(callee);
    if (ts.isIdentifier(expression))
      return fromModule(module.imports.get(expression.text), ["createRequire"]);
    if (ts.isPropertyAccessExpression(expression) && expression.name.text === "createRequire") {
      const object = unwrap(expression.expression);
      return (
        ts.isIdentifier(object) && fromModule(module.imports.get(object.text), ["*", "default"])
      );
    }
    return false;
  };

  /**
   * A call of a require function made by createRequire (or the bundler's own require): a package
   * outside the source passes; a source path, a path with a node_modules segment (it may name a
   * source file under another path) or a path that is not a literal fails.
   */
  const requireCall = (
    call: ts.CallExpression,
    what = "a require function made by createRequire",
  ) => {
    const [argument] = call.arguments;
    if (
      call.arguments.length === 1 &&
      argument &&
      ts.isStringLiteralLike(argument) &&
      !isWorkspaceSpecifier(argument.text) &&
      !hasNodeModulesSegment(argument.text)
    )
      return;
    const literal = argument && ts.isStringLiteralLike(argument) ? argument.text : undefined;
    unresolved(
      call,
      literal === undefined || hasNodeModulesSegment(literal)
        ? null
        : graph.resolve(module.path, literal),
      `${what} loads ${literal === undefined ? "a path that is not a literal" : `"${literal}"`}, which this analysis does not follow`,
    );
  };

  /**
   * A use of a require function made by createRequire. Resolved: a call that loads a package
   * outside the source, a read of `.resolve`, and the function as the receiver of its own
   * `.resolve.bind/call/apply`. Anything else is an analysis failure at its file and line.
   */
  const requireUse = (node: ts.Node, name: string | undefined) => {
    const value = outermost(node);
    const parent = value.parent;
    if (
      ts.isCallExpression(parent) &&
      unwrap(parent.expression) === unwrap(value as ts.Expression)
    ) {
      requireCall(parent);
      return;
    }
    if (
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === value &&
      parent.name.text === "resolve"
    )
      return;
    if (name !== undefined && ts.isCallExpression(parent) && parent.arguments[0] === value) {
      const callee = unwrap(parent.expression);
      const receiver =
        ts.isPropertyAccessExpression(callee) &&
        ["bind", "call", "apply"].includes(callee.name.text)
          ? unwrap(callee.expression)
          : undefined;
      const object =
        receiver && ts.isPropertyAccessExpression(receiver) && receiver.name.text === "resolve"
          ? unwrap(receiver.expression)
          : undefined;
      if (object && ts.isIdentifier(object) && object.text === name) return;
    }
    unresolved(
      value,
      null,
      "a require function made by createRequire is used in a way this analysis cannot resolve",
    );
  };

  /** The value of a createRequire call: called at once, or bound to a name, also as a branch of a conditional. */
  const requireFunction = (call: ts.CallExpression) => {
    let value = outermost(call);
    while (ts.isConditionalExpression(value.parent) && value.parent.condition !== value)
      value = outermost(value.parent);
    const parent = value.parent;
    if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer === value &&
      ts.isIdentifier(parent.name)
    ) {
      // Every use of that name in the module, conservatively, whatever scope it is in.
      const name = parent.name.text;
      const uses = (node: ts.Node) => {
        if (isTypeOnly(node)) return;
        if (ts.isIdentifier(node) && node.text === name && !isNotAReference(node))
          requireUse(node, name);
        ts.forEachChild(node, uses);
      };
      uses(module.source);
      return;
    }
    requireUse(value, undefined);
  };

  // S1 (rework 6): every other way to reach a require function fails explicitly, for any module.
  const anyModule = (node: ts.Node, text: string) => unresolved(node, null, text);

  /** The node (an identifier or `x.createRequire`) is the callee of a createRequire call. */
  const createRequireCallee = (node: ts.Node): boolean => {
    const value = outermost(node);
    const parent = value.parent;
    return (
      ts.isCallExpression(parent) &&
      unwrap(parent.expression) === unwrap(value as ts.Expression) &&
      isCreateRequire(parent.expression)
    );
  };

  /**
   * An import or export declaration. Known: `import { createRequire }` (also renamed), a namespace
   * import and a default import from node:module. Any other name imported from node:module, any
   * export from it, a loader name imported or exported through another module, and a specifier with
   * a node_modules segment fail.
   */
  const declaration = (node: ts.ImportDeclaration | ts.ExportDeclaration) => {
    const specifier =
      node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
        ? node.moduleSpecifier.text
        : undefined;
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (!clause || clause.isTypeOnly || specifier === undefined) return;
      if (hasNodeModulesSegment(specifier))
        anyModule(node, `an import of "${specifier}", a path with a node_modules segment`);
      const bindings = clause.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) return;
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue;
        const imported = (element.propertyName ?? element.name).text;
        if (NODE_MODULE.has(specifier) ? imported !== "createRequire" : LOADER_NAMES.has(imported))
          anyModule(
            element,
            `"${imported}" is imported from "${specifier}", which this analysis does not follow`,
          );
      }
      return;
    }
    if (node.isTypeOnly) return;
    if (
      specifier !== undefined &&
      (NODE_MODULE.has(specifier) || hasNodeModulesSegment(specifier))
    ) {
      anyModule(node, `an export from "${specifier}", which this analysis does not follow`);
      return;
    }
    const clause = node.exportClause;
    if (clause && ts.isNamedExports(clause))
      for (const element of clause.elements) {
        if (element.isTypeOnly) continue;
        const names = [element.name.text, (element.propertyName ?? element.name).text];
        const name = names.find((text) => LOADER_NAMES.has(text) || text === BUNDLER_REQUIRE);
        if (name !== undefined)
          anyModule(element, `"${name}" is exported, which this analysis does not follow`);
      }
  };

  /**
   * An identifier named require, createRequire, getBuiltinModule, eval or Function. Known: a free
   * `require` called directly with one literal path, and createRequire as the callee of a call on
   * its import from node:module. A declared name is not a read (a require made by createRequire is
   * followed by requireFunction). Any other reference, property read or destructuring fails.
   */
  const loaderName = (node: ts.Identifier) => {
    const parent = node.parent;
    const name = node.text;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
      if (name === "createRequire" && createRequireCallee(parent)) return;
      anyModule(parent, `a read of the property "${name}", which this analysis does not follow`);
      return;
    }
    if (ts.isBindingElement(parent)) {
      anyModule(parent, `"${name}" is taken by destructuring, which this analysis does not follow`);
      return;
    }
    if (isNotAReference(node)) return;
    if (name === "require") {
      // A require declared in the module (by createRequire) is followed through its uses.
      if (graph.resolveIdentifier(module, "require") !== null) return;
      const [argument] = ts.isCallExpression(parent) ? parent.arguments : [];
      if (
        ts.isCallExpression(parent) &&
        parent.expression === node &&
        parent.arguments.length === 1 &&
        argument &&
        ts.isStringLiteralLike(argument)
      )
        return;
      anyModule(
        node,
        `"require" is used other than as a direct call with a literal path, which this analysis does not follow`,
      );
      return;
    }
    if (name === "createRequire" && createRequireCallee(node)) return;
    anyModule(node, `"${name}" is used in a way this analysis does not follow`);
  };

  /**
   * Another reference to an import of node:module: an alias of createRequire only as the callee of
   * a call, a namespace or default import only as the object of `.createRequire(...)`.
   */
  const nodeModuleUse = (node: ts.Identifier) => {
    if (node.text === "createRequire") return;
    const binding = module.imports.get(node.text);
    if (!binding || binding.module !== null || !NODE_MODULE.has(binding.specifier)) return;
    if (binding.name === "createRequire") {
      if (!createRequireCallee(node))
        anyModule(node, `createRequire (as "${node.text}") is used other than as a callee`);
      return;
    }
    if (binding.name !== "*" && binding.name !== "default") return;
    const value = outermost(node);
    const parent = value.parent;
    if (
      ts.isPropertyAccessExpression(parent) &&
      parent.expression === value &&
      parent.name.text === "createRequire" &&
      createRequireCallee(parent)
    )
      return;
    anyModule(
      value,
      `the module ${binding.specifier} is used other than by .createRequire(...), which this analysis does not follow`,
    );
  };

  /**
   * The bundler's own require: known as a typeof operand, and as a branch of a conditional whose
   * other branch is a createRequire call (the value is followed by requireFunction). A call is a
   * require call; anything else fails.
   */
  const bundlerRequire = (node: ts.Identifier) => {
    const value = outermost(node);
    const parent = value.parent;
    if (ts.isTypeOfExpression(parent)) return;
    if (ts.isConditionalExpression(parent) && parent.condition !== value) {
      const other = unwrap(parent.whenTrue === value ? parent.whenFalse : parent.whenTrue);
      if (ts.isCallExpression(other) && isCreateRequire(other.expression)) return;
    }
    if (
      ts.isCallExpression(parent) &&
      unwrap(parent.expression) === unwrap(value as ts.Expression)
    ) {
      requireCall(parent, BUNDLER_REQUIRE);
      return;
    }
    anyModule(value, `${BUNDLER_REQUIRE} is used in a way this analysis does not follow`);
  };

  /** A literal key naming a loader: `x["require"]`, `{ ["createRequire"]: c } = m`. */
  const loaderKey = (node: ts.Node) => {
    let key: string | undefined;
    if (ts.isElementAccessExpression(node)) {
      const argument = unwrap(node.argumentExpression);
      if (ts.isStringLiteralLike(argument)) key = argument.text;
    } else if (
      ts.isBindingElement(node) &&
      node.propertyName &&
      !ts.isIdentifier(node.propertyName)
    )
      key = literalKey(node.propertyName);
    if (key !== undefined && (LOADER_NAMES.has(key) || key === BUNDLER_REQUIRE))
      anyModule(node, `a read of the property "${key}", which this analysis does not follow`);
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) declaration(node);
    if (isTypeOnly(node)) return;
    if (ts.isCallExpression(node)) {
      const dynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const required =
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        graph.resolveIdentifier(module, "require") === null;
      const [argument] = node.arguments;
      if ((dynamicImport || required) && argument && ts.isStringLiteralLike(argument)) {
        const target = graph.resolve(module.path, argument.text);
        if (NODE_MODULE.has(argument.text) || hasNodeModulesSegment(argument.text))
          anyModule(node, `a load of "${argument.text}", which this analysis does not follow`);
        else if (target && dynamicImport) namespacePromise(node, target);
        else if (target) namespaceValue(node, target);
      }
      if (isCreateRequire(node.expression)) requireFunction(node);
    }
    loaderKey(node);
    if (ts.isIdentifier(node) && LOADER_NAMES.has(node.text)) loaderName(node);
    if (ts.isIdentifier(node) && !isNotAReference(node)) {
      if (node.text === BUNDLER_REQUIRE) bundlerRequire(node);
      nodeModuleUse(node);
    }
    if (ts.isIdentifier(node) && !isNotAReference(node)) {
      const origin = graph.resolveIdentifier(module, node.text);
      if (origin && origin.name === "*") namespaceValue(node, origin.module);
      else if (origin) push(node, origin);
      else {
        // An imported name that ends neither at a declaration of the source nor at a package
        // outside it: the analysis cannot say what it is, so it fails here.
        const binding = module.imports.get(node.text);
        if (binding?.module && graph.bindingStatus(binding) === null)
          unresolved(
            node,
            binding.module,
            `"${node.text}" is imported from ${binding.module} as "${binding.name}", which names no export this analysis finds`,
          );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(module.source);
  return found;
}

/** The top-level declaration a node sits in: its name, or null at module level. */
function enclosingTopLevel(
  module: ParsedModule,
  node: ts.Node,
): { name: string; node: ts.Node } | null {
  let current: ts.Node = node;
  while (current.parent && current.parent !== module.source) current = current.parent;
  if (ts.isFunctionDeclaration(current) && current.name)
    return { name: current.name.text, node: current };
  if (ts.isVariableStatement(current)) {
    for (const declaration of current.declarationList.declarations) {
      if (declaration.pos <= node.pos && node.end <= declaration.end && declaration.initializer) {
        const initializer = unwrap(declaration.initializer);
        if (
          (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) &&
          ts.isIdentifier(declaration.name)
        )
          return { name: declaration.name.text, node: declaration };
      }
    }
  }
  if (ts.isClassDeclaration(current) && current.name)
    return { name: current.name.text, node: current };
  return null;
}

function contains(outer: ts.Node, inner: ts.Node): boolean {
  return outer.pos <= inner.pos && inner.end <= outer.end;
}

const isDestination = (origin: Origin) =>
  origin.module === DESTINATION_MODULE && (DESTINATIONS as readonly string[]).includes(origin.name);

/** runnerBuild reads only the generated constant: no environment, no other source. */
function runnerBuildProblem(graph: Graph): string | null {
  const module = graph.get(RUNNER_BUILD.module);
  const declaration = module?.topLevel.get(RUNNER_BUILD.name);
  if (!module || !declaration || !ts.isFunctionDeclaration(declaration))
    return `${RUNNER_BUILD.module}: no function ${RUNNER_BUILD.name}`;
  const text = declaration.getText(module.source);
  if (/process\.env|\benv\b/.test(text))
    return `${RUNNER_BUILD.module}:${lineOf(module.source, declaration)}: ${RUNNER_BUILD.name} reads the environment`;
  const readsGenerated = references(graph, module).some(
    (reference) =>
      reference.origin.module === GENERATED_MODULE && contains(declaration, reference.node),
  );
  if (!readsGenerated)
    return `${RUNNER_BUILD.module}:${lineOf(module.source, declaration)}: ${RUNNER_BUILD.name} does not read ${GENERATED_MODULE}`;
  return null;
}

/** The build value a destination call passes, and whether it comes from runnerBuild. */
function buildSource(
  graph: Graph,
  module: ParsedModule,
  reference: Reference,
  enclosing: { name: string; node: ts.Node } | null,
): { build: string; connected: boolean } {
  const call = reference.call;
  if (!call)
    return { build: "not a call: the destination is passed on as a value", connected: false };
  if (reference.origin.name === "claimJobs") {
    // Inside runDueJobs's own definition, the claim carries that runner's options.build.
    const owner = enclosing?.node;
    const argument = call.arguments[5];
    if (
      module.path === DESTINATION_MODULE &&
      enclosing?.name === "runDueJobs" &&
      owner &&
      ts.isFunctionDeclaration(owner)
    ) {
      const options = owner.parameters[2]?.name;
      if (
        argument &&
        options &&
        ts.isIdentifier(options) &&
        ts.isPropertyAccessExpression(argument) &&
        ts.isIdentifier(argument.expression) &&
        argument.expression.text === options.text &&
        argument.name.text === "build"
      )
        return {
          build: `${options.text}.build of runDueJobs (each runDueJobs call site is checked)`,
          connected: true,
        };
    }
    return {
      build: argument ? argument.getText(module.source) : "no build argument",
      connected: false,
    };
  }
  const options = call.arguments[2] ? unwrap(call.arguments[2]) : undefined;
  if (!options) return { build: "no options argument", connected: false };
  if (!ts.isObjectLiteralExpression(options))
    return {
      build: `options not written at the call: ${options.getText(module.source)}`,
      connected: false,
    };
  let build: ts.Expression | undefined;
  let spreadAfter = false;
  for (const property of options.properties) {
    if (ts.isSpreadAssignment(property)) {
      spreadAfter = true;
      continue;
    }
    const name = property.name && ts.isIdentifier(property.name) ? property.name.text : undefined;
    if (name !== "build") continue;
    spreadAfter = false;
    build = ts.isPropertyAssignment(property)
      ? property.initializer
      : ts.isShorthandPropertyAssignment(property)
        ? property.name
        : undefined;
  }
  if (!build) return { build: "no build option", connected: false };
  if (spreadAfter)
    return { build: "a spread after the build option can replace it", connected: false };
  const value = unwrap(build);
  if (
    ts.isCallExpression(value) &&
    value.arguments.length === 0 &&
    ts.isIdentifier(value.expression)
  ) {
    const origin = graph.resolveIdentifier(module, value.expression.text);
    if (origin?.module === RUNNER_BUILD.module && origin.name === RUNNER_BUILD.name)
      return { build: "runnerBuild() (the generated constant)", connected: true };
  }
  return { build: value.getText(module.source), connected: false };
}

export interface AnalyzeOptions {
  tree?: SourceTree;
  /** Extra entries (tests); the default is every route and page file below apps/web/src/app. */
  entries?: string[];
}

export function analyzeRunnerContexts(options: AnalyzeOptions = {}): Analysis {
  const tree = options.tree ?? diskTree();
  const graph = new Graph(tree);
  const entries = (options.entries ?? tree.list(APP_DIR).filter(isEntry)).sort();
  const failures: string[] = [];
  const closures = new Map<string, Set<string>>();
  const domain = new Set<string>();
  for (const entry of entries) {
    const closure = graph.closure(entry);
    closures.set(entry, closure);
    for (const path of closure) domain.add(path);
  }
  const domainModules = [...domain].sort().map((path) => graph.get(path) as ParsedModule);
  // Every form the analysis cannot follow is a failure at its file and line, and is taken to reach
  // the modules its target loads, or every module when the target is not known.
  const opaque: OpaqueUse[] = [];
  for (const module of domainModules) {
    for (const line of module.unresolvedDynamic)
      opaque.push({
        at: `${module.path}:${line}`,
        target: null,
        text: "an import or require without a literal path",
      });
    for (const specifier of module.unresolved)
      opaque.push({
        at: module.path,
        target: null,
        text: `cannot resolve the import "${specifier}"`,
      });
    for (const form of module.unsupported)
      opaque.push({ at: `${module.path}:${form.line}`, target: form.target, text: form.text });
  }
  const allReferences = domainModules.flatMap((module) => references(graph, module, opaque));
  for (const use of opaque) failures.push(`${use.at}: ${use.text}`);
  // A namespace object used in a way the analysis cannot resolve may reach any export of the
  // modules its target loads.
  const opaqueReach = new Map<string, Set<string>>();
  const reachedOpaquely = (path: string) =>
    opaque
      .filter((use) => {
        if (use.target === null) return true;
        let reach = opaqueReach.get(use.target);
        if (!reach) {
          reach = graph.closure(use.target);
          opaqueReach.set(use.target, reach);
        }
        return reach.has(path);
      })
      .map((use) => use.at);
  const problem = runnerBuildProblem(graph);
  if (problem) failures.push(problem);

  const sites: ClaimSite[] = [];
  const siteModule = new Map<string, string>();
  for (const reference of allReferences) {
    if (!isDestination(reference.origin)) continue;
    const module = reference.module;
    const enclosing = enclosingTopLevel(module, reference.node);
    const destination = reference.origin.name as ClaimSite["destination"];
    const site = `${module.path}:${reference.line}`;
    const source = buildSource(graph, module, reference, enclosing);
    let result: WiringResult;
    let reason: string;
    if (source.connected && !problem) {
      result = "connected";
      reason =
        destination === "claimJobs"
          ? "inside runDueJobs: the claim takes runDueJobs's options.build"
          : "build: runnerBuild(), which returns the constant of the generated file";
    } else if (enclosing === null) {
      result = "unconnected";
      reason = `module-level ${reference.call ? "call" : "reference"}; build: ${source.build}`;
    } else {
      const callers = allReferences.filter(
        (other) =>
          other.origin.module === module.path &&
          other.origin.name === enclosing.name &&
          !(other.module === module && contains(enclosing.node, other.node)),
      );
      const hidden = reachedOpaquely(module.path);
      if (callers.length === 0 && hidden.length === 0) {
        result = "set aside";
        reason =
          `${enclosing.name} (${module.path}:${lineOf(module.source, enclosing.node)}) has no reference ` +
          `in the release domain: searched every value reference (a call or any other use) in ` +
          `${domainModules.length} modules reachable from ${entries.length} route and page files, ` +
          `resolved through named and default imports, named re-exports, export * and export * as, ` +
          `export default of a name (also under parentheses, !, as, satisfies or a type assertion), ` +
          `and module namespace objects (import * as, and import() or require() of a literal path) ` +
          `read by a dot, by a literal key in brackets or by destructuring with literal keys; any ` +
          `other use of a namespace object, an imported name that names no export, a require made ` +
          `by createRequire that loads a source path, import = and export = are analysis failures, ` +
          `and so are any use of require other than a direct call with a literal path, a read of a ` +
          `require property, createRequire or getBuiltinModule outside the known forms, eval, the ` +
          `Function constructor and a path with a node_modules segment; none reaches this module; ` +
          `found 0. build: ${source.build}`;
      } else {
        result = "unconnected";
        const parts: string[] = [];
        if (callers.length > 0)
          parts.push(
            `${enclosing.name} is referenced from the release domain at ` +
              callers
                .map((other) => `${other.module.path}:${other.line}`)
                .sort()
                .join(", "),
          );
        if (hidden.length > 0)
          parts.push(
            `${enclosing.name} may be reached through a module namespace object or another use the analysis cannot resolve at ` +
              [...new Set(hidden)].sort().join(", "),
          );
        reason = `build: ${source.build}; ${parts.join("; ")}`;
      }
    }
    if (result === "unconnected")
      failures.push(`unconnected claim path ${site} (${destination}): ${reason}`);
    sites.push({
      site,
      destination,
      enclosing: enclosing?.name ?? null,
      call: reference.call !== undefined,
      build: source.build,
      result,
      reason,
    });
    siteModule.set(site, module.path);
  }
  sites.sort((a, b) => a.site.localeCompare(b.site, "en"));

  const isClaimPath = (site: ClaimSite) =>
    site.result === "unconnected" ||
    (site.result === "connected" && site.destination === "runDueJobs");
  const members: Member[] = [];
  const wiring: WiringRow[] = [];
  for (const entry of entries) {
    const closure = closures.get(entry) as Set<string>;
    const inside = sites.filter((site) => closure.has(siteModule.get(site.site) as string));
    const runner = inside.some(isClaimPath);
    if (entry === HEALTH_ENTRY) {
      members.push({ entry, kind: "health", output: outputKey(entry) });
      if (!closure.has(GENERATED_MODULE))
        failures.push(`${HEALTH_ENTRY} does not reach ${GENERATED_MODULE}`);
    }
    if (!runner) continue;
    members.push({ entry, kind: "runner", output: outputKey(entry) });
    for (const site of inside)
      wiring.push({
        ...site,
        member: entry,
        route: graph.route(entry, siteModule.get(site.site) as string),
      });
  }
  const exclusions = sites.filter((site) => site.result === "set aside");
  const identity = domainModules
    .map((module) => `${module.path}\0${sha256(module.text)}`)
    .join("\n");
  const body = {
    version: 1 as const,
    method: METHOD,
    source: { modules: domainModules.length, sha256: sha256(identity) },
    members,
    wiring,
    exclusions,
    failures: [...new Set(failures)].sort(),
  };
  const list = sealList(body);
  return { list, closure: (entry) => closures.get(entry) ?? graph.closure(entry), sites };
}

/** A list with its sha256 over the canonical JSON of everything else. */
export function sealList(body: Omit<RunnerList, "sha256">): RunnerList {
  return { ...body, sha256: sha256(canonicalJson(body)) };
}

/** A list document's own hash still matches its content (it was not edited after analysis). */
export function listHashHolds(list: RunnerList): boolean {
  const { sha256: hash, ...body } = list;
  return sha256(canonicalJson(body)) === hash;
}
