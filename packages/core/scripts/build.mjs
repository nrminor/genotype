import { spawnSync } from "child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { dirname, join, resolve } from "path";
import process from "process";
import { fileURLToPath } from "url";
import { packageExports } from "../../../scripts/package-exports.mjs";
import { resolveEmittedImports } from "../../../scripts/resolve-emitted-imports.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageRoot = resolve(__dirname, "..");
const projectRoot = resolve(packageRoot, "../..");
const licensePath = join(projectRoot, "LICENSE");
const packageJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));

const args = process.argv.slice(2);
const buildLib = args.find((arg) => arg === "--lib");
const buildNative = args.find((arg) => arg === "--native");
const buildWasm = args.find((arg) => arg === "--wasm");
const isDev = args.includes("--dev");
const nativeDir = join(packageRoot, "src", "native");
const napiManifestPath = join(projectRoot, "crates", "napi-adapter", "Cargo.toml");
const wasmAdapterDir = join(projectRoot, "crates", "wasm-adapter");

if (!buildLib && !buildNative && !buildWasm) {
  console.error("Error: Please specify --lib, --native, --wasm, or a combination");
  process.exit(1);
}

// Removed: getZigTarget function (migrated to Rust workspace)

const replaceLinks = (text) => {
  return packageJson.homepage
    ? text.replace(
        /(\[.*?\]\()(\.\/.*?\))/g,
        (_, p1, p2) => `${p1}${packageJson.homepage}/blob/HEAD/${p2.replace("./", "")}`
      )
    : text;
};

const requiredFields = ["name", "version", "license", "repository", "description"];
const missingRequired = requiredFields.filter((field) => !packageJson[field]);
if (missingRequired.length > 0) {
  console.error(`Error: Missing required fields in package.json: ${missingRequired.join(", ")}`);
  process.exit(1);
}

if (buildNative) {
  console.log(`Building native addon via napi-rs (${isDev ? "debug" : "release"})...`);

  const napiArgs = [
    "build",
    "--platform",
    "--manifest-path",
    napiManifestPath,
    "--package-json-path",
    join(packageRoot, "package.json"),
    "--output-dir",
    nativeDir,
    "--js-package-name",
    "@genotype-ts/engine",
    "--js",
    "index.cjs",
    ...(isDev ? [] : ["--release"]),
  ];
  const napiBuild = spawnSync("napi", napiArgs, {
    cwd: projectRoot,
    stdio: "inherit",
  });

  if (napiBuild.error) {
    console.error("Error: napi build failed to start — is @napi-rs/cli installed?");
    process.exit(1);
  }

  if (napiBuild.status !== 0) {
    console.error("Error: napi build failed");
    process.exit(1);
  }

  const nodeFiles = readdirSync(nativeDir).filter((f) => f.endsWith(".node"));
  if (nodeFiles.length === 0) {
    console.error(`Error: No .node file found in ${nativeDir} after build`);
    process.exit(1);
  }

  console.log(`Built native addon: ${nodeFiles.join(", ")}`);
}

if (buildWasm) {
  console.log(`Building wasm adapter via wasm-pack (${isDev ? "debug" : "release"})...`);

  const wasmPackArgs = ["build", wasmAdapterDir, "--target", "web", ...(isDev ? ["--dev"] : [])];
  const wasmBuild = spawnSync("wasm-pack", wasmPackArgs, {
    cwd: projectRoot,
    stdio: "inherit",
  });

  if (wasmBuild.error) {
    console.error("Error: wasm-pack build failed to start — is wasm-pack installed?");
    process.exit(1);
  }

  if (wasmBuild.status !== 0) {
    console.error("Error: wasm-pack build failed");
    process.exit(1);
  }

  const pkgDir = join(wasmAdapterDir, "pkg");
  const wasmFiles = readdirSync(pkgDir).filter((f) => f.endsWith(".wasm"));
  if (wasmFiles.length === 0) {
    console.error(`Error: No .wasm file found in ${pkgDir} after build`);
    process.exit(1);
  }

  console.log(`Built wasm adapter: ${wasmFiles.join(", ")}`);
}

if (buildLib) {
  console.log("Building library...");

  const distDir = join(packageRoot, "dist");
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });

  console.log("Compiling TypeScript module tree...");

  const tsconfigBuildPath = join(packageRoot, "tsconfig.build.json");
  const tsconfigBuild = {
    extends: "./tsconfig.json",
    compilerOptions: {
      incremental: false,
      composite: false,
      module: "ES2022",
      declaration: true,
      emitDeclarationOnly: false,
      outDir: "./dist",
      noEmit: false,
      rootDir: "./src",
      types: ["node"],
      skipLibCheck: true,
    },
    include: ["src/**/*"],
    exclude: [
      "**/*.test.ts",
      "**/*.spec.ts",
      "src/examples/**/*",
      "src/benchmark/**/*",
      // Removed: src/zig/**/* (migrated to Rust)
      "src/native/**/*",
    ],
  };

  writeFileSync(tsconfigBuildPath, JSON.stringify(tsconfigBuild, null, 2));

  const tscResult = spawnSync("tsc", ["-p", tsconfigBuildPath], {
    cwd: packageRoot,
    stdio: "inherit",
  });

  rmSync(tsconfigBuildPath, { force: true });

  if (tscResult.error) {
    console.error(`Error: Failed to run tsc: ${tscResult.error.message}`);
    process.exit(1);
  }

  if (tscResult.status !== 0) {
    console.error("Error: TypeScript compilation failed");
    process.exit(tscResult.status ?? 1);
  } else {
    console.log("TypeScript compilation complete");
  }

  if (!existsSync(join(distDir, "index.js")) || !existsSync(join(distDir, "index.d.ts"))) {
    console.error("Error: Core dist outputs missing after TypeScript compilation");
    process.exit(1);
  }

  resolveEmittedImports(distDir);

  writeFileSync(
    join(distDir, "package.json"),
    JSON.stringify(
      {
        name: packageJson.name,
        module: "index.js",
        main: "index.js",
        types: "index.d.ts",
        type: packageJson.type,
        version: packageJson.version,
        description: packageJson.description,
        keywords: packageJson.keywords,
        license: packageJson.license,
        author: packageJson.author,
        homepage: packageJson.homepage,
        repository: packageJson.repository,
        bugs: packageJson.bugs,
        exports: packageExports(packageJson.exports),
        imports: packageExports(packageJson.imports),
        sideEffects: packageJson.sideEffects,
        dependencies: packageJson.dependencies,
      },
      null,
      2
    )
  );

  writeFileSync(
    join(distDir, "README.md"),
    replaceLinks(readFileSync(join(projectRoot, "README.md"), "utf8"))
  );
  if (existsSync(licensePath)) {
    copyFileSync(licensePath, join(distDir, "LICENSE"));
  }

  console.log("Library built at:", distDir);
}
