import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const templateDir = join(projectRoot, "tests", "consumer-e2e", "template");
const publishRoot = join(projectRoot, "dist", "npm");
const { values } = parseArgs({
  options: {
    browser: { type: "boolean" },
    "pack-dir": { type: "string" },
    "tarballs-dir": { type: "string" },
    "native-target": { type: "string" },
    "node-wasm": { type: "boolean" },
  },
});
const packDir = values["pack-dir"];
const tarballsDir = values["tarballs-dir"];
const expectedTarget = values["native-target"];
const expectNodeWasm = values["node-wasm"];
if (packDir && (tarballsDir || expectedTarget || expectNodeWasm || values.browser)) {
  throw new Error("--pack-dir only packs an already staged candidate");
}
if (
  (expectedTarget && expectNodeWasm) ||
  Boolean(tarballsDir) !== Boolean(expectedTarget || expectNodeWasm)
) {
  throw new Error("--tarballs-dir requires exactly one of --native-target or --node-wasm");
}

const run = (command, args, cwd = projectRoot) => {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
};

const tarballName = (packageName) => packageName.replace(/^@/, "").replaceAll("/", "-");

function packStagedPackages(destination) {
  console.log("Packing tarballs...");
  for (const entry of readdirSync(publishRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const packageDir = join(publishRoot, entry.name);
    const { name } = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
    const tarball = join(destination, `${tarballName(name)}.tgz`);
    run("pnpm", ["--ignore-workspace", "pack", "--out", tarball], packageDir);
  }
}

if (packDir) {
  const destination = resolve(packDir);
  mkdirSync(destination);
  packStagedPackages(destination);
  process.exit(0);
}

const artifactsDir = tarballsDir
  ? resolve(tarballsDir)
  : mkdtempSync(join(tmpdir(), "genotype-consumer-artifacts-"));
if (!tarballsDir) {
  console.log("Building publish artifacts (core/tabular/parquet)...");
  run("pnpm", ["run", "build"]);
  run("pnpm", ["run", "build:publish-artifacts"]);
  packStagedPackages(artifactsDir);
}

const requireTarball = (packageName) => {
  const tarball = join(artifactsDir, `${tarballName(packageName)}.tgz`);
  if (!existsSync(tarball)) throw new Error(`Missing packed tarball for ${packageName}`);
  return tarball;
};

const nativeTarget = tarballsDir
  ? expectedTarget
  : (await import("../packages/core/dist/backend/node-native.js")).nativeTarget;
const nativePackageName = nativeTarget && `@genotype-ts/engine-${nativeTarget}`;
if (nativePackageName) requireTarball(nativePackageName);
// Resolve optional packages from this candidate, not npm, even on the other matrix leg.
const nativeOverrides = Object.fromEntries(
  readdirSync(artifactsDir)
    .map((file) => /^genotype-ts-engine-(?!wasm\.tgz$)([\w-]+)\.tgz$/.exec(file))
    .filter(Boolean)
    .map(([file, target]) => [`@genotype-ts/engine-${target}`, `file:${join(artifactsDir, file)}`])
);

const writeConsumerPackageJson = (consumerDir) => {
  const packageJson = JSON.parse(readFileSync(join(consumerDir, "package.json"), "utf8"));
  packageJson.dependencies = {
    ...packageJson.dependencies,
    "@genotype-ts/core": `file:${requireTarball("@genotype-ts/core")}`,
    "@genotype-ts/tabular": `file:${requireTarball("@genotype-ts/tabular")}`,
    "@genotype-ts/parquet": `file:${requireTarball("@genotype-ts/parquet")}`,
  };
  const overrides = {
    "@genotype-ts/core": packageJson.dependencies["@genotype-ts/core"],
    "@genotype-ts/tabular": packageJson.dependencies["@genotype-ts/tabular"],
    "@genotype-ts/parquet": packageJson.dependencies["@genotype-ts/parquet"],
    "@genotype-ts/engine-wasm": `file:${requireTarball("@genotype-ts/engine-wasm")}`,
    ...nativeOverrides,
  };
  // JSON is valid YAML. Match the workspace policy for this optional accelerator.
  const installConfig = { overrides, allowBuilds: { "msgpackr-extract": false } };
  writeFileSync(join(consumerDir, "pnpm-workspace.yaml"), JSON.stringify(installConfig));
  writeFileSync(join(consumerDir, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`);
};

const runConsumer = (label, scripts, installFlags = []) => {
  const consumerDir = mkdtempSync(join(tmpdir(), `genotype-consumer-${label}-`));
  cpSync(templateDir, consumerDir, { recursive: true });
  cpSync(
    join(projectRoot, "packages/core/test/fixtures/valid-alignments.bam"),
    join(consumerDir, "valid-alignments.bam")
  );
  writeConsumerPackageJson(consumerDir);
  console.log(`Running ${label} consumer check in ${consumerDir}`);
  run("pnpm", ["install", "--no-frozen-lockfile", ...installFlags], consumerDir);
  for (const script of scripts) {
    run("pnpm", ["run", script], consumerDir);
  }
  return consumerDir;
};

if (values.browser) {
  const consumerDir = runConsumer("browser", []);
  run(process.execPath, ["scripts/browser-consumer.mjs", consumerDir]);
}

if (nativePackageName) {
  runConsumer("native", ["check", "runtime:engine-native"]);
  runConsumer("missing-native", ["runtime:missing-native"], ["--no-optional"]);
} else {
  runConsumer("wasm", ["check", "runtime:engine-wasm"]);
}

console.log("✅ External consumer checks passed");
