import * as fs from 'fs/promises';
import type { Dirent } from 'fs';
import * as path from 'path';
import * as yaml from 'yaml';
import { CachingRegistry } from '../caching/CachingRegistry';
import {
  assertWorkspacePathAsync,
  matchesGlob,
  resolveTemplatePathAsync,
} from '../utils/templateSecurity';
import { readYamlFile } from '../utils/readYamlFile';
import {
  TemplateReferenceTree,
  TemplateNode,
  TemplateReference,
  TemplateScanError,
} from '../types/templateReference';

const MAX_DIRECTORY_ENTRIES = 20_000;
const MAX_DIRECTORY_DEPTH = 50;
const MAX_TEMPLATE_FILES_PER_SCAN = 5_000;
const MAX_TEMPLATE_REFERENCES_PER_SCAN = 50_000;
const MAX_YAML_NODES_PER_FILE = 100_000;
const DIRECTORY_SCAN_CONCURRENCY = 8;

interface ScanContext {
  parsedFileCache: Map<
    string,
    Promise<{ content: string; documents: unknown[]; errors: TemplateScanError[] }>
  >;
  scanResultCache: Map<string, TemplateReferenceTree>;
}

interface ScanBudget {
  filesScanned: number;
  referencesScanned: number;
}

export interface ScanConfig {
  maxDepth: number;
  minDepth: number;
  includePatterns: string[];
  excludePatterns: string[];
}

export interface ScanResult {
  tree: TemplateReferenceTree;
  errors: TemplateScanError[];
}

/**
 * Scans a YAML file for template references and builds a reference tree.
 * Traverses template chains up to a configurable depth.
 */
export class TemplateScanner {
  private readonly cache: CachingRegistry;
  private readonly workspaceRoot: string;

  constructor(cache: CachingRegistry, workspaceRoot: string) {
    this.cache = cache;
    this.workspaceRoot = workspaceRoot;
  }

  /**
   * Scan a file for template references and build a reference tree.
   * @param filePath - Path to the YAML file (relative to workspace root)
   * @param config - Scan configuration
   * @returns The template reference tree and any errors
   */
  async scan(
    filePath: string,
    config: ScanConfig
  ): Promise<ScanResult> {
    const fullPath = path.resolve(this.workspaceRoot, filePath);
    const configurationSignature = this.getConfigurationSignature(config);
    const context: ScanContext = {
      parsedFileCache: new Map(),
      scanResultCache: new Map(),
    };
    const budget: ScanBudget = { filesScanned: 0, referencesScanned: 0 };

    // Check cache first
    const cachedEntry = this.cache.getEntry(fullPath);
    if (
      cachedEntry &&
      cachedEntry.configurationSignature === configurationSignature &&
      await this.isCacheEntryFresh(cachedEntry.fileSignatures)
    ) {
      console.log(
        `[ADO Inspector] Cache hit for: ${filePath} (depth: ${config.maxDepth})`
      );
      return {
        tree: cachedEntry.data,
        errors: cachedEntry.data.errors,
      };
    }
    if (cachedEntry) {
      this.cache.delete(fullPath);
    }

    // Not in cache, need to build
    try {
      const result = await this.scanFile(
        fullPath,
        config,
        0,
        new Set(),
        context,
        budget
      );
      if (result.errors.length > 0) {
        // Don't cache if there were errors
        return { tree: result, errors: result.errors };
      }
      // Store in cache
      this.cache.set(
        fullPath,
        result,
        await this.getFileSignatures(result),
        configurationSignature
      );
      return { tree: result, errors: result.errors };
    } catch (error) {
      const scanErrors: TemplateScanError[] = [
        {
          file: filePath,
          line: 1,
          column: 1,
          message: `Failed to scan file: ${error instanceof Error ? error.message : String(error)}`,
          type: 'error' as const,
        },
      ];
      return {
        tree: {
          root: filePath,
          tree: {
            path: filePath,
            depth: 0,
            isRoot: true,
            children: [],
            parameters: null,
            referencedLine: 0,
          },
          references: [],
          errors: scanErrors,
        },
        errors: scanErrors,
      };
    }
  }

