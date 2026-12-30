// Cargo's generated lockfiles and this workspace's manifests use strings, numbers,
// booleans, arrays and tables. Keep this reader offline and reject unknown syntax.
import { posix } from "node:path";

function cargoToml(text, file) {
  const tokens = text.match(/#[^\n]*|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|[\w+-]+|\S/gu)
    ?.filter((token) => !token.startsWith("#")) ?? [];
  const table = () => Object.create(null);
  const root = table();
  let i = 0;
  function take(expected) {
    const token = tokens[i++];
    if (token === undefined || (expected && token !== expected)) {
      throw new Error(`Invalid ${file}: expected ${expected ?? "value"}, got ${token ?? "end of file"}`);
    }
    return token;
  }
  function key() {
    const token = take();
    if (token.startsWith('"')) return JSON.parse(token);
    if (token.startsWith("'")) return token.slice(1, -1);
    if (!/^[\w-]+$/u.test(token)) throw new Error(`Invalid ${file} key: ${token}`);
    return token;
  }
  function field(parent) {
    let name = key();
    while (tokens[i] === ".") {
      i++;
      parent = parent[name] ??= table();
      name = key();
    }
    return [parent, name];
  }
  function assign(target) {
    const [parent, name] = field(target);
    take("=");
    if (Object.hasOwn(parent, name)) throw new Error(`Duplicate ${file} field: ${name}`);
    parent[name] = value();
  }
  function value() {
    const token = tokens[i];
    if (token === "[" || token === "{") {
      i++;
      const end = token === "[" ? "]" : "}";
      const result = token === "[" ? [] : table();
      while (tokens[i] !== end) {
        if (Array.isArray(result)) result.push(value());
        else assign(result);
        if (tokens[i] !== ",") break;
        i++;
      }
      take(end);
      return result;
    }
    if (token?.startsWith("'") || token?.startsWith('"')) return key();
    if (/^(?:true|false|-?\d+)$/u.test(take())) return JSON.parse(token);
    throw new Error(`Unsupported ${file} value: ${token}`);
  }
  let section = root;
  while (i < tokens.length) {
    if (tokens[i] !== "[") {
      assign(section);
      continue;
    }
    i++;
    const array = tokens[i] === "[";
    if (array) i++;
    const [parent, name] = field(root);
    take("]");
    if (array) {
      take("]");
      section = table();
      (parent[name] ??= []).push(section);
    } else section = parent[name] ??= table();
  }
  return root;
}

const packageId = ({ name, version, source }) => [name, version, source ?? null];
function byId(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return (a[i] ?? "") < (b[i] ?? "") ? -1 : 1;
  }
  return 0;
}

// Cargo shortens an edge to "name" or "name version" when unambiguous.
// Resolve first, then hash full IDs so adding a second version elsewhere is a no-op.
export function daemonLockClosure(text, root = "moshi-daemon") {
  const lock = cargoToml(text, "Cargo.lock");
  if (![3, 4].includes(lock.version)) {
    throw new Error(`Unsupported Cargo.lock version ${lock.version ?? "(missing)"} (expected 3 or 4)`);
  }
  const packages = new Map();
  for (const pkg of lock.package ?? []) {
    if (!pkg.name || !pkg.version) throw new Error("Invalid Cargo.lock package");
    if (!packages.has(pkg.name)) packages.set(pkg.name, []);
    packages.get(pkg.name).push(pkg);
  }
  function resolve(spec) {
    const match = /^(\S+)(?: (\S+))?(?: \((.+)\))?$/u.exec(spec);
    if (!match) throw new Error(`Invalid Cargo.lock dependency: ${spec}`);
    const [, name, version, source] = match;
    const matches = (packages.get(name) ?? []).filter((pkg) =>
      (!version || pkg.version === version) && (!source || pkg.source === source
        || (source.startsWith("git+") && pkg.source?.split("#")[0] === source)));
    // A path package has no source suffix, even when an external package
    // with the same name AND version requires a qualified reference.
    if (version && !source && matches.length > 1) {
      const local = matches.filter((pkg) => !pkg.source);
      if (local.length === 1) return local[0];
    }
    if (matches.length !== 1) {
      throw new Error(`${matches.length ? "Ambiguous" : "Missing"} Cargo.lock dependency: ${spec}`);
    }
    return matches[0];
  }
  const roots = packages.get(root)?.filter((pkg) => !pkg.source) ?? [];
  if (roots.length !== 1) throw new Error(`Expected one local ${root} package in Cargo.lock`);
  const reachable = new Set(roots);
  const entries = [];
  for (const pkg of reachable) {
    const dependencies = (pkg.dependencies ?? []).map(resolve);
    const replacement = pkg.replace && resolve(pkg.replace);
    for (const dependency of dependencies) reachable.add(dependency);
    if (replacement) reachable.add(replacement);
    entries.push({ id: packageId(pkg), checksum: pkg.checksum, replace: replacement && packageId(replacement),
      dependencies: dependencies.map(packageId).sort(byId) });
  }
  return entries.sort((a, b) => byId(a.id, b.id));
}

