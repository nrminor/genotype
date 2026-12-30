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
    assert.equal(result.text, "@test\nA\n+\n!\n");
    assert.deepEqual(result.reversed, Array(3).fill("@q\nCGTT\n+\nJ#I!\n"));
    assert.equal(result.unavailable, true);
    assert.equal(result.pulled, false);
    assert.deepEqual(result.pairs, [
      ["a", null, "a"],
      ["p", "p/1", "p/2"],
      ["z", "z", null],
    ]);
    assert.equal(result.kind, "wasm");
    for (const format of ["fasta", "fastq"]) {
      const quality = format === "fastq";
      const rows = result.rows[format];
      assert.equal(rows.length, 2);
      // Equal sequences can retain either input; its other fields must stay together.
      assert.ok(
        JSON.stringify(rows[0]) === JSON.stringify(["a", "desc a", "AA", quality ? "II" : null]) ||
          JSON.stringify(rows[0]) === JSON.stringify(["dup", null, "AA", quality ? "##" : null])
      );
      assert.deepEqual(rows[1], ["b", "desc b", "TT", quality ? "!!" : null]);
      assert.deepEqual(result.retained[format], {
        rows: [
          ["upper", "upper desc", "C", quality ? "!" : ""],
          ["lower β", "description with spaces", "a", quality ? "I" : ""],
        ],
        end: null,
      });
      assert.deepEqual(result.cleanup[format], { closes: 1, closed: true, sequence: "AA" });
    }
    assert.ok(
      wasmResponses.some(
        (response) => response.ok() && response.headers()["content-type"] === "application/wasm"
      ),
      "Sorting must load the emitted WASM asset"
    );

    await page.route("**/*.wasm", (route) => route.fulfill({ status: 404 }));
    await page.reload();
    await page.waitForFunction(() => window.smoke !== undefined);
    assert.equal(await page.evaluate(() => window.smoke.initializationFailed), true);
    console.log(
      "Installed browser consumer passed WASM FASTQ transport, sort, retention, and cleanup"
    );
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
