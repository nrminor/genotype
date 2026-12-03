import { readFile } from "node:fs/promises";
import type { Layer } from "effect";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { BackendService, NativeAddonLoadError, NativeAddonNotFoundError } from "./common";
import { nativeLayer, nativeTarget } from "./node-native";
import { makeWasmLayer, type WasmInitializationError } from "./wasm";

export { getNodeNativeKernelSync } from "./node-native";

export const backendLayer: Layer.Layer<
  BackendService,
  NativeAddonNotFoundError | NativeAddonLoadError | WasmInitializationError
> = nativeTarget
  ? nativeLayer
  : makeWasmLayer(() =>
      readFile(new URL(import.meta.resolve("@genotype-ts/engine-wasm/genotype_wasm_bg.wasm")))
    );

export function detectRuntime(): "node" | "bun" | "deno" {
  if (Reflect.get(globalThis, "Bun") !== undefined) return "bun";
  if (Reflect.get(globalThis, "Deno") !== undefined) return "deno";
  return "node";
}

export function getPlatform() {
  return detectRuntime() === "bun" ? BunServices.layer : NodeServices.layer;
}