const select = (object, include) => Object.fromEntries(Object.entries(object ?? {}).filter(([key, value]) => include(key, value)));

// Only workspace values inherited by a local member of the closure can affect
// --package moshi-daemon. In particular, dependencies shared by *other* members
// may have the same name as a direct, non-inherited daemon dependency.
export function daemonCargoInputs(read, root = "moshi-daemon") {
  const lock = daemonLockClosure(read("Cargo.lock"), root);
  const manifest = cargoToml(read("Cargo.toml"), "Cargo.toml");
  const workspace = manifest.workspace;
  if (!workspace) throw new Error("Missing [workspace] in Cargo.toml");
  const directories = [];
  const paths = new Map([[root, `crates/${root}`]]);
  const dependencies = new Set();
  const fields = new Set();
  let lints = false;
  const pending = new Set(lock.filter(({ id }) => !id[2]).map(({ id }) => id[0]));
  // Follow declared paths (including renamed dependencies) without reading
  // unrelated members. This workspace otherwise uses crates/<package name>.
  function visit(name) {
    pending.delete(name);
    const dir = paths.get(name) ?? `crates/${name}`;
    if (!/^crates\/[\w-]+(?:\/[\w-]+)*$/u.test(dir)) throw new Error(`Invalid local Cargo directory: ${dir}`);
    const file = `${dir}/Cargo.toml`;
    const member = cargoToml(read(file), file);
    if (member.package?.name !== name) throw new Error(`Expected package ${name} in ${file}`);
    directories.push(dir);
    for (const [key, value] of Object.entries(member.package)) if (value.workspace) fields.add(key);
    lints ||= member.lints?.workspace === true;
    for (const target of [member, ...Object.values(member.target ?? {})]) {
      for (const kind of ["dependencies", "build-dependencies", "dev-dependencies"]) {
        for (const [key, value] of Object.entries(target[kind] ?? {})) {
          if (value.workspace) dependencies.add(key);
          const spec = value.workspace ? workspace.dependencies?.[key] : value;
          const dependency = spec?.package ?? key;
          if (spec?.path && pending.has(dependency)) {
            paths.set(dependency, posix.join(value.workspace ? "." : dir, spec.path).replace(/\/$/u, ""));
          }
        }
      }
    }
  }
  for (const name of paths.keys()) visit(name);
  for (const name of pending) visit(name);
  directories.sort();
  const relevant = (key) => {
    const [name, version] = key.split(/[@:]/u);
    return key === "*" || lock.some(({ id }) => id[0] === name && (!version || id[1] === version));
  };
  const release = manifest.profile?.release;
  const members = (patterns) => directories.filter((dir) => patterns?.some((pattern) => posix.matchesGlob(dir, pattern)));
  const config = {
    resolver: workspace.resolver, members: members(workspace.members), exclude: members(workspace.exclude),
    package: select(workspace.package, (key) => fields.has(key)),
    dependencies: select(workspace.dependencies, (key) => dependencies.has(key)),
    lints: lints ? workspace.lints : undefined,
    release: { ...release, package: select(release?.package, relevant) },
    replace: select(manifest.replace, relevant),
    patch: {},
  };
  for (const [source, patches] of Object.entries(manifest.patch ?? {})) {
    const used = select(patches, (key, value) => relevant(value.package ?? key));
    if (Object.keys(used).length) config.patch[source] = used;
  }
  return { directories, lock, config };
}
