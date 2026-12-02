# Consumer E2E tests

Run `mise run check-consumer` to build and pack the staged artifacts, install them with pnpm in an isolated copy of `template/`, and check type declarations and runtime imports under Node. This is separate from artifact staging and can fail while npm packaging is being qualified.