  private getConfigurationSignature(config: ScanConfig): string {
    return JSON.stringify({
      maxDepth: config.maxDepth,
      minDepth: config.minDepth,
      includePatterns: [...config.includePatterns].sort(),
      excludePatterns: [...config.excludePatterns].sort(),
    });
  }

  private async isCacheEntryFresh(
    fileSignatures: Record<string, number> | undefined
  ): Promise<boolean> {
    if (!fileSignatures) {
      return false;
    }
    const entries = Object.entries(fileSignatures);
    if (entries.length === 0) {
      return false;
    }

    for (const [filePath, cachedMtime] of entries) {
      try {
        const stat = await fs.stat(filePath);
        if (stat.mtimeMs !== cachedMtime) {
          return false;
        }
      } catch {
        return false;
      }
    }
    return true;
  }

  private async getFileSignatures(
    tree: TemplateReferenceTree
  ): Promise<Record<string, number>> {
    const filePaths = new Set([
      tree.root,
      ...tree.references.map((reference) => reference.path),
    ]);
    const signatures: Record<string, number> = {};
    for (const filePath of filePaths) {
      try {
        const stat = await fs.stat(filePath);
        signatures[filePath] = stat.mtimeMs;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }
    }
    return signatures;
  }

  private getParsedFile(
    fullPath: string,
    context: ScanContext
  ): Promise<{ content: string; documents: unknown[]; errors: TemplateScanError[] }> {
    const canonicalPath = path.resolve(fullPath);
    const cached = context.parsedFileCache.get(canonicalPath);
    if (cached) {
      return cached;
    }

    const parsed = (async () => {
      await assertWorkspacePathAsync(fullPath, this.workspaceRoot);
      const content = await readYamlFile(fullPath);
      const documents: unknown[] = [];
      const errors: TemplateScanError[] = [];
      const parsedDocuments = yaml.parseAllDocuments(content, {
        prettyErrors: true,
      });
      for (const document of parsedDocuments) {
        for (const parseError of document.errors) {
          const position = parseError.linePos?.[0];
          errors.push({
            file: fullPath,
            line: position?.line ?? 1,
            column: position?.col ?? 1,
            message: parseError.message,
            type: 'error',
          });
        }
        documents.push(document.toJS());
      }
      return { content, documents, errors };
    })();
    context.parsedFileCache.set(canonicalPath, parsed);
    return parsed;
  }

  /**
   * Recursively scan a file and its referenced templates.
   */
  private async scanFile(
    filePath: string,
    config: ScanConfig,
    currentDepth: number,
    ancestors: Set<string>,
    context: ScanContext,
    budget: ScanBudget
  ): Promise<TemplateReferenceTree> {
    const fullPath = path.resolve(this.workspaceRoot, filePath);
    budget.filesScanned++;
    if (budget.filesScanned > MAX_TEMPLATE_FILES_PER_SCAN) {
      return this.createErrorResult(
        fullPath,
        `Template scan exceeded the ${MAX_TEMPLATE_FILES_PER_SCAN}-file limit.`
      ).tree;
    }
    const cacheKey = JSON.stringify([
      fullPath,
      currentDepth,
      this.getConfigurationSignature(config),
    ]);
    const cachedResult = context.scanResultCache.get(cacheKey);
    if (cachedResult) {
      return structuredClone(cachedResult);
    }

    const result = await this.scanFileUncached(
      fullPath,
      config,
      currentDepth,
      ancestors,
      context,
      budget
    );
    if (result.errors.length === 0) {
      context.scanResultCache.set(cacheKey, result);
      return structuredClone(result);
    }
    return result;
  }

