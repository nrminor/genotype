// Workspace exports point into dist; the staged package is rooted there.
export function packageExports(exports) {
  if (typeof exports === "string") {
    if (exports.startsWith("./src/") && exports.endsWith(".ts")) {
      return "./" + exports.slice(6, -3) + ".d.ts";
    }
    return exports.replace(/^\.\/dist\//, "./");
  }
  if (exports === null) return null;
  return Object.fromEntries(
    Object.entries(exports).map(([key, target]) => [key, packageExports(target)])
  );
}
