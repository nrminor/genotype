/**
 * Memory management strategies for large-scale genomic data processing
 *
 * Provides constant-memory algorithms for operations on datasets larger than available RAM
 * Includes external sorting, memory monitoring, and disk-based processing strategies
 */

import { createStreamPromise } from "@genotype-ts/core/io/file-reader";
import { deleteFile, writeString } from "@genotype-ts/core/io/file-writer";
import { readLines } from "@genotype-ts/core/io/stream-utils";

/**
 * Memory management strategy for operations
 */
export enum MemoryStrategy {
  STREAMING = "streaming", // Pure streaming, O(1) memory
  BUFFERED = "buffered", // Small buffer for performance
  EXTERNAL = "external", // Disk-based for huge datasets
  BLOOM_FILTER = "bloom_filter", // Probabilistic for deduplication
}

/**
 * Memory monitor interface for tracking and managing memory usage
 */
export interface MemoryMonitor {
  heapUsed(): number;
  heapLimit(): number;
  shouldSwitchToExternal(): boolean;
  suggestGC(): void;
}

/**
 * Default memory monitor implementation
 * Switches to external algorithms when heap usage exceeds threshold
 */
export class DefaultMemoryMonitor implements MemoryMonitor {
  private readonly threshold: number;

  constructor(thresholdBytes: number = 1_000_000_000) {
    // Default 1GB
    this.threshold = thresholdBytes;
  }

  heapUsed(): number {
    return process.memoryUsage().heapUsed;
  }

  heapLimit(): number {
    return process.memoryUsage().heapTotal;
  }

  shouldSwitchToExternal(): boolean {
    return this.heapUsed() > this.threshold;
  }

  suggestGC(): void {
    if (typeof global !== "undefined" && global.gc) {
      global.gc();
    }
  }
}

/** Buffer that reacts to memory pressure. */
export class AdaptiveBuffer<T> {
  private buffer: T[] = [];
  private readonly monitor: MemoryMonitor;

  constructor(
    private readonly maxSize: number = 10000,
    monitor?: MemoryMonitor
  ) {
    this.monitor = monitor ?? new DefaultMemoryMonitor();
  }

  /**
   * Add item to buffer, flushing if necessary
   */
  async add(item: T, flushCallback: (items: T[]) => Promise<void>): Promise<void> {
    this.buffer.push(item);

    if (this.shouldFlush()) {
      await this.flush(flushCallback);
    }
  }

  /**
   * Determine if buffer should be flushed
   */
  private shouldFlush(): boolean {
    return this.buffer.length >= this.maxSize || this.monitor.shouldSwitchToExternal();
  }

  /**
   * Flush buffer contents
   */
  async flush(callback: (items: T[]) => Promise<void>): Promise<void> {
    if (this.buffer.length === 0) return;

    const items = this.buffer;
    this.buffer = [];
    await callback(items);

    // Suggest GC after large flush
    if (items.length > this.maxSize / 2) {
      this.monitor.suggestGC();
    }
  }

  /**
   * Get current buffer size
   */
  size(): number {
    return this.buffer.length;
  }

  /**
   * Clear buffer without flushing
   */
  clear(): void {
    this.buffer = [];
  }
}

/**
 * Disk-based cache for intermediate results
 * Used when memory is constrained
 */
export class DiskCache<T> {
  private readonly cacheFiles = new Map<string, string>();
  private readonly tempDir: string;

  constructor(
    tempDir: string = "/tmp",
    private readonly serialize: (item: T) => string,
    private readonly deserialize: (data: string) => T
  ) {
    this.tempDir = tempDir;
  }

  /**
   * Store item to disk cache
   */
  async put(key: string, value: T): Promise<void> {
    const fileName = `${this.tempDir}/cache_${key}_${Date.now()}.tmp`;
    const data = this.serialize(value);
    await writeString(fileName, data);
    this.cacheFiles.set(key, fileName);
  }

  /**
   * Retrieve item from disk cache
   */
  async get(key: string): Promise<T | undefined> {
    const fileName = this.cacheFiles.get(key);
    if (fileName === undefined || fileName === null || fileName === "") return undefined;

    try {
      const stream = await createStreamPromise(fileName);
      let data = "";
      for await (const line of readLines(stream)) {
        data += line;
      }
      return this.deserialize(data);
    } catch {
      return undefined;
    }
  }

  /**
   * Check if key exists in cache
   */
  has(key: string): boolean {
    return this.cacheFiles.has(key);
  }

  /**
   * Remove item from cache
   */
  async delete(key: string): Promise<boolean> {
    const fileName = this.cacheFiles.get(key);
    if (fileName === undefined || fileName === null || fileName === "") return false;

    try {
      await deleteFile(fileName);
      this.cacheFiles.delete(key);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Clear entire cache
   */
  async clear(): Promise<void> {
    for (const [key, fileName] of this.cacheFiles) {
      try {
        await deleteFile(fileName);
      } catch (error) {
        // Log cleanup errors for debugging cache issues
        console.warn(
          `Failed to cleanup cache file ${fileName} for key ${key}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    this.cacheFiles.clear();
  }

  /**
   * Get cache size
   */
  size(): number {
    return this.cacheFiles.size;
  }
}
