import { detectRuntime as detectHostRuntime } from "#host";

export { getPlatform } from "#host";

export const detectRuntime: () => "node" | "bun" | "deno" | "browser" = detectHostRuntime;