  private async scanFileUncached(
    filePath: string,
    config: ScanConfig,
    currentDepth: number,
    ancestors: Set<string>,
    context: ScanContext,
    budget: ScanBudget
  ): Promise<TemplateReferenceTree> {
    const fullPath = path.resolve(this.workspaceRoot, filePath);
    let content: string;
    let documents: unknown[];
    const errors: TemplateScanError[] = [];
    try {
      const parsed = await this.getParsedFile(fullPath, context);
      content = parsed.content;
      documents = parsed.documents;
      errors.push(...parsed.errors);
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      const escapedWorkspace =
        error instanceof Error && error.message.includes('escapes the workspace');
      return {
        root: filePath,
        tree: {
          path: filePath,
          depth: 0,
          isRoot: true,
          children: [],
          parameters: null,
          referencedLine: 0,
        },
        references: [],
        errors: [
          {
            file: filePath,
            line: 1,
            column: 1,
            message: escapedWorkspace
              ? error instanceof Error
                ? error.message
                : `Template path escapes the workspace: ${fullPath}`
              : errno.code === 'ENOENT'
                ? `File not found: ${fullPath}`
                : `Failed to read or parse file: ${error instanceof Error ? error.message : String(error)}`,
            type: 'error' as const,
          },
        ],
      };
    }

    const tree: TemplateNode = {
      path: fullPath,
      depth: currentDepth,
      isRoot: currentDepth === 0,
      children: [],
      parameters: this.extractParameters(documents[0]),
      referencedLine: 0,
    };
    const templateReferences: TemplateReference[] = [];
    for (const document of documents) {
      templateReferences.push(...await this.findTemplateReferences(
        document,
        fullPath,
        currentDepth,
        content
      ));
    }
    const currentAncestors = new Set(ancestors).add(fullPath);

    for (const reference of [...templateReferences]) {
      if (budget.referencesScanned >= MAX_TEMPLATE_REFERENCES_PER_SCAN) {
        errors.push({
          file: fullPath,
          line: reference.line,
          column: reference.column,
          message:
            `Template scan exceeded the ${MAX_TEMPLATE_REFERENCES_PER_SCAN}-reference limit.`,
          type: 'error',
        });
        break;
      }
      budget.referencesScanned++;
      if (currentDepth >= config.maxDepth) {
        continue;
      }
      if (currentAncestors.has(reference.path)) {
        errors.push({
          file: fullPath,
          line: reference.line,
          column: reference.column,
          message: `Circular template reference: ${reference.path}`,
          type: 'error',
        });
        continue;
      }

      const childResult = await this.scanFile(
        reference.path,
        config,
        currentDepth + 1,
        currentAncestors,
        context,
        budget
      );
      childResult.tree.depth = currentDepth + 1;
      childResult.tree.isRoot = false;
      childResult.tree.parameters = reference.parameters;
      childResult.tree.referencedLine = reference.line;
      if (childResult.tree.depth < config.minDepth) {
        tree.children.push(...childResult.tree.children);
      } else {
        tree.children.push(childResult.tree);
      }
      templateReferences.push(...childResult.references);
      errors.push(...childResult.errors);
    }

    const uniqueErrors = new Map<string, TemplateScanError>();
    for (const error of errors) {
      uniqueErrors.set(
        `${error.file}|${error.line}|${error.column}|${error.message}`,
        error
      );
    }

    return {
      root: fullPath,
      tree,
      references: templateReferences,
      errors: [...uniqueErrors.values()],
    };
  }

