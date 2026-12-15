import { readFileSync } from "node:fs";

const errors = [];
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    errors.push(`${path}: cannot parse JSON (${error.message})`);
    return {};
  }
}

const pkg = readJson("package.json");
const config = readJson("release-please-config.json");
const manifest = readJson(".release-please-manifest.json");
const packages = Object.keys(config.packages ?? {});
const rootPackage = config.packages?.["."];

if (packages.length !== 1 || packages[0] !== ".") {
  errors.push("release-please-config.json must configure exactly one root package at '.'");
}
if (rootPackage?.["release-type"] !== "node") {
  errors.push("the root release-please package must use release-type 'node'");
}
if (rootPackage?.["include-component-in-tag"] !== false) {
  errors.push("include-component-in-tag must be false so tags stay in the vX.Y.Z form");
}
if (rootPackage?.["changelog-type"] !== "compact") {
  errors.push("changelog-type must be 'compact' so the custom release-please runner owns release notes");
}
if (!semver.test(pkg.version ?? "")) {
  errors.push(`package.json version is not valid semver: ${pkg.version ?? "<missing>"}`);
}
if (!semver.test(manifest["."] ?? "")) {
  errors.push(`.release-please-manifest.json root version is not valid semver: ${manifest["."] ?? "<missing>"}`);
}
if (manifest["."] !== pkg.version) {
  errors.push(`manifest version (${manifest["."] ?? "<missing>"}) must match package.json version (${pkg.version ?? "<missing>"})`);
}
if (config["bootstrap-sha"] && !/^[0-9a-f]{40}$/.test(config["bootstrap-sha"])) {
  errors.push("bootstrap-sha must be a full 40-character commit SHA");
}

if (errors.length) {
  for (const error of errors) console.error(`release-config: ${error}`);
  process.exit(1);
}

console.log(`release-please configuration is valid for ${pkg.name}@${pkg.version}`);
