import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import remapping from "@jridgewell/remapping";
import MagicString from "magic-string";
import { parseSync } from "oxc-parser";

function moduleSpecifier(node) {
  switch (node.type) {
    case "ImportDeclaration":
    case "ExportNamedDeclaration":
    case "ExportAllDeclaration":
    case "ImportExpression":
    case "TSImportType":
      return node.source;
    case "TSModuleDeclaration":
      return node.id;
  }
}

function* specifiers(node) {
  if (Array.isArray(node)) {
    for (const child of node) yield* specifiers(child);
    return;
  }
  if (!node || typeof node !== "object") return;

  const specifier = moduleSpecifier(node);
  if (specifier?.type === "Literal" && /^\.{1,2}\//.test(specifier.value)) yield specifier;
  for (const child of Object.values(node)) yield* specifiers(child);
}

function relativeSuffix(file, specifier) {
  const target = resolve(dirname(file), specifier);
  const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile();
  const hasModule = (path) =>
    isFile(path + ".js") || (file.endsWith(".d.ts") && isFile(path + ".d.ts"));

  if (isFile(target)) return "";
  if (hasModule(target)) return ".js";
  if (hasModule(join(target, "index"))) return specifier.endsWith("/") ? "index.js" : "/index.js";
  throw new Error(file + ": cannot resolve emitted import " + JSON.stringify(specifier));
}

export function resolveEmittedImports(distDir) {
  for (const relative of readdirSync(distDir, { recursive: true })) {
    if (!relative.endsWith(".js") && !relative.endsWith(".d.ts")) continue;

    const file = join(distDir, relative);
    const source = readFileSync(file, "utf8");
    const { errors, program } = parseSync(file, source);
    if (errors.length)
      throw new Error(file + ": " + errors.map(({ message }) => message).join("; "));

    const output = new MagicString(source);
    for (const { end, value } of specifiers(program)) {
      const suffix = relativeSuffix(file, value);
      if (suffix) output.appendLeft(end - 1, suffix);
    }
    if (!output.hasChanged()) continue;

    const mapFile = file + ".map";
    const originalMap = JSON.parse(readFileSync(mapFile, "utf8"));
    const editMap = output.generateDecodedMap({ source: relative, hires: true });
    // Compose emitted-to-original and rewritten-to-emitted positions.
    const map = remapping([editMap, originalMap], () => null);
    writeFileSync(mapFile, map.toString());
    writeFileSync(file, output.toString());
  }
}
