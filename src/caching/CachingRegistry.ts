import * as fs from 'fs/promises';
import * as path from 'path';
import {
  TemplateNode,
  TemplateReference,
  TemplateReferenceTree,
  TemplateScanError,
} from '../types/templateReference';
import {
  isPathWithin,
  resolveExistingCanonicalPath,
  resolveExistingCanonicalPathAsync,
} from '../utils/templateSecurity';

const MAX_CACHE_FILE_BYTES = 16 * 1024 * 1024;
const CACHE_READ_CHUNK_BYTES = 64 * 1024;

export interface CacheEntry {
  fileUri: string;
  data: TemplateReferenceTree;
  fileSignatures?: Record<string, number>;
  configurationSignature?: string;
  timestamp: number;
  accessedAt: number;
  hitCount: number;
}

export interface CacheMetrics {
  hits: number;
  misses: number;
  evictions: number;
  totalRequests: number;
  maxSize: number;
  currentSize: number;
}

export class CachingRegistry {
  private cache: Map<string, CacheEntry>;
  private readonly maxSize: number;
  private readonly cachePath: string;
  private readonly cacheFileName: string;
  private readonly enabled: boolean;
  private metrics: CacheMetrics;
  private readonly accessLog: string[];

  constructor(
    cachePath: string,
    maxEntries: number = 1000,
    enabled: boolean = true
  ) {
    const resolvedCachePath = resolveExistingCanonicalPath(cachePath);
    const pathRoot = path.parse(resolvedCachePath).root;
    if (enabled && resolvedCachePath === pathRoot) {
      throw new Error('Refusing to use a filesystem root as the cache directory.');
    }
    this.cachePath = resolvedCachePath;
    this.cacheFileName = 'ado-cache.json';
    this.enabled = enabled;
    this.maxSize = maxEntries;
    this.metrics = {
      hits: 0,
      misses: 0,
      evictions: 0,
      totalRequests: 0,
      maxSize: maxEntries,
      currentSize: 0,
    };
    this.accessLog = [];
    this.cache = new Map<string, CacheEntry>();

    // Ensure cache directory exists
    if (enabled) {
      fs.mkdir(this.cachePath, { recursive: true }).catch(() => {
        console.warn(`[ADO Inspector] Could not create cache directory: ${this.cachePath}`);
      });
    }

  }

  /**
   * Get a cached entry, updating the access timestamp and hit count.
   * If not found, returns null.
   */
  private getCached(fileUri: string): CacheEntry | undefined {
    const entry = this.cache.get(fileUri);
    if (entry) {
      entry.accessedAt = Date.now();
      entry.hitCount++;
      this.metrics.hits++;
      this.metrics.totalRequests++;
      this.logAccess(fileUri, 'HIT');
      return entry;
    }
    return undefined;
  }

  /**
   * Get or build a cached entry. If not in cache, invokes the build function.
   */
  async getOrBuild(
    fileUri: string,
    build: () => Promise<TemplateReferenceTree>
  ): Promise<TemplateReferenceTree> {
    this.metrics.totalRequests++;
    const existing = this.getCached(fileUri);
    if (existing) {
      return existing.data;
    }

    // Cache miss
    this.metrics.misses++;
    const result = await build();
    this.cache.set(fileUri, {
      fileUri,
      data: result,
      fileSignatures: {},
      configurationSignature: undefined,
      timestamp: Date.now(),
      accessedAt: Date.now(),
      hitCount: 0,
    });
    this.metrics.currentSize = this.cache.size;

    if (this.cache.size > this.maxSize) {
      this.evictOldest();
    }

    this.logAccess(fileUri, 'BUILD');
    return result;
  }

  /**
   * Evict the least recently used entry.
   */
  private evictOldest(): void {
    let oldestFileUri: string | null = null;
    let oldestTime = Number.MAX_SAFE_INTEGER;

    for (const [fileUri, entry] of this.cache.entries()) {
      if (entry.accessedAt < oldestTime) {
        oldestTime = entry.accessedAt;
        oldestFileUri = fileUri;
      }
    }

    if (oldestFileUri) {
      const removed = this.cache.delete(oldestFileUri);
      if (removed) {
        this.metrics.evictions++;
      }
    }
  }

  /**
   * Log an access event.
   */
  private logAccess(fileUri: string, type: 'HIT' | 'BUILD' | 'MISS'): void {
    const logEntry = `${new Date().toISOString()} | ${fileUri} | ${type}`;
    this.accessLog.push(logEntry);
    if (this.accessLog.length > 1000) {
      this.accessLog.shift();
    }
  }

