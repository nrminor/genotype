import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { chromium } from "playwright";
import { build, preview } from "vite";

const consumerDir = process.argv[2];
if (!consumerDir) throw new Error("Expected the directory of an installed tarball consumer");

const config = { root: realpathSync(consumerDir), configFile: false };
await build({ ...config, build: { target: "esnext" } });

const server = await preview({ ...config, preview: { host: "127.0.0.1", port: 0 } });
try {
  const url = server.resolvedUrls?.local[0];
  assert.ok(url, "Vite must serve the build on localhost");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const wasmResponses = [];
    page.on("response", (response) => {
      if (new URL(response.url()).pathname.endsWith(".wasm")) wasmResponses.push(response);
    });

    await page.goto(url);
    await page.waitForFunction(() => window.smoke !== undefined);
    const result = await page.evaluate(() => window.smoke);
    assert.equal(result.error, undefined);
    assert.deepEqual(result.rows, ["a:AA", "b:TT"]);
    assert.ok(
      wasmResponses.some(
        (response) => response.ok() && response.headers()["content-type"] === "application/wasm"
      ),
      "Sorting must load the emitted WASM asset"
    );

    await page.route("**/*.wasm", (route) => route.fulfill({ status: 404 }));
    await page.reload();
    await page.waitForFunction(() => window.smoke !== undefined);
    assert.equal(await page.evaluate(() => window.smoke.errorTag), "WasmInitializationError");
    console.log("Installed browser consumer passed WASM sort and dedup");
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
