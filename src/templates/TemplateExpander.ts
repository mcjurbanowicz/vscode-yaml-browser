import * as path from 'path';
import * as yaml from 'yaml';
import { resolveTemplatePathAsync } from '../utils/templateSecurity';
import {
  MAX_YAML_FILE_SIZE_BYTES,
  readYamlFile,
} from '../utils/readYamlFile';

type ParameterValues = Record<string, unknown>;

interface ExpansionBudget {
  estimatedCharacters: number;
  parameterCharacters: number;
}

export interface ExpandedSourceRange {
  expandedRange: { start: number; end: number };
  sourcePath: string;
  sourceRange: { start: number; end: number };
}

export interface TemplateExpansionResult {
  content: string;
  sourceMap: ExpandedSourceRange[];
}

interface YamlSyntaxNode {
  range?: number[] | null;
  items?: unknown[];
}

interface SourceLocation {
  sourcePath: string;
  start: number;
  end: number;
}

interface SourceEntryLocations {
  key?: SourceLocation;
  value?: SourceLocation;
}

function mapYamlSourceRanges(
  syntaxRoot: unknown,
  root: unknown,
  filePath: string,
  sourceLocations: WeakMap<object, SourceLocation>,
  sourceEntryLocations: WeakMap<object, Map<string, SourceEntryLocations>>
): void {
  const pending: Array<{ syntax: unknown; value: unknown }> = [
    { syntax: syntaxRoot, value: root },
  ];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (!current.value || typeof current.value !== 'object' ||
      !current.syntax || typeof current.syntax !== 'object') {
      continue;
    }

    const syntax = current.syntax as YamlSyntaxNode;
    const range = syntax.range;
    if (!sourceLocations.has(current.value) && Array.isArray(range) &&
      typeof range[0] === 'number' && typeof range[1] === 'number') {
      sourceLocations.set(current.value, {
        sourcePath: filePath,
        start: range[0],
        end: range[1],
      });
    }
    if (visited.has(current.value)) {
      continue;
    }
    visited.add(current.value);
    if (!Array.isArray(syntax.items)) {
      continue;
    }

    if (Array.isArray(current.value)) {
      for (let index = 0; index < Math.min(syntax.items.length, current.value.length); index++) {
        pending.push({ syntax: syntax.items[index], value: current.value[index] });
      }
      continue;
    }

    for (const item of syntax.items) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const pair = item as { key?: { value?: unknown }; value?: unknown };
      const key = pair.key?.value;
      if ((typeof key !== 'string' && typeof key !== 'number' && typeof key !== 'boolean') ||
        !Object.hasOwn(current.value, String(key))) {
        continue;
      }
      const propertyName = String(key);
      const properties = sourceEntryLocations.get(current.value) ?? new Map();
      const propertyLocations = properties.get(propertyName) ?? {};
      const keyLocation = sourceLocationForSyntax(filePath, pair.key);
      const valueLocation = sourceLocationForSyntax(filePath, pair.value);
      if (keyLocation) {
        propertyLocations.key = keyLocation;
      }
      if (valueLocation) {
        propertyLocations.value = valueLocation;
      }
      properties.set(propertyName, propertyLocations);
      sourceEntryLocations.set(current.value, properties);
      pending.push({
        syntax: pair.value,
        value: (current.value as Record<string, unknown>)[propertyName],
      });
    }
  }
}

function sourceLocationForSyntax(
  filePath: string,
  syntax: unknown
): SourceLocation | undefined {
  if (!syntax || typeof syntax !== 'object') {
    return undefined;
  }
  const range = (syntax as YamlSyntaxNode).range;
  if (!Array.isArray(range) || typeof range[0] !== 'number' ||
    typeof range[1] !== 'number') {
    return undefined;
  }
  return { sourcePath: filePath, start: range[0], end: range[1] };
}

const parameterExpression = /^\$\{\{\s*parameters\.([A-Za-z_][\w]*)\s*\}\}$/;
const embeddedParameterExpression = /\$\{\{\s*parameters\.([A-Za-z_][\w]*)\s*\}\}/g;