  /**
   * Find all template references in a YAML document.
   */
  private async findTemplateReferences(
    doc: unknown,
    filePath: string,
    currentDepth: number,
    sourceContent: string
  ): Promise<TemplateReference[]> {
    const references: TemplateReference[] = [];
    const lines = sourceContent.split(/\r?\n/);
    let searchFromLine = 0;
    const activeObjects = new WeakSet<object>();
    const pending: Array<{ value: unknown; exiting: boolean }> = [
      { value: doc, exiting: false },
    ];
    let visitedNodes = 0;

    while (pending.length > 0) {
      const current = pending.pop()!;
      const value = current.value;
      if (!value || typeof value !== 'object') {
        continue;
      }
      if (current.exiting) {
        activeObjects.delete(value);
        continue;
      }
      if (activeObjects.has(value)) {
        continue;
      }
      activeObjects.add(value);
      visitedNodes++;
      if (visitedNodes > MAX_YAML_NODES_PER_FILE) {
        throw new Error(
          `YAML file exceeds the ${MAX_YAML_NODES_PER_FILE}-node scan limit.`
        );
      }
      pending.push({ value, exiting: true });

      if (Array.isArray(value)) {
        for (let index = value.length - 1; index >= 0; index--) {
          pending.push({ value: value[index], exiting: false });
        }
      } else {
        const objectValue = value as Record<string, unknown>;
        const templatePath = objectValue.template;
        if (
          typeof templatePath === 'string' &&
          !templatePath.includes('@') &&
          !templatePath.includes('${{') &&
          !templatePath.includes('$(')
        ) {
          const resolvedPath = await resolveTemplatePathAsync(
            templatePath,
            filePath,
            this.workspaceRoot
          );
          const location = this.findTemplateLocation(lines, templatePath, searchFromLine);
          if (location) {
            searchFromLine = location.line;
          }
          references.push({
            sourceFile: filePath,
            line: location?.line ?? 1,
            column: location?.column ?? 1,
            path: resolvedPath,
            parameters: this.extractParametersFromContext(objectValue),
            depth: currentDepth + 1,
            id: `${filePath}|${currentDepth + 1}|${resolvedPath}`,
          });
        }

        const children = Object.entries(objectValue)
          .filter(([key]) => key !== 'template');
        for (let index = children.length - 1; index >= 0; index--) {
          pending.push({ value: children[index][1], exiting: false });
        }
      }
    }

    return references;
  }

