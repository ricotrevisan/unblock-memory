#!/usr/bin/env node
/**
 * Single-command release helper for @unblocklabs/unblock-memory.
 *
 * Atomically updates all five version fields across:
 *   - package.json
 *   - openclaw.plugin.json
 *   - ooda.plugin.json
 *   - package-lock.json (root version + packages[""].version)
 * rebuilds dist/, verifies release:check + dist:check (and preflight unless
 * --skip-preflight), warns if @unblocklabs/qmd is behind sibling ../qmd or npm,
 * and optionally commits + creates an annotated vX.Y.Z tag (never auto-pushes).
 *
 * Usage:
 *   npm run release -- <patch|minor|major|X.Y.Z> [--dry-run] [--no-commit] [--no-tag] [--skip-preflight]
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/u;

const args = process.argv.slice(2);
let bumpArg = "";
let dryRun = false;
let noCommit = false;
let noTag = false;
let skipPreflight = false;

for (const arg of args) {
  if (arg === "--dry-run") dryRun = true;
  else if (arg === "--no-commit") noCommit = true;
  else if (arg === "--no-tag") noTag = true;
  else if (arg === "--skip-preflight") skipPreflight = true;
  else if (arg === "-h" || arg === "--help") {
    console.log("Usage: npm run release -- <patch|minor|major|X.Y.Z> [--dry-run] [--no-commit] [--no-tag] [--skip-preflight]");
    process.exit(0);
  } else if (arg.startsWith("-")) {
    fail(`Unknown option: ${arg}`);
  } else if (bumpArg) {
    fail(`Unexpected extra argument: ${arg}`);
  } else {
    bumpArg = arg;
  }
}

if (!bumpArg) {
  fail("Missing version argument. Usage: npm run release -- <patch|minor|major|X.Y.Z> [--dry-run] [--no-commit] [--no-tag] [--skip-preflight]");
}

const packageJsonPath = resolve(root, "package.json");
const openclawManifestPath = resolve(root, "openclaw.plugin.json");
const oodaManifestPath = resolve(root, "ooda.plugin.json");
const packageLockPath = resolve(root, "package-lock.json");

const [pkg, openclawManifest, oodaManifest, pkgLock] = await Promise.all([
  readJson(packageJsonPath),
  readJson(openclawManifestPath),
  readJson(oodaManifestPath),
  readJson(packageLockPath),
]);

const currentVersion = String(pkg.version ?? "");
const nextVersion = computeVersion(currentVersion, bumpArg);
const tag = `v${nextVersion}`;

console.log(`Current version: ${currentVersion}`);
console.log(`Target version:  ${nextVersion}`);

// Warn (never block) if @unblocklabs/qmd pin is behind sibling ../qmd or npm latest.
await checkQmdPin(pkg.dependencies?.["@unblocklabs/qmd"]);

if (!dryRun && !noCommit) {
  const branch = git(["branch", "--show-current"]).trim();
  if (branch !== "main") {
    fail(`Must be on main branch to create a release commit (currently on '${branch}'; pass --no-commit to bump in place)`);
  }
  const dirty = git(["status", "--porcelain"]).trim();
  if (dirty) {
    fail(`Working directory is not clean. Commit or stash changes first (or pass --no-commit):\n${dirty}`);
  }
}

if (!dryRun && !noCommit && !noTag) {
  if (tagExists(tag)) {
    fail(`Tag ${tag} already exists`);
  }
}

// Always validate current workspace alignment first.
runNpm(["run", "release:check"]);

if (dryRun) {
  console.log("");
  console.log(`[dry-run] Would bump 5 version fields from ${currentVersion} -> ${nextVersion}:`);
  console.log("  - package.json (version)");
  console.log("  - openclaw.plugin.json (version)");
  console.log("  - ooda.plugin.json (version)");
  console.log("  - package-lock.json (version + packages[\"\"].version)");
  console.log("[dry-run] Would run: npm run build, npm run release:check -- " + tag + ", npm run dist:check" + (skipPreflight ? "" : ", npm run preflight"));
  if (!noCommit) {
    console.log(`[dry-run] Would commit 'release: ${tag}'${noTag ? " (--no-tag)" : ` and tag ${tag}`}.`);
  }
  process.exit(0);
}

// Snapshot manifests before mutating so any build/check/preflight failure rolls back cleanly.
const originalManifests = await Promise.all([
  [packageJsonPath, readFile(packageJsonPath, "utf8")],
  [openclawManifestPath, readFile(openclawManifestPath, "utf8")],
  [oodaManifestPath, readFile(oodaManifestPath, "utf8")],
  [packageLockPath, readFile(packageLockPath, "utf8")],
].map(async ([filePath, contentPromise]) => [filePath, await contentPromise]));
const distWasClean = git(["status", "--porcelain", "--", "dist"]).trim() === "";

async function rollback() {
  await Promise.all(originalManifests.map(([filePath, content]) => writeFile(filePath, content, "utf8")));
  if (distWasClean) {
    try {
      git(["checkout", "--", "dist"]);
    } catch {
      // Best-effort restore of tracked dist files.
    }
  }
}

// Update all 5 version fields cleanly.
pkg.version = nextVersion;
openclawManifest.version = nextVersion;
oodaManifest.version = nextVersion;
pkgLock.version = nextVersion;
if (pkgLock.packages && typeof pkgLock.packages === "object" && pkgLock.packages[""]) {
  pkgLock.packages[""].version = nextVersion;
} else {
  fail('package-lock.json is missing packages[""]');
}

try {
  await Promise.all([
    writeJson(packageJsonPath, pkg),
    writeJson(openclawManifestPath, openclawManifest),
    writeJson(oodaManifestPath, oodaManifest),
    writeJson(packageLockPath, pkgLock),
  ]);

  // Rebuild dist/ (updates dist/ooda.plugin.json too) and verify parity + version lockstep.
  runNpm(["run", "build"]);
  runNpm(["run", "release:check", "--", tag]);
  runNpm(["run", "dist:check"]);

  if (!skipPreflight) {
    runNpm(["run", "preflight"]);
  }
} catch (error) {
  console.error("\nRelease failed — restoring manifests and dist/...");
  await rollback();
  throw error;
}

if (noCommit) {
  console.log(`\nBumped workspace to ${nextVersion} (--no-commit).`);
  process.exit(0);
}

git(["add", "package.json", "package-lock.json", "openclaw.plugin.json", "ooda.plugin.json", "dist"]);
git(["commit", "-m", `release: ${tag}`]);
if (!noTag) {
  git(["tag", "-a", tag, "-m", tag]);
}

console.log("");
console.log(noTag ? `Created commit for ${tag} (--no-tag).` : `Created commit and annotated tag ${tag}.`);
console.log("");
console.log("Next steps when ready to publish:");
console.log(noTag
  ? "  git push origin main"
  : `  git push origin main refs/tags/${tag}\n  gh release create ${tag} --verify-tag --generate-notes --title ${tag}`);

function computeVersion(current, spec) {
  const match = SEMVER_RE.exec(current);
  if (!match) fail(`Current package.json version is not valid semver: ${current}`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (spec === "major") return `${major + 1}.0.0`;
  if (spec === "minor") return `${major}.${minor + 1}.0`;
  if (spec === "patch") return `${major}.${minor}.${patch + 1}`;
  const nextMatch = SEMVER_RE.exec(spec);
  if (!nextMatch) fail(`Invalid version '${spec}'. Expected patch, minor, major, or X.Y.Z`);
  const next = [Number(nextMatch[1]), Number(nextMatch[2]), Number(nextMatch[3])];
  const cur = [major, minor, patch];
  const cmp = next[0] !== cur[0] ? next[0] - cur[0] : next[1] !== cur[1] ? next[1] - cur[1] : next[2] - cur[2];
  if (cmp <= 0) fail(`Target version '${spec}' must be strictly greater than current version '${current}'`);
  return spec;
}

async function checkQmdPin(pinned) {
  if (typeof pinned !== "string" || !pinned.trim()) return;
  const siblingPath = resolve(root, "../qmd/package.json");
  let siblingVersion;
  if (existsSync(siblingPath)) {
    try {
      const siblingPkg = await readJson(siblingPath);
      if (siblingPkg.name === "@unblocklabs/qmd" && typeof siblingPkg.version === "string") {
        siblingVersion = siblingPkg.version;
      }
    } catch {
      // Ignore unreadable sibling checkout.
    }
  }
  let npmLatest;
  try {
    npmLatest = execFileSync("npm", ["view", "@unblocklabs/qmd", "version"], {
      cwd: root,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // Offline or registry unavailable — stay non-blocking.
  }
  const cleanPinned = pinned.replace(/^[~^]/u, "");
  const newerSibling = siblingVersion && siblingVersion !== cleanPinned;
  const newerNpm = npmLatest && npmLatest !== cleanPinned;
  if (newerSibling || newerNpm) {
    const details = [
      siblingVersion ? `../qmd=${siblingVersion}` : null,
      npmLatest ? `npm latest=${npmLatest}` : null,
    ].filter(Boolean).join(", ");
    console.warn(`\n⚠️  @unblocklabs/qmd is pinned to ${pinned} (${details}).`);
    console.warn(`   If you want to include the newer QMD release, bump it with:\n   npm install --save-exact @unblocklabs/qmd@${npmLatest ?? siblingVersion}\n`);
  }
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function runNpm(npmArgs) {
  execFileSync("npm", npmArgs, { cwd: root, stdio: "inherit" });
}

function git(gitArgs) {
  return execFileSync("git", gitArgs, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function tagExists(name) {
  try {
    execFileSync("git", ["rev-parse", "-q", "--verify", `refs/tags/${name}`], { cwd: root, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}
