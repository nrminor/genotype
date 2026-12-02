import { FileSystem, Layer, Path } from "effect";

export { wasmLayer as backendLayer } from "./wasm";

export const getNodeNativeKernelSync = () => undefined;
export const detectRuntime = () => "browser" as const;
export const getPlatform = () => Layer.merge(FileSystem.layerNoop({}), Path.layer);
