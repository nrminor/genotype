# Consumer E2E tests

Run `mise run check-consumer` to build and pack the staged artifacts, install them with pnpm in an isolated copy of `template/`, and check type declarations and runtime imports under Node. This is separate from artifact staging and can fail while npm packaging is being qualified.

To include the packed browser check on the same tarballs, install Chromium with
`mise exec -- pnpm exec playwright install chromium` and then run
`mise run check-consumer -- --browser`. The browser check uses a production Vite
build without aliases or a manual WASM copy.

The packed npm workflow builds both native addons, stages the complete set,
and uses `mise run check-consumer -- --pack-dir candidate` to pack it once.
For an already packed candidate, run
`mise run check-consumer -- --tarballs-dir candidate --native-target darwin-arm64`
(use `linux-x64-gnu` on Linux). This mode does not rebuild or repack.
