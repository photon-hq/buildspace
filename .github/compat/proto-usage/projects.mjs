// Finding a checkout's TypeScript projects and loading each as a program.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import ts from "typescript";

const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage"]);
export const TEST_FILE = /(^|\/)(test|tests|__tests__|__mocks__)\/|\.(test|spec)\.[cm]?tsx?$/;

export const posix = (path) => path.split(sep).join("/");

/** Every directory under `root` with a package.json and a tsconfig, dependencies first. */
export function findProjects(root) {
  const projects = new Map();
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true });
    const has = (name) => entries.some((entry) => entry.isFile() && entry.name === name);
    if (has("package.json") && (has("tsconfig.build.json") || has("tsconfig.json"))) {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies });
      projects.set(pkg.name ?? dir, { dir, deps });
    }
    for (const entry of entries)
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith(".")) walk(join(dir, entry.name));
  };
  walk(root);
  const ordered = [];
  const visit = (name, path = []) => {
    const project = projects.get(name);
    if (!project || ordered.includes(project.dir) || path.includes(name)) return;
    for (const dep of project.deps) visit(dep, [...path, name]);
    ordered.push(project.dir);
  };
  for (const name of [...projects.keys()].sort()) visit(name);
  return ordered;
}

/**
 * The nearest directory at or above `file` holding a named package.json: the
 * package's name, version, and the commit it was built from when its release
 * recorded one.
 */
const packageCache = new Map();
export function packageOf(file) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (packageCache.has(dir)) return packageCache.get(dir);
    const path = join(dir, "package.json");
    const pkg = existsSync(path) && JSON.parse(readFileSync(path, "utf8"));
    if (pkg?.name) {
      const repository = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
      const found = {
        dir, name: pkg.name, version: pkg.version ?? "0.0.0",
        ...(pkg.gitHead && repository && { source: { repository, gitHead: pkg.gitHead } }),
      };
      packageCache.set(dir, found);
      return found;
    }
    if (dirname(dir) === dir) return null;
  }
}

/** The real directory of package `name` as Node finds it from `fromDir`. */
export function installed(fromDir, name) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "node_modules", name, "package.json"))) return realpathSync(join(dir, "node_modules", name));
    if (dirname(dir) === dir) return null;
  }
}

/**
 * The source file behind an import of a workspace package whose types point
 * at a build output that is not there (`exports: { "./call": { types:
 * "./dist/call.d.ts" } }` before `tsc` ran): the same path under the
 * package's rootDir, as a `.ts` file. The checkout is analyzed unbuilt.
 */
function unbuiltSource(specifier, fromDir) {
  const parts = specifier.split("/");
  const name = parts.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
  const pkgDir = name && !specifier.startsWith(".") && installed(fromDir, name);
  if (!pkgDir || pkgDir.includes(`${sep}node_modules${sep}`)) return null;
  const json = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  const subpath = ["."].concat(parts.slice(name.split("/").length)).join("/");
  const pick = (target) => typeof target === "string" ? target : target && (pick(target.types) ?? pick(target.import) ?? pick(target.default));
  const target = pick(typeof json.exports === "object" && !Array.isArray(json.exports) && Object.keys(json.exports).some((key) => key.startsWith("."))
    ? json.exports[subpath] : subpath === "." ? json.exports ?? json.types ?? json.typings : undefined);
  const config = target && ["tsconfig.build.json", "tsconfig.json"].map((file) => join(pkgDir, file)).find(existsSync);
  const options = config && ts.getParsedCommandLineOfConfigFile(config, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} })?.options;
  if (!options?.outDir) return null;
  const built = relative(options.outDir, join(pkgDir, target)).replace(/(\.d)?\.[cm]?[jt]s$/, "");
  if (built.startsWith("..")) return null;
  const file = [".ts", ".tsx", `${sep}index.ts`].map((ext) => join(options.rootDir ?? join(pkgDir, "src"), built + ext)).find(existsSync);
  return file ? { resolvedFileName: realpathSync(file), extension: file.endsWith(".tsx") ? ts.Extension.Tsx : ts.Extension.Ts, isExternalLibraryImport: false } : null;
}

export function loadProgram(dir) {
  const config = ["tsconfig.build.json", "tsconfig.json"].map((name) => join(dir, name)).find(existsSync);
  const problems = [];
  const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => problems.push(ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")),
  });
  if (!parsed) return { problems };
  const rootNames = parsed.fileNames.filter((file) => !TEST_FILE.test(posix(relative(dir, file))));
  const options = { ...parsed.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  const cache = ts.createModuleResolutionCache(dir, host.getCanonicalFileName, options);
  host.resolveModuleNameLiterals = (literals, containingFile, redirected, compilerOptions, file) => literals.map((literal) => {
    const found = ts.resolveModuleName(literal.text, containingFile, compilerOptions, host, cache, redirected, ts.getModeForUsageLocation(file, literal, compilerOptions));
    if (found.resolvedModule) return found;
    const source = unbuiltSource(literal.text, dirname(containingFile));
    return source ? { resolvedModule: source } : found;
  });
  const program = ts.createProgram({ rootNames, options, host, projectReferences: parsed.projectReferences });
  return { program, problems };
}