  /**
   * Save the cache to disk.
   */
  async persist(): Promise<void> {
    if (!this.enabled) {
      return;
    }

    const serializedEntries: string[] = [];
    let serializedBytes = 2;
    for (const [fileUri, entry] of this.cache.entries()) {
      const serializedEntry = JSON.stringify({
        fileUri,
        data: entry.data,
        fileSignatures: entry.fileSignatures,
        configurationSignature: entry.configurationSignature,
        timestamp: entry.timestamp,
        accessedAt: entry.accessedAt,
        hitCount: entry.hitCount,
      });
      serializedBytes += Buffer.byteLength(serializedEntry, 'utf8') +
        (serializedEntries.length > 0 ? 1 : 0);
      if (serializedBytes > MAX_CACHE_FILE_BYTES) {
        throw new Error(
          `Cache data exceeds the ${MAX_CACHE_FILE_BYTES}-byte persistence limit.`
        );
      }
      serializedEntries.push(serializedEntry);
    }

    await this.getCacheFilePath();
    await fs.mkdir(this.cachePath, { recursive: true });

    await fs.writeFile(
      await this.getCacheFilePath(),
      `[${serializedEntries.join(',')}]`,
      'utf-8'
    );
  }

  private async getCacheFilePath(): Promise<string> {
    const canonicalRoot = await resolveExistingCanonicalPathAsync(this.cachePath);
    if (path.resolve(canonicalRoot) !== path.resolve(this.cachePath)) {
      throw new Error('Cache directory path changed after it was validated.');
    }

    const cacheFilePath = await resolveExistingCanonicalPathAsync(
      path.join(canonicalRoot, this.cacheFileName)
    );
    if (!isPathWithin(canonicalRoot, cacheFilePath)) {
      throw new Error('Cache file path escapes the cache directory.');
    }
    return cacheFilePath;
  }

  /**
   * Restore the cache from disk.
   */
  async restoreFromDisk(): Promise<void> {
    if (!this.enabled) {
      return;
    }

    try {
      const cacheData = await this.readBoundedCacheFile(
        await this.getCacheFilePath()
      );
      const entries: unknown = JSON.parse(cacheData);
      if (!Array.isArray(entries)) {
        throw new Error('Cache data must be an array.');
      }
      if (entries.length > this.maxSize) {
        throw new Error(`Cache data exceeds the ${this.maxSize}-entry limit.`);
      }

      for (const value of entries) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          continue;
        }
        const entry = value as Partial<CacheEntry>;
        if (
          typeof entry.fileUri !== 'string' ||
          !this.isTemplateReferenceTree(entry.data) ||
          !this.isFiniteNumber(entry.timestamp)
        ) {
          continue;
        }
        const fileSignatures = this.isSignatureMap(entry.fileSignatures)
          ? entry.fileSignatures
          : undefined;
        this.cache.set(entry.fileUri, {
          fileUri: entry.fileUri,
          data: entry.data,
          fileSignatures,
          configurationSignature:
            typeof entry.configurationSignature === 'string'
              ? entry.configurationSignature
              : undefined,
          timestamp: entry.timestamp,
          accessedAt:
            this.isFiniteNumber(entry.accessedAt)
              ? entry.accessedAt
              : entry.timestamp,
          hitCount: this.isFiniteNumber(entry.hitCount) && entry.hitCount >= 0
            ? entry.hitCount
            : 0,
        });
      }

      while (this.cache.size > this.maxSize) {
        this.evictOldest();
      }