export class TemplateExpander {
  private workspaceRoot: string;
  private readonly workspaceRootExplicit: boolean;
  private readonly maxExpansionDepth = 20;
  private readonly maxValueDepth = 100;
  private readonly maxExpandedCharacters = 5 * 1024 * 1024;
  private sourceLocations = new WeakMap<
    object,
    SourceLocation
  >();
  private sourceEntryLocations = new WeakMap<object, Map<string, SourceEntryLocations>>();

  constructor(workspaceRoot?: string) {
    this.workspaceRoot = workspaceRoot ? path.resolve(workspaceRoot) : process.cwd();
    this.workspaceRootExplicit = workspaceRoot !== undefined;
  }

  private consumeParameterBudget(budget: ExpansionBudget, characters: number): void {
    budget.parameterCharacters += characters;
    if (budget.parameterCharacters > this.maxExpandedCharacters) {
      throw new Error(
        `Template parameter resolution exceeds the ${this.maxExpandedCharacters}-character budget.`
      );
    }
  }

  private copySourceLocation(source: object, target: object): void {
    const location = this.sourceLocations.get(source);
    if (location) {
      this.sourceLocations.set(target, location);
    }
    const entryLocations = this.sourceEntryLocations.get(source);
    if (entryLocations) {
      this.sourceEntryLocations.set(target, entryLocations);
    }
  }

  private consumeTemplateReferenceBudget(
    reference: Record<string, unknown>,
    parameters: ParameterValues,
    budget: ExpansionBudget
  ): void {
    this.consumeBudget(
      budget,
      this.estimateResolvedValueSize(reference.template, parameters)
    );
    this.consumeBudget(
      budget,
      this.estimateResolvedValueSize(reference.parameters, parameters)
    );
  }

  async expand(filePath: string, content: string): Promise<string> {
    return (await this.expandWithSourceMap(filePath, content)).content;
  }

