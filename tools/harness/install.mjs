import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readCatalog, renderSkill, skillInputs } from "./catalog.mjs";
import { nativeCapabilities, nativeFiles } from "./native-hooks.mjs";
import { profileFiles, profileLimitations, targets } from "./profiles.mjs";
import { runWizard } from "./wizard.mjs";

const stateDirectory = ".ccgs-harness";
const stateFile = (host) => `${stateDirectory}/${host}.json`;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sameBytes = (left, right) => left === right || (left !== null && right !== null && left.equals(right));

class PathConflict extends Error {}

function requireHost(host) {
  if (!targets.includes(host)) {
    throw new Error(`Unknown harness ${JSON.stringify(host)}. Choose one of: ${targets.join(", ")}`);
  }
}

function validateOutputPath(file) {
  const parts = file.split("/");
  if (parts.some((part) => !/^[a-z0-9._-]+$/i.test(part) || part.endsWith(".") ||
    /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part) || part.toLowerCase() === ".git") ||
    [stateDirectory, ".claude"].includes(parts[0].toLowerCase())) {
    throw new Error(`Unsafe generated path: ${JSON.stringify(file)}`);
  }
}

async function statIfPresent(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// Walk from the real project root without following file links or directory junctions.
async function projectBytes(root, file, createParents = false) {
  const parts = file.split("/");
  let path = root;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const last = index === parts.length - 1;
    let status = await statIfPresent(path);
    if (!status && !last && createParents) {
      try {
        await mkdir(path);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      status = await lstat(path);
    }
    if (!status) return null;
    if (status.isSymbolicLink()) throw new PathConflict(`Symlink or junction in project path: ${file}`);
    if (last ? !status.isFile() : !status.isDirectory()) {
      throw new PathConflict(`Path collision at ${file}: expected a regular file with directory parents.`);
    }
  }
  return readFile(path);
}

async function readManifest(root, host) {
  const bytes = await projectBytes(root, stateFile(host));
  if (bytes === null) return { host, bytes, files: new Map() };
  let state;
  try {
    state = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`Invalid installer state: ${stateFile(host)}`, { cause: error });
  }
  if (state?.version !== 1 || state.host !== host || !state.files ||
    typeof state.files !== "object" || Array.isArray(state.files)) {
    throw new Error(`Invalid installer state: ${stateFile(host)}`);
  }
  const files = new Map(Object.entries(state.files));
  for (const [file, hash] of files) {
    validateOutputPath(file);
    if (typeof hash !== "string" || !/^[a-f\d]{64}$/.test(hash)) {
      throw new Error(`Invalid digest for ${file} in ${stateFile(host)}`);
    }
  }
  return { host, bytes, files };
}

function manifestBytes({ host, files }) {
  const sorted = [...files.keys()].sort().map((file) => [file, files.get(file)]);
  return Buffer.from(`${JSON.stringify({ version: 1, host, files: Object.fromEntries(sorted) }, null, 2)}\n`);
}

function generateFiles(host, catalog) {
  const files = new Map();
  for (const source of [profileFiles(host, catalog), nativeFiles(host)]) {
    for (const [file, content] of source) {
      validateOutputPath(file);
      const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
      const previous = files.get(file);
      if (previous && !previous.bytes.equals(bytes)) throw new Error(`Conflicting generated definitions for ${file}`);
      files.set(file, { bytes, hash: digest(bytes) });
    }
  }
  return files;
}

function registerPath(paths, file) {
  const key = file.toLowerCase();
  const existing = paths.get(key);
  if (existing && existing !== file) throw new Error(`Case-insensitive path collision: ${existing} and ${file}`);
  paths.set(key, file);
}

