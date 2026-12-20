import { readFile } from "node:fs/promises";

const hasArg = process.argv.length > 2;
const hasEnv = Object.hasOwn(process.env, "RELEASE_TAG");
const releaseTag = hasArg ? process.argv[2] : hasEnv ? process.env.RELEASE_TAG : undefined;
const files = ["package.json", "openclaw.plugin.json", "ooda.plugin.json", "package-lock.json"];
const [packageJson, openclawManifest, oodaManifest, packageLock] = await Promise.all(files.map(readJson));

if (packageJson.name !== "@unblocklabs/unblock-memory") {
  throw new Error(`Unexpected package name: ${String(packageJson.name)}`);
}

let expectedVersion;
if (releaseTag !== undefined) {
  const match = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u.exec(releaseTag);
  if (match === null) {
    throw new Error(`Release tag must match vX.Y.Z or vX.Y.Z-prerelease, got: ${JSON.stringify(releaseTag)}`);
  }
  expectedVersion = match[1];
} else {
  if (typeof packageJson.version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(packageJson.version)) {
    throw new Error(`package.json version must be valid semver, got: ${String(packageJson.version)}`);
  }
  expectedVersion = packageJson.version;
}

const targets = [
  ["package.json", packageJson.version],
  ["openclaw.plugin.json", openclawManifest.version],
  ["ooda.plugin.json", oodaManifest.version],
  ["package-lock.json (version)", packageLock.version],
  ['package-lock.json (packages[""].version)', packageLock.packages?.[""]?.version],
];

for (const [label, version] of targets) {
  if (version !== expectedVersion) {
    throw new Error(`${label} is ${String(version)}, expected ${expectedVersion}`);
  }
}

console.log(`Release versions match (${releaseTag ? `tag ${releaseTag}` : "workspace"}): ${expectedVersion}`);

async function readJson(path) {
  return JSON.parse(await readFile(new URL(`../${path}`, import.meta.url), "utf8"));
}
