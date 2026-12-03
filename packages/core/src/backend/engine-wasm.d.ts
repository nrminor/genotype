declare module "@genotype-ts/engine-wasm" {
  const init: () => Promise<unknown> | unknown;
  export default init;
}