      this.metrics.currentSize = this.cache.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      console.warn(
        `[ADO Inspector] Could not restore cache: ${error}`
      );
    }
  }

  private async readBoundedCacheFile(filePath: string): Promise<string> {
    const file = await fs.open(filePath, 'r');
    try {
      const { size } = await file.stat();
      if (size > MAX_CACHE_FILE_BYTES) {
        throw new Error(`Cache file exceeds the ${MAX_CACHE_FILE_BYTES}-byte limit.`);
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      while (true) {
        const buffer = Buffer.allocUnsafe(
          Math.min(CACHE_READ_CHUNK_BYTES, MAX_CACHE_FILE_BYTES - totalBytes + 1)
        );
        const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) {
          break;
        }
        totalBytes += bytesRead;
        if (totalBytes > MAX_CACHE_FILE_BYTES) {
          throw new Error(`Cache file exceeds the ${MAX_CACHE_FILE_BYTES}-byte limit.`);
        }
        chunks.push(buffer.subarray(0, bytesRead));
      }
      return Buffer.concat(chunks, totalBytes).toString('utf8');
    } finally {
      await file.close();
    }
  }

  private isTemplateReferenceTree(value: unknown): value is TemplateReferenceTree {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const tree = value as Partial<TemplateReferenceTree>;
    if (
      typeof tree.root !== 'string' ||
      !this.isTemplateNode(tree.tree) ||
      !Array.isArray(tree.references) ||
      tree.references.length > 100_000 ||
      !tree.references.every((reference) => this.isTemplateReference(reference)) ||
      !Array.isArray(tree.errors) ||
      tree.errors.length > 100_000 ||
      !tree.errors.every((error) => this.isTemplateScanError(error))
    ) {
      return false;
    }
    return true;
  }

  private isTemplateNode(value: unknown): value is TemplateNode {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const pending: unknown[] = [value];
    const visited = new Set<object>();
    let count = 0;
    while (pending.length > 0) {
      const item = pending.pop();
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return false;
      }
      if (visited.has(item)) {
        continue;
      }
      visited.add(item);
      count++;
      if (count > 100_000) {
        return false;
      }

      const node = item as Partial<TemplateNode>;
      if (
        typeof node.path !== 'string' ||
        !this.isFiniteNumber(node.depth) ||
        node.depth < 0 ||
        !Array.isArray(node.children) ||
        !this.isRecordOrNull(node.parameters) ||
        !this.isFiniteNumber(node.referencedLine) ||
        node.referencedLine < 0 ||
        typeof node.isRoot !== 'boolean' ||
        (node.relationship !== undefined &&
          node.relationship !== 'references' &&
          node.relationship !== 'referenced-by')
      ) {
        return false;
      }
      pending.push(...node.children);
    }
    return true;
  }

  private isTemplateReference(value: unknown): value is TemplateReference {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const reference = value as Partial<TemplateReference>;
    return (
      typeof reference.sourceFile === 'string' &&
      this.isPositiveInteger(reference.line) &&
      this.isPositiveInteger(reference.column) &&
      typeof reference.path === 'string' &&
      this.isRecordOrNull(reference.parameters) &&
      this.isFiniteNumber(reference.depth) &&
      reference.depth >= 0 &&
      typeof reference.id === 'string'
    );
  }

  private isTemplateScanError(value: unknown): value is TemplateScanError {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const error = value as Partial<TemplateScanError>;
    return (
      typeof error.file === 'string' &&
      this.isPositiveInteger(error.line) &&
      this.isPositiveInteger(error.column) &&
      typeof error.message === 'string' &&
      (error.type === 'error' || error.type === 'warning' || error.type === 'info')
    );
  }

  private isRecordOrNull(value: unknown): value is Record<string, unknown> | null {
    return value === null ||
      (typeof value === 'object' && !Array.isArray(value));
  }

  private isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
  }

  private isPositiveInteger(value: unknown): value is number {
    return typeof value === 'number' &&
      Number.isInteger(value) &&
      Number.isFinite(value) &&
      value > 0;
  }

  private isSignatureMap(value: unknown): value is Record<string, number> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    if (Object.keys(value).length > 100_000) {
      return false;
    }
    return Object.values(value as Record<string, unknown>).every(
      (signature) => this.isFiniteNumber(signature)
    );
  }

  /**
   * Clear the entire cache.
   */
  clear(): void {
    this.cache.clear();
    this.metrics = {
      hits: 0,
      misses: 0,
      evictions: 0,
      totalRequests: 0,
      maxSize: this.maxSize,
      currentSize: 0,
    };
  }

  /**
   * Get cache metrics.
   */
  getMetrics(): CacheMetrics {
    return { ...this.metrics };
  }

  /**
   * Check if a file is in the cache.
   */
  has(fileUri: string): boolean {
    return this.cache.has(fileUri);
  }

  delete(fileUri: string): boolean {
    const deleted = this.cache.delete(fileUri);
    this.metrics.currentSize = this.cache.size;
    return deleted;
  }

  get(fileUri: string): TemplateReferenceTree | undefined {
    return this.getCached(fileUri)?.data;
  }

  getEntry(fileUri: string): CacheEntry | undefined {
    return this.getCached(fileUri);
  }

  set(
    fileUri: string,
    data: TemplateReferenceTree,
    fileSignatures: Record<string, number> = {},
    configurationSignature?: string
  ): void {
    if (!this.enabled) {
      return;
    }

    this.cache.set(fileUri, {
      fileUri,
      data,
      fileSignatures,
      configurationSignature,
      timestamp: Date.now(),
      accessedAt: Date.now(),
      hitCount: 0,
    });
    this.metrics.currentSize = this.cache.size;
    if (this.cache.size > this.maxSize) {
      this.evictOldest();
    }
  }

  /**
   * Get the number of entries in the cache.
   */
  size(): number {
    return this.cache.size;
  }

  /**
   * Get all cached file URIs.
   */
  getAllKeys(): string[] {
    return Array.from(this.cache.keys());
  }

  /**
   * Get all cached entries.
   */
  getAllEntries(): Map<string, CacheEntry> {
    return new Map(this.cache);
  }
}