async function replace(root, file, expected, bytes) {
  const destination = join(root, file);
  await projectBytes(root, file, true);
  const temporary = join(dirname(destination), `.ccgs-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx");
  try {
    try {
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
    // Check again after staging. Replacement never mutates an existing hard link's contents.
    if (!sameBytes(await projectBytes(root, file), expected)) throw new Error(`Changed during install: ${file}`);
    await rename(temporary, destination);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

async function prepareInstall(root, host) {
  requireHost(host);
  root = await realpath(root);
  const catalog = await readCatalog(root);
  const plans = new Map([[host, generateFiles(host, catalog)]]);
  const planned = plans.get(host);
  const manifests = await Promise.all(targets.map((target) => readManifest(root, target)));
  const selected = manifests.find((manifest) => manifest.host === host);
  const paths = new Map();
  const owners = new Map();
  for (const manifest of manifests) {
    for (const file of manifest.files.keys()) {
      registerPath(paths, file);
      if (!owners.has(file)) owners.set(file, []);
      owners.get(file).push(manifest);
    }
  }
  const plannedPaths = new Map();
  for (const file of planned.keys()) {
    registerPath(paths, file);
    registerPath(plannedPaths, file);
  }
  for (const file of plannedPaths.keys()) {
    for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
      if (plannedPaths.has(file.slice(0, slash))) {
        throw new Error(`Generated path collision: ${plannedPaths.get(file.slice(0, slash))} is a parent of ${plannedPaths.get(file)}.`);
      }
    }
  }

  const writes = [];
  const removals = [];
  const unchanged = [];
  const warnings = [];
  const dirty = new Set([selected]);
  // Preflight all content, manifests, and removals before the first write.
  for (const [file, { bytes, hash }] of planned) {
    const current = await projectBytes(root, file);
    const matching = sameBytes(current, bytes);
    const previousOwners = owners.get(file) ?? [];
    if (current !== null && !matching) {
      const currentHash = digest(current);
      if (!previousOwners.some((owner) => owner.files.get(file) === currentHash)) {
        throw new Error(`Install collision at ${file}: existing content is unowned or was edited.`);
      }
    }
    for (const owner of previousOwners) {
      if (owner === selected || owner.files.get(file) === hash) continue;
      // A shared file may advance only if every affected adapter produces the new bytes.
      if (!plans.has(owner.host)) plans.set(owner.host, generateFiles(owner.host, catalog));
      if (!plans.get(owner.host).get(file)?.bytes.equals(bytes)) {
        throw new Error(`Shared install collision at ${file}: ${owner.host} owns different content.`);
      }
      owner.files.set(file, hash);
      dirty.add(owner);
    }
    if (matching) unchanged.push(file);
    else writes.push({ file, current, bytes });
  }
  for (const [file, hash] of selected.files) {
    if (planned.has(file) || owners.get(file).length > 1) continue;
    try {
      const current = await projectBytes(root, file);
      if (current === null) continue;
      if (digest(current) === hash) removals.push({ file, current });
      else warnings.push(`Left edited stale file in place: ${file}`);
    } catch (error) {
      if (!(error instanceof PathConflict)) throw error;
      warnings.push(`Left unsafe stale path in place: ${error.message}`);
    }
  }
  selected.files = new Map([...planned].map(([file, { hash }]) => [file, hash]));

  const states = [];
  for (const manifest of dirty) {
    const bytes = manifestBytes(manifest);
    if (!sameBytes(bytes, manifest.bytes)) {
      states.push({ file: stateFile(manifest.host), current: manifest.bytes, bytes });
    }
  }
  return { root, writes, removals, states, unchanged, warnings };
}

/** Install a project-local adapter; if supplied, confirm must approve the read-only plan first. */
export async function installProfile(root, host, { confirm } = {}) {
  const plan = await prepareInstall(root, host);
  const { writes, removals, states, unchanged, warnings } = plan;
  const result = { host, written: writes.map(({ file }) => file), unchanged, removed: removals.map(({ file }) => file), warnings };
  if (confirm) {
    const approved = await confirm(structuredClone({ ...result, stateFiles: states.map(({ file }) => file) }));
    if (!approved) return null;
    // The checkout may have changed while the operator was reading the preview.
    if (!isDeepStrictEqual(plan, await prepareInstall(root, host))) {
      throw new Error("The install plan changed during confirmation. Run the wizard again.");
    }
  }

  for (const { file, current, bytes } of writes) await replace(plan.root, file, current, bytes);
  for (const { file, current } of removals) {
    if (!sameBytes(await projectBytes(plan.root, file), current)) throw new Error(`Changed during install: ${file}`);
    await unlink(join(plan.root, file));
  }
  for (const { file, current, bytes } of states) await replace(plan.root, file, current, bytes);
  return result;
}

const protection = "Cooperative project protection, not an OS sandbox. Host permissions remain in effect.";

async function doctor(root, host) {
  requireHost(host);
  const catalog = await readCatalog(root);
  return {
    host,
    scope: "project-local",
    protection,
    capabilities: nativeCapabilities(host) ?? null,
    limitations: profileLimitations(host),
    profileFiles: [...profileFiles(host, catalog).keys()].sort(),
    nativeFiles: [...nativeFiles(host).keys()].sort(),
  };
}

async function run(root, [command, ...args]) {
  if ((command === undefined && process.stdin.isTTY && process.stdout.isTTY) ||
      (command === "wizard" && args.length === 0)) {
    await runWizard({
      root,
      input: process.stdin,
      output: process.stdout,
      protection,
      install: (host, confirm) => installProfile(root, host, { confirm }),
    });
  } else if (command === "install" && args.length === 1) {
    const result = await installProfile(root, args[0]);
    for (const warning of result.warnings) console.error(warning);
    console.log(`${result.host}: ${result.written.length} written, ${result.unchanged.length} unchanged, ${result.removed.length} removed.`);
  } else if (command === "print" && (args.length === 2 || (args.length > 2 && args[2] === "--"))) {
    const [host, skill] = args;
    requireHost(host);
    process.stdout.write(await renderSkill(root, skill, args.slice(3).join(" "), host));
  } else if (command === "inputs" && args.length === 1) {
    process.stdout.write(await skillInputs(root, args[0]));
  } else if (command === "doctor" && args.length === 1) {
    console.log(JSON.stringify(await doctor(root, args[0]), null, 2));
  } else {
    throw new Error("Usage: node tools/harness/install.mjs [wizard | install <host> | print <host> <skill> [-- <args...>] | inputs <skill> | doctor <host>]");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await run(process.cwd(), process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
