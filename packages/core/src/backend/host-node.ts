import { Layer } from "effect";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { BackendService } from "./common";
import { nativeLayer } from "./node-native";
import { wasmLayer } from "./wasm";

export { getNodeNativeKernelSync } from "./node-native";

export const backendLayer = nativeLayer.pipe(
  Layer.catchTag("NativeAddonNotFoundError", () =>
    wasmLayer.pipe(Layer.catchTag("WasmInitializationError", () => BackendService.NullLayer))
  )
);

export function detectRuntime(): "node" | "bun" | "deno" {
  if (Reflect.get(globalThis, "Bun") !== undefined) return "bun";
  if (Reflect.get(globalThis, "Deno") !== undefined) return "deno";
  return "node";
}

export function getPlatform() {
  return detectRuntime() === "bun" ? BunServices.layer : NodeServices.layer;
}
