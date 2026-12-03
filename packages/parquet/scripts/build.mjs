import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packageExports } from "../../../scripts/package-exports.mjs";
import { resolveEmittedImports } from "../../../scripts/resolve-emitted-imports.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const packageRoot = resolve(__dirname, "..");
const projectRoot = resolve(packageRoot, "../..");
const licensePath = join(projectRoot, "LICENSE");

const packageJson = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));

const normalizeWorkspaceDeps = (deps = {}) => {
  return Object.fromEntries(
    Object.entries(deps).map(([name, version]) => [
      name,
      typeof version === "string" && version.startsWith("workspace:")
        ? packageJson.version
        : version,
    ])
  );
};

const distDir = join(packageRoot, "dist");
rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

const tsconfigBuildPath = join(packageRoot, "tsconfig.build.json");
const tsconfigBuild = {
  compilerOptions: {
    strict: true,
    target: "ES2022",
    module: "ES2022",
    moduleResolution: "bundler",
    moduleDetection: "force",
    verbatimModuleSyntax: false,
    rewriteRelativeImportExtensions: true,
    allowSyntheticDefaultImports: true,
    esModuleInterop: true,
    forceConsistentCasingInFileNames: true,
    skipLibCheck: true,
    declaration: true,
    declarationMap: true,
    sourceMap: true,
    outDir: "./dist",
    rootDir: "./src",
    noEmit: false,
    lib: ["ES2022", "DOM"],
    types: ["node"],
    paths: {
      "@genotype-ts/core": ["../core/dist/index.d.ts"],
      "@genotype-ts/core/seqops": ["../core/dist/operations/index.d.ts"],
      "@genotype-ts/core/*": ["../core/dist/*"],
      "@genotype-ts/tabular": ["../tabular/dist/index.d.ts"],
      "@genotype-ts/tabular/*": ["../tabular/dist/*"],
      "@genotype-ts/parquet": ["./src/index.ts"],
      "@genotype-ts/parquet/*": ["./src/*"],
    },
  },
  include: ["src/**/*"],
  exclude: ["test", "dist", "docs", "node_modules"],
};

writeFileSync(tsconfigBuildPath, JSON.stringify(tsconfigBuild, null, 2));

const tsc = spawnSync("tsc", ["-p", tsconfigBuildPath], {
  cwd: packageRoot,
  stdio: "inherit",
});

rmSync(tsconfigBuildPath, { force: true });

if (tsc.status !== 0) {
  process.exit(tsc.status ?? 1);
}

resolveEmittedImports(distDir);

const distPackageJson = {
  name: packageJson.name,
  version: packageJson.version,
  description: packageJson.description,
  license: packageJson.license,
  repository: packageJson.repository,
  type: packageJson.type,
  main: "index.js",
  types: "index.d.ts",
  sideEffects: packageJson.sideEffects.map((path) => path.replace(/^\.\/dist\//, "./")),
  exports: packageExports(packageJson.exports),
  dependencies: normalizeWorkspaceDeps(packageJson.dependencies),
  peerDependencies: packageJson.peerDependencies,
};

writeFileSync(join(distDir, "package.json"), JSON.stringify(distPackageJson, null, 2));

if (existsSync(join(projectRoot, "README.md"))) {
  copyFileSync(join(projectRoot, "README.md"), join(distDir, "README.md"));
}

if (existsSync(licensePath)) {
  copyFileSync(licensePath, join(distDir, "LICENSE"));
}