  private findTemplateLocation(
    lines: string[],
    templatePath: string,
    startLine: number
  ): { line: number; column: number } | undefined {
    const templateLine = /^\s*(?:-\s*)?template:\s*(?:(['"])(.*?)\1|([^\s#]+))/;
    for (let index = startLine; index < lines.length; index++) {
      const match = templateLine.exec(lines[index]);
      const value = match?.[2] ?? match?.[3];
      if (value === templatePath && match) {
        return {
          line: index + 1,
          column: lines[index].indexOf(value) + 1,
        };
      }
    }
    for (let index = startLine; index < lines.length; index++) {
      const column = lines[index].indexOf(templatePath);
      if (column >= 0) {
        return { line: index + 1, column: column + 1 };
      }
    }
    return undefined;
  }

  /**
   * Extract parameters from a YAML document.
   */
  private extractParameters(doc: unknown): Record<string, unknown> | null {
    if (!doc || typeof doc !== 'object') {
      return null;
    }

    const docObj = doc as Record<string, unknown>;
    const params: Record<string, unknown> = {};
    if (Array.isArray(docObj.parameters)) {
      for (const param of docObj.parameters) {
        if (param && typeof param === 'object') {
          const paramName = (param as Record<string, unknown>).name;
          if (typeof paramName === 'string') {
            params[paramName] = param;
          }
        }
      }
    } else if (docObj.parameters && typeof docObj.parameters === 'object') {
      Object.assign(params, docObj.parameters);
    }

    if (Object.keys(params).length === 0) {
      return null;
    }
    this.assertAcyclic(params);
    return params;
  }

  /**
   * Extract parameters from the template invocation context.
   */
  private extractParametersFromContext(context: unknown): Record<string, unknown> | null {
    if (!context || typeof context !== 'object') {
      return null;
    }

    const contextObj = context as Record<string, unknown>;
    const rawParameters = contextObj.parameters ?? contextObj.parameter;
    if (!rawParameters || typeof rawParameters !== 'object') {
      return null;
    }

    if (!Array.isArray(rawParameters)) {
      this.assertAcyclic(rawParameters);
      return rawParameters as Record<string, unknown>;
    }

    const params: Record<string, unknown> = {};
    for (const parameter of rawParameters) {
      if (parameter && typeof parameter === 'object') {
        const name = (parameter as Record<string, unknown>).name;
        if (typeof name === 'string') {
          params[name] = parameter;
        }
      }
    }
    this.assertAcyclic(params);
    return params;
  }

  private assertAcyclic(value: unknown): void {
    const active = new WeakSet<object>();
    const visited = new WeakSet<object>();
    const pending: Array<{ value: unknown; exiting: boolean }> = [
      { value, exiting: false },
    ];

    while (pending.length > 0) {
      const current = pending.pop()!;
      if (!current.value || typeof current.value !== 'object') {
        continue;
      }
      if (current.exiting) {
        active.delete(current.value);
        visited.add(current.value);
        continue;
      }
      if (active.has(current.value)) {
        throw new Error('Cyclic YAML aliases cannot be cached as template parameters.');
      }
      if (visited.has(current.value)) {
        continue;
      }

      active.add(current.value);
      pending.push({ value: current.value, exiting: true });
      const children = Array.isArray(current.value)
        ? current.value
        : Object.values(current.value);
      for (const child of children) {
        pending.push({ value: child, exiting: false });
      }
    }
  }

  /**
   * Scan all YAML files in a directory.
   */
  async scanDirectory(
    rootPath: string,
    config: ScanConfig
  ): Promise<ScanResult[]> {
    const scanFiles: string[] = [];
    const scanErrors: ScanResult[] = [];
    const scanRoot = path.resolve(rootPath);
    const directories = [{ directory: scanRoot, depth: 0 }];
    let visitedEntries = 0;

    while (directories.length > 0) {
      const current = directories.pop()!;
      let entries: Dirent[];
      try {
        entries = await fs.readdir(current.directory, { withFileTypes: true });
      } catch (error) {
        scanErrors.push(this.createErrorResult(
          current.directory,
          `Failed to scan directory: ${error instanceof Error ? error.message : String(error)}`
        ));
        continue;
      }

      for (const entry of entries) {
        visitedEntries++;
        if (visitedEntries > MAX_DIRECTORY_ENTRIES) {
          scanErrors.push(this.createErrorResult(
            scanRoot,
            `Directory scan exceeded the ${MAX_DIRECTORY_ENTRIES}-entry limit.`
          ));
          return [
            ...(await this.scanFiles(scanFiles, config)),
            ...scanErrors,
          ];
        }

        const fullPath = path.join(current.directory, entry.name);
        const relativePath = path.relative(scanRoot, fullPath).replace(/\\/g, '/');
        if (entry.isDirectory()) {
          if (this.matchesAnyPattern(relativePath, config.excludePatterns)) {
            continue;
          }
          if (current.depth >= MAX_DIRECTORY_DEPTH) {
            scanErrors.push(this.createErrorResult(
              fullPath,
              `Directory scan exceeded the maximum depth of ${MAX_DIRECTORY_DEPTH}.`
            ));
            continue;
          }
          directories.push({ directory: fullPath, depth: current.depth + 1 });
        } else if (
          entry.isFile() &&
          this.matchesIncludePattern(relativePath, entry.name, config.includePatterns) &&
          !this.matchesAnyPattern(relativePath, config.excludePatterns)
        ) {
          scanFiles.push(fullPath);
        }
      }
    }

    return [
      ...(await this.scanFiles(scanFiles, config)),
      ...scanErrors,
    ];
  }

  private async scanFiles(
    filePaths: string[],
    config: ScanConfig
  ): Promise<ScanResult[]> {
    const results = new Array<ScanResult>(filePaths.length);
    let nextIndex = 0;
    const workerCount = Math.min(DIRECTORY_SCAN_CONCURRENCY, filePaths.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (nextIndex < filePaths.length) {
        const index = nextIndex++;
        results[index] = await this.scan(filePaths[index], config);
      }
    }));
    return results;
  }

  private matchesIncludePattern(
    relativePath: string,
    fileName: string,
    patterns: string[]
  ): boolean {
    return patterns.some((pattern) =>
      matchesGlob(relativePath, pattern) ||
      (!pattern.replace(/\\/g, '/').includes('/') && matchesGlob(fileName, pattern))
    );
  }

  private matchesAnyPattern(value: string, patterns: string[]): boolean {
    return patterns.some((pattern) => matchesGlob(value, pattern));
  }

  private createErrorResult(filePath: string, message: string): ScanResult {
    const error: TemplateScanError = {
      file: filePath,
      line: 1,
      column: 1,
      message,
      type: 'error',
    };
    const tree = {
      root: filePath,
      tree: {
        path: filePath,
        depth: 0,
        isRoot: true,
        children: [],
        parameters: null,
        referencedLine: 0,
      },
      references: [],
      errors: [error],
    };
    return { tree, errors: tree.errors };
  }
}