  async expandWithSourceMap(
    filePath: string,
    content: string
  ): Promise<TemplateExpansionResult> {
    this.sourceLocations = new WeakMap();
    this.sourceEntryLocations = new WeakMap();
    if (!this.workspaceRootExplicit) {
      this.workspaceRoot = path.dirname(path.resolve(filePath));
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_YAML_FILE_SIZE_BYTES) {
      throw new Error('YAML file exceeds the 5 MiB scan limit.');
    }
    const budget: ExpansionBudget = {
      estimatedCharacters: 0,
      parameterCharacters: 0,
    };
    const expanded = await this.expandFile(
      path.resolve(filePath),
      content,
      {},
      new Set(),
      budget
    );
    let output = yaml.stringify(expanded);
    if (/extends\s*:/.test(content) || /\$\{\{\s*(?:if|each)\b/.test(content)) {
      output =
        '# NOTE: This is a syntax-expanded preview. Azure DevOps compile-time if/each branches and extends merging may differ.\n' +
        output;
    }
    if (Buffer.byteLength(output, 'utf8') > this.maxExpandedCharacters) {
      throw new Error(`Expanded template output exceeds ${this.maxExpandedCharacters} characters.`);
    }
    const outputDocument = yaml.parseDocument(output, { prettyErrors: true });
    const outputErrors = outputDocument.errors;
    if (outputErrors.length > 0) {
      throw new Error(
        `Could not parse expanded YAML: ${outputErrors.map((error) => error.message).join('; ')}`
      );
    }
    const sourceMap: ExpandedSourceRange[] = [];
    this.mapExpandedSourceRanges(outputDocument.contents, expanded, sourceMap);
    return { content: output, sourceMap };
  }

  private mapExpandedSourceRanges(
    syntaxRoot: unknown,
    root: unknown,
    sourceMap: ExpandedSourceRange[]
  ): void {
    const pending: Array<{ syntax: unknown; value: unknown }> = [
      { syntax: syntaxRoot, value: root },
    ];
    const visited = new WeakSet<object>();
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (!current.value || typeof current.value !== 'object' ||
        !current.syntax || typeof current.syntax !== 'object') {
        continue;
      }

      const syntax = current.syntax as YamlSyntaxNode;
      const range = syntax.range;
      const source = this.sourceLocations.get(current.value);
      if (source && Array.isArray(range) &&
        typeof range[0] === 'number' && typeof range[1] === 'number') {
        sourceMap.push({
          expandedRange: { start: range[0], end: range[1] },
          sourcePath: source.sourcePath,
          sourceRange: { start: source.start, end: source.end },
        });
      }
      if (visited.has(current.value)) {
        continue;
      }
      visited.add(current.value);
      if (!Array.isArray(syntax.items)) {
        continue;
      }

      if (Array.isArray(current.value)) {
        for (let index = 0; index < Math.min(syntax.items.length, current.value.length); index++) {
          pending.push({ syntax: syntax.items[index], value: current.value[index] });
        }
        continue;
      }
      for (const item of syntax.items) {
        if (!item || typeof item !== 'object') {
          continue;
        }
        const pair = item as { key?: { value?: unknown }; value?: unknown };
        const key = pair.key?.value;
        if ((typeof key !== 'string' && typeof key !== 'number' && typeof key !== 'boolean') ||
          !Object.hasOwn(current.value, String(key))) {
          continue;
        }
        const propertyLocations = this.sourceEntryLocations.get(current.value)?.get(String(key));
        const keyRange = (pair.key as YamlSyntaxNode | undefined)?.range;
        const valueRange = (pair.value as YamlSyntaxNode | undefined)?.range;
        if (propertyLocations?.key && Array.isArray(keyRange) &&
          typeof keyRange[0] === 'number' && typeof keyRange[1] === 'number') {
          sourceMap.push({
            expandedRange: { start: keyRange[0], end: keyRange[1] },
            sourcePath: propertyLocations.key.sourcePath,
            sourceRange: {
              start: propertyLocations.key.start,
              end: propertyLocations.key.end,
            },
          });
        }
        if (propertyLocations?.value && Array.isArray(valueRange) &&
          typeof valueRange[0] === 'number' && typeof valueRange[1] === 'number') {
          sourceMap.push({
            expandedRange: { start: valueRange[0], end: valueRange[1] },
            sourcePath: propertyLocations.value.sourcePath,
            sourceRange: {
              start: propertyLocations.value.start,
              end: propertyLocations.value.end,
            },
          });
        }
        pending.push({
          syntax: pair.value,
          value: (current.value as Record<string, unknown>)[String(key)],
        });
      }
    }
  }

  private async expandFile(
    filePath: string,
    content: string,
    suppliedParameters: ParameterValues,
    ancestors: Set<string>,
    budget: ExpansionBudget
  ): Promise<unknown> {
    if (ancestors.size > this.maxExpansionDepth) {
      throw new Error(`Template expansion exceeded maximum depth of ${this.maxExpansionDepth}.`);
    }
    const normalizedPath = process.platform === 'win32' ? filePath.toLowerCase() : filePath;
    if (ancestors.has(normalizedPath)) {
      throw new Error(`Circular template reference: ${filePath}`);
    }

    const documents = yaml.parseAllDocuments(content, { prettyErrors: true });
    const errors = documents.flatMap((document) => document.errors);
    if (errors.length > 0) {
      throw new Error(
        `Could not parse ${filePath}: ${errors.map((error) => error.message).join('; ')}`
      );
    }
    if (documents.every((document) => document.contents === null)) {
      throw new Error(`No YAML content found in ${filePath}.`);
    }

    const roots = documents
      .filter((document) => document.contents !== null)
      .map((document) => {
        const value = document.toJS();
        mapYamlSourceRanges(
          document.contents,
          value,
          filePath,
          this.sourceLocations,
          this.sourceEntryLocations
        );
        return value;
      });
    const root = this.combineDocuments(roots);
    const parameterValues = this.resolveParameters(root, suppliedParameters, budget);
    const nextAncestors = new Set(ancestors).add(normalizedPath);

    if (this.isMapping(root) && this.isMapping(root.extends)) {
      this.consumeTemplateReferenceBudget(root.extends, parameterValues, budget);
      const extendedTemplate = await this.expandTemplateReference(
        root.extends,
        filePath,
        parameterValues,
        nextAncestors,
        budget
      );
      if (!this.isMapping(extendedTemplate)) {
        throw new Error(`The extends template in ${filePath} must contain a YAML mapping.`);
      }

      const pipeline = { ...root };
      delete pipeline.extends;
      const expandedPipeline = await this.expandValue(
        pipeline,
        filePath,
        parameterValues,
        nextAncestors,
        budget,
        new WeakSet<object>(),
        0
      );
      if (!this.isMapping(expandedPipeline)) {
        throw new Error(`The pipeline in ${filePath} must contain a YAML mapping.`);
      }
      return this.mergeExtendedPipeline(extendedTemplate, expandedPipeline);
    }

    return this.expandValue(
      root,
      filePath,
      parameterValues,
      nextAncestors,
      budget,
      new WeakSet<object>(),
      0
    );
  }

  private isMapping(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  private mergeExtendedPipeline(
    template: Record<string, unknown>,
    pipeline: Record<string, unknown>
  ): Record<string, unknown> {
    const merged = { ...template };
    delete merged.parameters;

    for (const [key, value] of Object.entries(pipeline)) {
      const existing = merged[key];
      if (
        ['stages', 'jobs', 'steps'].includes(key) &&
        Array.isArray(existing) &&
        Array.isArray(value)
      ) {
        merged[key] = [...existing, ...value];
      } else if (key === 'variables' && this.isMapping(existing) && this.isMapping(value)) {
        merged[key] = { ...existing, ...value };
      } else if (key === 'variables' && Array.isArray(existing) && Array.isArray(value)) {
        merged[key] = [...existing, ...value];
      } else {
        merged[key] = value;
      }
    }

    return merged;
  }

  private combineDocuments(documents: unknown[]): unknown {
    if (documents.length === 1) {
      return documents[0];
    }

    const combined: Record<string, unknown> = {};
    for (const document of documents) {
      if (!document || typeof document !== 'object' || Array.isArray(document)) {
        throw new Error('Multi-document templates must contain YAML mappings.');
      }
      for (const [key, value] of Object.entries(document)) {
        const existing = combined[key];
        combined[key] = Array.isArray(existing) && Array.isArray(value)
          ? [...existing, ...value]
          : value;
      }
    }
    return combined;
  }

  private resolveParameters(
    root: unknown,
    suppliedParameters: ParameterValues,
    budget: ExpansionBudget
  ): ParameterValues {
    const values: ParameterValues = {};
    const resolveParameterValue = (value: unknown): unknown => {
      this.consumeParameterBudget(
        budget,
        this.estimateResolvedValueSize(value, values)
      );
      return this.resolveValue(value, values);
    };
    if (root && typeof root === 'object' && !Array.isArray(root)) {
      const definitions = (root as Record<string, unknown>).parameters;
      if (Array.isArray(definitions)) {
        for (const definition of definitions) {
          if (!definition || typeof definition !== 'object') {
            continue;
          }
          const item = definition as Record<string, unknown>;
          if (typeof item.name === 'string' && 'default' in item) {
            values[item.name] = resolveParameterValue(item.default);
          }
        }
      } else if (this.isMapping(definitions)) {
        for (const [name, definition] of Object.entries(definitions)) {
          if (!this.isMapping(definition) || !('default' in definition)) {
            continue;
          }
          values[name] = resolveParameterValue(definition.default);
        }
      }
    }

    for (const [name, value] of Object.entries(suppliedParameters)) {
      values[name] = resolveParameterValue(value);
    }
    return values;
  }

  private async expandValue(
    value: unknown,
    filePath: string,
    parameters: ParameterValues,
    ancestors: Set<string>,
    budget: ExpansionBudget,
    activeValues: WeakSet<object>,
    valueDepth: number,
    sectionContext?: string
  ): Promise<unknown> {
    if (valueDepth > this.maxValueDepth) {
      throw new Error(
        `Template YAML exceeds the maximum nesting depth of ${this.maxValueDepth}.`
      );
    }
    if (typeof value === 'string') {
      this.consumeBudget(
        budget,
        this.estimateResolvedValueSize(value, parameters)
      );
      const resolved = this.resolveValue(value, parameters);
      return resolved;
    }
    if (Array.isArray(value)) {
      if (activeValues.has(value)) {
        throw new Error('Cyclic YAML aliases cannot be expanded.');
      }
      activeValues.add(value);
      this.consumeBudget(budget, 16);
      try {
        const expanded: unknown[] = [];
        for (const item of value) {
          const result = await this.expandValue(
            item,
            filePath,
            parameters,
            ancestors,
            budget,
            activeValues,
            valueDepth + 1,
            sectionContext
          );
          if (Array.isArray(result)) {
            expanded.push(...result);
          } else {
            expanded.push(result);
          }
        }
        this.copySourceLocation(value, expanded);
        return expanded;
      } finally {
        activeValues.delete(value);
      }
    }
    if (!value || typeof value !== 'object') {
      this.consumeBudget(budget, this.estimateValueSize(value));
      return value;
    }

    const objectValue = value as Record<string, unknown>;
    if (activeValues.has(objectValue)) {
      throw new Error('Cyclic YAML aliases cannot be expanded.');
    }
    activeValues.add(objectValue);
    this.consumeBudget(budget, 16);
    try {
      if (typeof objectValue.template === 'string') {
        this.consumeTemplateReferenceBudget(objectValue, parameters, budget);
        return await this.expandTemplateReference(
          objectValue,
          filePath,
          parameters,
          ancestors,
          budget,
          sectionContext
        );
      }

      const expanded: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(objectValue)) {
        this.consumeBudget(budget, key.length + 8);
        const childSectionContext = ['stages', 'jobs', 'steps', 'variables'].includes(key)
          ? key
          : sectionContext;
        expanded[key] = await this.expandValue(
          child,
          filePath,
          parameters,
          ancestors,
          budget,
          activeValues,
          valueDepth + 1,
          childSectionContext
        );
      }
      this.copySourceLocation(objectValue, expanded);
      return expanded;
    } finally {
      activeValues.delete(objectValue);
    }
  }

  private async expandTemplateReference(
    reference: Record<string, unknown>,
    sourcePath: string,
    parameters: ParameterValues,
    ancestors: Set<string>,
    budget: ExpansionBudget,
    sectionContext?: string
  ): Promise<unknown> {
    const templatePath = this.resolveValue(reference.template, parameters);
    if (typeof templatePath !== 'string' || templatePath.includes('${{')) {
      throw new Error(`Cannot resolve dynamic template path in ${sourcePath}.`);
    }
    if (templatePath.includes('@') || templatePath.startsWith('$(')) {
      throw new Error(`Only local template paths can be expanded: ${templatePath}`);
    }

    const resolvedPath = await resolveTemplatePathAsync(
      templatePath,
      sourcePath,
      this.workspaceRoot
    );
    let templateContent: string;
    try {
      templateContent = await readYamlFile(resolvedPath);
    } catch (error) {
      throw new Error(
        `Could not read template ${templatePath} referenced from ${sourcePath}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    const suppliedParameters = this.parameterObject(
      this.resolveValue(reference.parameters, parameters)
    );
    const expandedTemplate = await this.expandFile(
      resolvedPath,
      templateContent,
      suppliedParameters,
      ancestors,
      budget
    );
    if (
      sectionContext &&
      expandedTemplate &&
      typeof expandedTemplate === 'object' &&
      !Array.isArray(expandedTemplate)
    ) {
      const matchingSection = (expandedTemplate as Record<string, unknown>)[sectionContext];
      if (matchingSection !== undefined) {
        return matchingSection;
      }
    }
    return expandedTemplate;
  }

  private parameterObject(value: unknown): ParameterValues {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return {};
    }
    return value as ParameterValues;
  }

  private consumeBudget(budget: ExpansionBudget, characters: number): void {
    budget.estimatedCharacters += characters;
    if (budget.estimatedCharacters > this.maxExpandedCharacters) {
      throw new Error(
        `Template expansion exceeds the ${this.maxExpandedCharacters}-character expansion budget.`
      );
    }
  }

  private estimateResolvedValueSize(
    value: unknown,
    parameters: ParameterValues,
    resolving = new Set<string>(),
    active = new WeakSet<object>(),
    valueDepth = 0
  ): number {
    if (valueDepth > this.maxValueDepth) {
      throw new Error(
        `Template YAML exceeds the maximum nesting depth of ${this.maxValueDepth}.`
      );
    }
    if (typeof value === 'string') {
      const exactMatch = parameterExpression.exec(value);
      if (exactMatch && Object.hasOwn(parameters, exactMatch[1])) {
        const name = exactMatch[1];
        if (resolving.has(name)) {
          return value.length + 8;
        }
        return this.estimateResolvedValueSize(
          parameters[name],
          parameters,
          new Set(resolving).add(name),
          active,
          valueDepth + 1
        );
      }

      let estimatedSize = value.length + 8;
      embeddedParameterExpression.lastIndex = 0;
      for (const match of value.matchAll(embeddedParameterExpression)) {
        const name = match[1];
        if (!Object.hasOwn(parameters, name) || resolving.has(name)) {
          continue;
        }

        const parameterValue = parameters[name];
        const replacementSize = this.estimateResolvedValueSize(
          parameterValue,
          parameters,
          new Set(resolving).add(name),
          active,
          valueDepth + 1
        );
        const serializedReplacementSize =
          parameterValue !== null && typeof parameterValue === 'object'
            ? replacementSize * 6
            : replacementSize;
        estimatedSize += serializedReplacementSize - match[0].length;
      }
      return Math.max(0, estimatedSize);
    }

    if (value === null || typeof value !== 'object') {
      return String(value ?? '').length + 8;
    }
    if (active.has(value)) {
      throw new Error('Cyclic YAML aliases cannot be expanded.');
    }
    active.add(value);
    try {
      if (Array.isArray(value)) {
        return value.reduce(
          (size, item) =>
            size + this.estimateResolvedValueSize(
              item,
              parameters,
              resolving,
              active,
              valueDepth + 1
            ) + 8,
          16
        );
      }
      return Object.entries(value).reduce(
        (size, [key, child]) =>
          size + key.length +
          this.estimateResolvedValueSize(
            child,
            parameters,
            resolving,
            active,
            valueDepth + 1
          ) + 8,
        16
      );
    } finally {
      active.delete(value);
    }
  }

  private estimateValueSize(value: unknown, active = new WeakSet<object>()): number {
    if (typeof value === 'string') {
      return value.length + 8;
    }
    if (value === null || typeof value !== 'object') {
      return String(value ?? '').length + 8;
    }
    if (active.has(value)) {
      throw new Error('Cyclic YAML aliases cannot be expanded.');
    }

    active.add(value);
    try {
      if (Array.isArray(value)) {
        return value.reduce(
          (size, item) => size + this.estimateValueSize(item, active) + 8,
          16
        );
      }
      return Object.entries(value).reduce(
        (size, [key, child]) =>
          size + key.length + this.estimateValueSize(child, active) + 8,
        16
      );
    } finally {
      active.delete(value);
    }
  }

  private resolveValue(
    value: unknown,
    parameters: ParameterValues,
    resolving = new Set<string>(),
    active = new WeakSet<object>(),
    valueDepth = 0
  ): unknown {
    if (valueDepth > this.maxValueDepth) {
      throw new Error(
        `Template YAML exceeds the maximum nesting depth of ${this.maxValueDepth}.`
      );
    }
    if (typeof value === 'string') {
      const exactMatch = parameterExpression.exec(value);
      if (exactMatch && Object.hasOwn(parameters, exactMatch[1])) {
        if (resolving.has(exactMatch[1])) {
          return value;
        }
        return this.resolveValue(
          parameters[exactMatch[1]],
          parameters,
          new Set(resolving).add(exactMatch[1]),
          active,
          valueDepth + 1
        );
      }
      return value.replace(embeddedParameterExpression, (expression, name: string) => {
        if (!Object.hasOwn(parameters, name) || resolving.has(name)) {
          return expression;
        }
        const parameterValue = this.resolveValue(
          parameters[name],
          parameters,
          new Set(resolving).add(name),
          active,
          valueDepth + 1
        );
        return typeof parameterValue === 'string'
          ? parameterValue
          : JSON.stringify(parameterValue);
      });
    }
    if (value && typeof value === 'object') {
      if (active.has(value)) {
        throw new Error('Cyclic YAML aliases cannot be expanded.');
      }
      active.add(value);
      try {
        if (Array.isArray(value)) {
          const resolved = value.map((item) =>
            this.resolveValue(item, parameters, resolving, active, valueDepth + 1)
          );
          this.copySourceLocation(value, resolved);
          return resolved;
        }
        const resolved = Object.fromEntries(
          Object.entries(value).map(([key, child]) => [
            key,
            this.resolveValue(child, parameters, resolving, active, valueDepth + 1),
          ])
        );
        this.copySourceLocation(value, resolved);
        return resolved;
      } finally {
        active.delete(value);
      }
    }
    return value;
  }
}
