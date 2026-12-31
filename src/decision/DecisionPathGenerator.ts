import * as yaml from 'yaml';

type ScenarioInputKind = 'parameter' | 'variable';

export interface ScenarioInput {
  key: string;
  name: string;
  kind: ScenarioInputKind;
  defaultValue?: unknown;
  candidates: unknown[];
}

export interface SourceRange {
  start: number;
  end: number;
  sourcePath?: string;
}

export interface ExpandedSourceMapEntry {
  expandedRange: { start: number; end: number };
  sourcePath: string;
  sourceRange: { start: number; end: number };
}

export interface SourceLocation {
  label: string;
  range: SourceRange;
}

export interface DecisionPathResult {
  mermaid: string;
  unresolvedConditions: string[];
  graph: {
    nodes: FlowNode[];
    edges: FlowEdge[];
  };
}

export interface DecisionPathPanelState {
  result: DecisionPathResult;
  variants: Record<string, unknown[]>;
  selectedNodeIds: string[];
  selectionIssue?: { severity: 'warning' | 'error'; message: string };
  coverageWarning?: string;
}

export interface DecisionPathPanelRequest {
  type: 'update' | 'selectNodes';
  variants: Record<string, unknown[]>;
  selectedNodeIds: string[];
}

type Expression =
  | { kind: 'literal'; value: unknown }
  | { kind: 'reference'; path: string }
  | { kind: 'index'; target: Expression; index: Expression }
  | { kind: 'call'; name: string; arguments: Expression[] };

type Token =
  | { kind: 'identifier'; value: string }
  | { kind: 'literal'; value: unknown }
  | { kind: 'punctuation'; value: string };

const unknownValue = Symbol('unknown');
type EvaluatedValue = unknown | typeof unknownValue;

const inputReference = /\b(parameters|variables)(?:\.([A-Za-z_][\w.-]*)|\[['"]([^'"]+)['"]\])/gi;
const conditionWrapper = /^\s*\$\{\{\s*(if|elseif|else)\s*([\s\S]*?)\s*\}\}\s*$/i;

interface ConditionalKey {
  kind: 'if' | 'elseif' | 'else';
  expression: string;
}

function conditionalKey(key: string): ConditionalKey | undefined {
  const match = conditionWrapper.exec(key);
  if (!match) {
    return undefined;
  }
  return {
    kind: match[1].toLowerCase() as ConditionalKey['kind'],
    expression: match[2].trim(),
  };
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    if (/\s/.test(character)) {
      index++;
      continue;
    }
    if (character === "'" || character === '"') {
      const quote = character;
      let value = '';
      index++;
      let closed = false;
      while (index < source.length) {
        if (source[index] === quote) {
          if (quote === "'" && source[index + 1] === "'") {
            value += "'";
            index += 2;
            continue;
          }
          index++;
          closed = true;
          break;
        }
        value += source[index++];
      }
      if (!closed) {
        throw new Error('Unterminated string literal.');
      }
      tokens.push({ kind: 'literal', value });
      continue;
    }
    if (/[0-9]/.test(character) || (character === '-' && /[0-9]/.test(source[index + 1] ?? ''))) {
      const match = /^-?\d+(?:\.\d+)?/.exec(source.slice(index));
      if (!match) {
        throw new Error(`Invalid number at character ${index + 1}.`);
      }
      tokens.push({ kind: 'literal', value: Number(match[0]) });
      index += match[0].length;
      continue;
    }
    if (/[A-Za-z_$]/.test(character)) {
      const match = /^[A-Za-z_$][\w.$-]*/.exec(source.slice(index));
      if (!match) {
        throw new Error(`Invalid identifier at character ${index + 1}.`);
      }
      const value = match[0];
      const normalized = value.toLowerCase();
      if (normalized === 'true' || normalized === 'false' || normalized === 'null') {
        tokens.push({
          kind: 'literal',
          value: normalized === 'null' ? null : normalized === 'true',
        });
      } else {
        tokens.push({ kind: 'identifier', value });
      }
      index += value.length;
      continue;
    }
    if ('(),[].'.includes(character)) {
      tokens.push({ kind: 'punctuation', value: character });
      index++;
      continue;
    }
    throw new Error(`Unsupported character "${character}" at character ${index + 1}.`);
  }
  return tokens;
}

class ExpressionParser {
  private index = 0;

  constructor(private readonly tokens: Token[]) {}

  parse(): Expression {
    const expression = this.parsePrimary();
    if (this.index !== this.tokens.length) {
      throw new Error(`Unexpected token "${this.currentValue()}".`);
    }
    return expression;
  }

  private parsePrimary(): Expression {
    const token = this.take();
    if (!token) {
      throw new Error('Expected an expression.');
    }

    let expression: Expression;
    if (token.kind === 'literal') {
      expression = { kind: 'literal', value: token.value };
    } else if (token.kind === 'identifier') {
      if (this.consume('(')) {
        const arguments_: Expression[] = [];
        if (!this.consume(')')) {
          do {
            arguments_.push(this.parsePrimary());
          } while (this.consume(','));
          this.expect(')');
        }
        expression = { kind: 'call', name: token.value, arguments: arguments_ };
      } else {
        expression = { kind: 'reference', path: token.value };
      }
    } else if (token.value === '(') {
      expression = this.parsePrimary();
      this.expect(')');
    } else {
      throw new Error(`Unexpected token "${token.value}".`);
    }

    while (this.consume('[')) {
      const index = this.parsePrimary();
      this.expect(']');
      expression = { kind: 'index', target: expression, index };
    }
    return expression;
  }

  private take(): Token | undefined {
    return this.tokens[this.index++];
  }

  private consume(value: string): boolean {
    if (this.currentValue() !== value) {
      return false;
    }
    this.index++;
    return true;
  }

  private expect(value: string): void {
    if (!this.consume(value)) {
      throw new Error(`Expected "${value}".`);
    }
  }

  private currentValue(): string | undefined {
    const token = this.tokens[this.index];
    return token?.kind === 'punctuation' || token?.kind === 'identifier'
      ? token.value
      : undefined;
  }
}

function unwrapExpression(source: string): string {
  const trimmed = source.trim();
  const compileTime = /^\$\{\{\s*([\s\S]*?)\s*\}\}$/.exec(trimmed);
  if (compileTime) {
    const conditional = /^if\s+([\s\S]*)$/i.exec(compileTime[1]);
    return conditional?.[1] ?? compileTime[1];
  }
  const runtime = /^\$\[\s*([\s\S]*?)\s*\]$/.exec(trimmed);
  return runtime?.[1] ?? trimmed;
}

function parseExpression(source: string): Expression {
  return new ExpressionParser(tokenize(unwrapExpression(source))).parse();
}

function walkExpressions(
  value: unknown,
  visit: (source: string) => void
): void {
  const activeObjects = new WeakSet<object>();
  const pending: Array<
    | { type: 'value'; value: unknown; exiting?: boolean }
    | { type: 'expression'; source: string }
  > = [{ type: 'value', value }];
  let visitedNodes = 0;

  while (pending.length > 0) {
    const current = pending.pop()!;
    if (current.type === 'expression') {
      visit(current.source);
      continue;
    }

    const currentValue = current.value;
    if (!currentValue || typeof currentValue !== 'object') {
      continue;
    }
    if (current.exiting) {
      activeObjects.delete(currentValue);
      continue;
    }
    if (activeObjects.has(currentValue)) {
      continue;
    }
    activeObjects.add(currentValue);
    visitedNodes++;
    if (visitedNodes > 100_000) {
      throw new Error('YAML exceeds the 100,000-node decision analysis limit.');
    }
    pending.push({ type: 'value', value: currentValue, exiting: true });

    if (Array.isArray(currentValue)) {
      for (let index = currentValue.length - 1; index >= 0; index--) {
        pending.push({ type: 'value', value: currentValue[index] });
      }
      continue;
    }

    const entries = Object.entries(currentValue);
    for (let index = entries.length - 1; index >= 0; index--) {
      const [key, child] = entries[index];
      pending.push({ type: 'value', value: child });
      if (key.startsWith('${{') && conditionalKey(key)?.kind !== 'else' &&
        conditionalKey(key) !== undefined) {
        pending.push({ type: 'expression', source: key });
      }
      if (key === 'condition' && typeof child === 'string') {
        pending.push({ type: 'expression', source: child });
      }
    }
  }
}

function definitionsFrom(root: unknown): Map<string, ScenarioInput> {
  const inputs = new Map<string, ScenarioInput>();
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    return inputs;
  }
  const object = root as Record<string, unknown>;
  const parameters = object.parameters;
  if (Array.isArray(parameters)) {
    for (const value of parameters) {
      if (!value || typeof value !== 'object') {
        continue;
      }
      const definition = value as Record<string, unknown>;
      if (typeof definition.name !== 'string') {
        continue;
      }
      const input: ScenarioInput = {
        key: `parameters.${definition.name}`,
        name: definition.name,
        kind: 'parameter',
        candidates: [],
      };
      if ('default' in definition) {
        input.defaultValue = definition.default;
        input.candidates.push(definition.default);
      }
      if (Array.isArray(definition.values)) {
        input.candidates.push(...definition.values);
      }
      inputs.set(input.key.toLowerCase(), input);
    }
  }

  const variables = object.variables;
  if (variables && typeof variables === 'object' && !Array.isArray(variables)) {
    for (const [name, value] of Object.entries(variables)) {
      const variableValue = value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>).value
        : value;
      if (
        typeof variableValue !== 'string' &&
        typeof variableValue !== 'number' &&
        typeof variableValue !== 'boolean'
      ) {
        continue;
      }
      inputs.set(`variables.${name}`.toLowerCase(), {
        key: `variables.${name}`,
        name,
        kind: 'variable',
        defaultValue: variableValue,
        candidates: [variableValue],
      });
    }
  } else if (Array.isArray(variables)) {
    for (const value of variables) {
      if (!value || typeof value !== 'object') {
        continue;
      }
      const definition = value as Record<string, unknown>;
      if (typeof definition.name !== 'string' || !('value' in definition)) {
        continue;
      }
      inputs.set(`variables.${definition.name}`.toLowerCase(), {
        key: `variables.${definition.name}`,
        name: definition.name,
        kind: 'variable',
        defaultValue: definition.value,
        candidates: [definition.value],
      });
    }
  }
  return inputs;
}

function expressionReferences(expression: Expression, references: Set<string>): void {
  if (expression.kind === 'reference') {
    const match = /^(parameters|variables)\.(.+)$/i.exec(expression.path);
    if (match) {
      references.add(`${match[1].toLowerCase()}.${match[2]}`.toLowerCase());
    }
  } else if (expression.kind === 'index') {
    if (expression.target.kind === 'reference' &&
      expression.target.path.toLowerCase() === 'variables' &&
      expression.index.kind === 'literal' &&
      typeof expression.index.value === 'string') {
      references.add(`variables.${expression.index.value}`.toLowerCase());
    } else {
      expressionReferences(expression.target, references);
      expressionReferences(expression.index, references);
    }
  } else if (expression.kind === 'call') {
    for (const argument of expression.arguments) {
      expressionReferences(argument, references);
    }
  }
}

function inputKeyFromExpression(expression: Expression): string | undefined {
  if (expression.kind === 'reference') {
    const match = /^(parameters|variables)\.(.+)$/i.exec(expression.path);
    return match ? `${match[1]}.${match[2]}`.toLowerCase() : undefined;
  }
  if (
    expression.kind === 'index' &&
    expression.target.kind === 'reference' &&
    expression.target.path.toLowerCase() === 'variables' &&
    expression.index.kind === 'literal' &&
    typeof expression.index.value === 'string'
  ) {
    return `variables.${expression.index.value}`.toLowerCase();
  }
  return undefined;
}

function comparisonCandidates(expression: Expression, candidates: Map<string, unknown[]>): void {
  if (expression.kind !== 'call') {
    return;
  }
  const name = expression.name.toLowerCase();
  if (['eq', 'ne', 'gt', 'ge', 'lt', 'le', 'in', 'notin', 'startswith', 'endswith', 'contains']
    .includes(name)) {
    for (let index = 0; index < expression.arguments.length; index++) {
      const current = expression.arguments[index];
      const key = inputKeyFromExpression(current);
      if (!key) {
        continue;
      }
      const values = candidates.get(key) ?? [];
      for (let otherIndex = 0; otherIndex < expression.arguments.length; otherIndex++) {
        if (otherIndex === index) {
          continue;
        }
        const other = expression.arguments[otherIndex];
        if (other.kind === 'literal' && !values.some((value) => Object.is(value, other.value))) {
          values.push(other.value);
        }
      }
      candidates.set(key, values);
    }
  }
  for (const argument of expression.arguments) {
    comparisonCandidates(argument, candidates);
  }
}

export function collectScenarioInputs(content: string): ScenarioInput[] {
  const documents = yaml.parseAllDocuments(content, { prettyErrors: true });
  const parseErrors = documents.flatMap((document) => document.errors);
  if (parseErrors.length > 0) {
    throw new Error(`Could not parse YAML: ${parseErrors.map((error) => error.message).join('; ')}`);
  }

  const inputs = new Map<string, ScenarioInput>();
  const expressions: string[] = [];
  for (const document of documents) {
    const root = document.toJS();
    const rootInputs = definitionsFrom(root);
    for (const [key, input] of rootInputs) {
      const existing = inputs.get(key);
      if (existing) {
        existing.candidates.push(...input.candidates);
        if (existing.defaultValue === undefined) {
          existing.defaultValue = input.defaultValue;
        }
      } else {
        inputs.set(key, input);
      }
    }
    walkExpressions(root, (source) => expressions.push(source));
  }

  const parsedExpressions: Array<{ source: string; expression: Expression }> = [];
  const inputCandidates = new Map<string, unknown[]>();
  const referencedInputs = new Set<string>();
  for (const source of expressions) {
    try {
      const expression = parseExpression(source);
      parsedExpressions.push({ source, expression });
      expressionReferences(expression, referencedInputs);
      comparisonCandidates(expression, inputCandidates);
    } catch {
      for (const match of source.matchAll(inputReference)) {
        referencedInputs.add(`${match[1]}.${match[2] ?? match[3]}`.toLowerCase());
      }
    }
  }

  for (const key of referencedInputs) {
    const [, kind, name] = /^(parameters|variables)\.(.+)$/i.exec(key) ?? [];
    if (!kind || !name) {
      continue;
    }
    const input = inputs.get(key) ?? {
      key: `${kind}.${name}`,
      name,
      kind: kind.toLowerCase() as ScenarioInputKind,
      candidates: [],
    };
    input.candidates.push(...(inputCandidates.get(key) ?? []));
    input.candidates = input.candidates.filter(
      (value, index, values) => values.findIndex((other) => Object.is(other, value)) === index
    );
    if (input.candidates.length > 0) {
      const firstComparable = input.candidates[0];
      if (typeof firstComparable === 'boolean' &&
        !input.candidates.includes(!firstComparable)) {
        input.candidates.push(!firstComparable);
      } else if (typeof firstComparable === 'number' &&
        !input.candidates.includes(firstComparable + 1)) {
        input.candidates.push(firstComparable + 1);
      } else if (typeof firstComparable === 'string' && firstComparable !== '' &&
        !input.candidates.includes('')) {
        input.candidates.push('');
      }
    }
    inputs.set(key, input);
  }

  return [...referencedInputs]
    .map((key) => inputs.get(key))
    .filter((input): input is ScenarioInput => input !== undefined)
    .sort((left, right) =>
      left.kind.localeCompare(right.kind) || left.name.localeCompare(right.name)
    );
}

function getInputValue(
  inputs: Record<string, unknown>,
  namespace: 'parameters' | 'variables',
  name: string
): EvaluatedValue {
  const exactKey = `${namespace}.${name}`;
  if (Object.hasOwn(inputs, exactKey)) {
    return inputs[exactKey];
  }
  const matchingKey = Object.keys(inputs).find(
    (key) => key.toLowerCase() === exactKey.toLowerCase()
  );
  return matchingKey ? inputs[matchingKey] : unknownValue;
}

function asBoolean(value: EvaluatedValue): boolean | typeof unknownValue {
  if (value === unknownValue) {
    return unknownValue;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return value !== 0;
  }
  if (typeof value === 'string') {
    return value.length > 0;
  }
  return value !== null && value !== undefined;
}

function comparable(left: unknown, right: unknown): [unknown, unknown] {
  if (typeof left === 'number') {
    const leftNumber = left;
    const rightNumber = Number(right);
    if (!Number.isNaN(leftNumber) && !Number.isNaN(rightNumber)) {
      return [leftNumber, rightNumber];
    }
  }
  if (typeof left === 'boolean') {
    const rightBoolean = typeof right === 'string'
      ? right.toLowerCase() === 'true'
      : Boolean(right);
    return [left, rightBoolean];
  }
  return [String(left ?? '').toLowerCase(), String(right ?? '').toLowerCase()];
}

function resolveReference(
  expression: Expression,
  inputs: Record<string, unknown>
): EvaluatedValue {
  if (expression.kind === 'reference') {
    const match = /^(parameters|variables)\.(.+)$/i.exec(expression.path);
    if (!match) {
      return unknownValue;
    }
    const value = getInputValue(
      inputs,
      match[1].toLowerCase() as 'parameters' | 'variables',
      match[2]
    );
    return match[1].toLowerCase() === 'variables' && value !== unknownValue
      ? String(value ?? '')
      : value;
  }
  if (expression.kind === 'index') {
    if (
      expression.target.kind === 'reference' &&
      expression.target.path.toLowerCase() === 'variables' &&
      expression.index.kind === 'literal' &&
      typeof expression.index.value === 'string'
    ) {
      const value = getInputValue(inputs, 'variables', expression.index.value);
      return value === unknownValue ? value : String(value ?? '');
    }
    return unknownValue;
  }
  return unknownValue;
}

function evaluate(
  expression: Expression,
  inputs: Record<string, unknown>
): EvaluatedValue {
  if (expression.kind === 'literal') {
    return expression.value;
  }
  if (expression.kind === 'reference' || expression.kind === 'index') {
    return resolveReference(expression, inputs);
  }

  const name = expression.name.toLowerCase();
  if (name === 'succeeded' || name === 'succeededorfailed' || name === 'always') {
    return true;
  }
  if (name === 'failed' || name === 'canceled') {
    return false;
  }
  const args = expression.arguments.map((argument) => evaluate(argument, inputs));
  if (args.some((argument) => argument === unknownValue)) {
    return unknownValue;
  }
  const values = args as unknown[];
  const equal = (left: unknown, right: unknown): boolean => {
    const [normalizedLeft, normalizedRight] = comparable(left, right);
    return normalizedLeft === normalizedRight;
  };
  const stringValue = (value: unknown): string => String(value ?? '');
  const first = values[0];

  switch (name) {
    case 'eq': return values.length === 2 ? equal(values[0], values[1]) : unknownValue;
    case 'ne': return values.length === 2 ? !equal(values[0], values[1]) : unknownValue;
    case 'gt':
    case 'ge':
    case 'lt':
    case 'le': {
      if (values.length !== 2) {
        return unknownValue;
      }
      const [left, right] = comparable(values[0], values[1]);
      if (typeof left !== typeof right) {
        return unknownValue;
      }
      const comparison = typeof left === 'number' && typeof right === 'number'
        ? left - right
        : typeof left === 'string' && typeof right === 'string'
          ? left.localeCompare(right)
          : undefined;
      if (comparison === undefined) {
        return unknownValue;
      }
      if (name === 'gt') return comparison > 0;
      if (name === 'ge') return comparison >= 0;
      if (name === 'lt') return comparison < 0;
      return comparison <= 0;
    }
    case 'and': return values.length > 0 ? values.every((value) => asBoolean(value)) : unknownValue;
    case 'or': return values.length > 0 ? values.some((value) => asBoolean(value)) : unknownValue;
    case 'not': return values.length === 1 ? !asBoolean(values[0]) : unknownValue;
    case 'xor': return values.length > 0
      ? values.reduce((result, value) => result !== Boolean(value), false)
      : unknownValue;
    case 'in':
    case 'notin': {
      if (values.length < 2) return unknownValue;
      const found = values.slice(1).some((value) => equal(first, value));
      return name === 'in' ? found : !found;
    }
    case 'startswith': return values.length === 2
      ? stringValue(first).toLowerCase().startsWith(stringValue(values[1]).toLowerCase())
      : unknownValue;
    case 'endswith': return values.length === 2
      ? stringValue(first).toLowerCase().endsWith(stringValue(values[1]).toLowerCase())
      : unknownValue;
    case 'contains': return values.length === 2
      ? stringValue(first).toLowerCase().includes(stringValue(values[1]).toLowerCase())
      : unknownValue;
    case 'containsvalue': {
      if (values.length !== 2 || !values[1] || typeof values[1] !== 'object') {
        return false;
      }
      return Object.values(values[1]).some((value) => equal(value, first));
    }
    case 'coalesce': return values.find((value) => value !== null && value !== '');
    case 'iif': return values.length === 3 ? (asBoolean(first) ? values[1] : values[2]) : unknownValue;
    case 'succeeded':
    case 'succeededorfailed':
    case 'always': return true;
    case 'failed':
    case 'canceled': return false;
    case 'lower':
    case 'tolower': return values.length === 1 ? stringValue(first).toLowerCase() : unknownValue;
    case 'upper':
    case 'toupper': return values.length === 1 ? stringValue(first).toUpperCase() : unknownValue;
    case 'trim': return values.length === 1 ? stringValue(first).trim() : unknownValue;
    case 'length': return values.length === 1 &&
      (typeof first === 'string' || Array.isArray(first))
      ? first.length
      : unknownValue;
    case 'join': return values.length === 2 && Array.isArray(values[1])
      ? values[1].join(stringValue(first))
      : unknownValue;
    case 'replace': return values.length === 3
      ? stringValue(first).split(stringValue(values[1])).join(stringValue(values[2]))
      : unknownValue;
    case 'split': return values.length === 2
      ? stringValue(first).split(stringValue(values[1]))
      : unknownValue;
    case 'format': {
      if (values.length < 1) return unknownValue;
      return stringValue(first).replace(/\{(\d+)\}/g, (match, index: string) =>
        Number(index) + 1 < values.length ? stringValue(values[Number(index) + 1]) : match
      );
    }
    default: return unknownValue;
  }
}

interface FlowNode {
  id: string;
  label: string;
  shape: 'start' | 'action' | 'decision' | 'finish';
  sourceRange?: SourceRange;
  navigationRange?: SourceRange;
  sourceLocations?: SourceLocation[];
  members?: string[];
}

interface FlowEdge {
  from: string;
  to: string;
  label?: string;
  scenarioChoice: boolean;
  highlighted: boolean;
}

interface YamlSyntaxNode {
  range?: number[] | null;
  items?: unknown[];
}

function mapYamlSourceRanges(
  syntaxRoot: unknown,
  root: unknown,
  sourceRanges: WeakMap<object, SourceRange>,
  entrySourceRanges: WeakMap<object, Map<string, { key?: SourceRange; value?: SourceRange }>>,
  expandedSourceMap: Map<string, ExpandedSourceMapEntry>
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
    const sourceRange = sourceRangeForSyntax(current.syntax, expandedSourceMap);
    if (!sourceRanges.has(current.value) && sourceRange) {
      sourceRanges.set(current.value, sourceRange);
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
      const propertyRanges = entrySourceRanges.get(current.value) ?? new Map();
      const entryRanges = propertyRanges.get(propertyName) ?? {};
      const keyRange = sourceRangeForSyntax(pair.key, expandedSourceMap);
      const valueRange = sourceRangeForSyntax(pair.value, expandedSourceMap);
      if (keyRange) {
        entryRanges.key = keyRange;
      }
      if (valueRange) {
        entryRanges.value = valueRange;
      }
      propertyRanges.set(propertyName, entryRanges);
      entrySourceRanges.set(current.value, propertyRanges);
      pending.push({
        syntax: pair.value,
        value: (current.value as Record<string, unknown>)[propertyName],
      });
    }
  }
}

function sourceRangeForSyntax(
  syntax: unknown,
  expandedSourceMap: Map<string, ExpandedSourceMapEntry>
): SourceRange | undefined {
  if (!syntax || typeof syntax !== 'object') {
    return undefined;
  }
  const range = (syntax as YamlSyntaxNode).range;
  if (!Array.isArray(range) || typeof range[0] !== 'number' ||
    typeof range[1] !== 'number') {
    return undefined;
  }
  const location = expandedSourceMap.get(`${range[0]}:${range[1]}`);
  return location
    ? { ...location.sourceRange, sourcePath: location.sourcePath }
    : { start: range[0], end: range[1] };
}

function mergeSourceLocations(nodes: FlowNode[]): SourceLocation[] {
  const locationsBySource = new Map<string, SourceLocation>();
  for (const node of nodes) {
    const locations = node.sourceLocations ??
      (node.sourceRange ? [{ label: node.label, range: node.sourceRange }] : []);
    for (const location of locations) {
      const sourceKey = location.range.sourcePath ?? '';
      const existing = locationsBySource.get(sourceKey);
      if (existing) {
        existing.range.start = Math.min(existing.range.start, location.range.start);
        existing.range.end = Math.max(existing.range.end, location.range.end);
        existing.label = `${existing.label}, ${location.label}`;
      } else {
        locationsBySource.set(sourceKey, {
          label: location.label,
          range: { ...location.range },
        });
      }
    }
  }
  return [...locationsBySource.values()];
}

class MermaidFlowBuilder {
  private readonly nodes: FlowNode[] = [];
  private readonly edges: FlowEdge[] = [];
  private readonly unresolvedConditions = new Set<string>();
  private nextId = 0;

  constructor(
    private readonly inputs: Record<string, unknown>,
    private readonly sourceRanges: WeakMap<object, SourceRange>,
    private readonly entrySourceRanges: WeakMap<
      object,
      Map<string, { key?: SourceRange; value?: SourceRange }>
    >
  ) {}

  private propertySourceRange(object: object, key: string): SourceRange | undefined {
    const ranges = this.entrySourceRanges.get(object)?.get(key);
    if (!ranges?.key || !ranges.value ||
      ranges.key.sourcePath !== ranges.value.sourcePath) {
      return ranges?.value ?? ranges?.key;
    }
    return {
      start: Math.min(ranges.key.start, ranges.value.start),
      end: Math.max(ranges.key.end, ranges.value.end),
      sourcePath: ranges.key.sourcePath,
    };
  }

  build(documents: unknown[]): DecisionPathResult {
    const start = this.addNode('Start', 'start');
    const finish = this.addNode('Pipeline complete', 'finish');
    let continuation = finish;
    for (let index = documents.length - 1; index >= 0; index--) {
      continuation = this.pipelineSequence(documents[index], continuation);
    }
    this.addEdge(start, continuation, undefined);
    this.collapseSequentialHierarchyActions();
    this.collapseLinearActionSequences();
    this.highlightScenarioPath(start);

    const lines = ['flowchart TD'];
    for (const node of this.nodes) {
      const shape = node.shape === 'start'
        ? `(["${escapeMermaidLabel(node.label)}"])`
        : node.shape === 'finish'
          ? `(["${escapeMermaidLabel(node.label)}"])`
          : node.shape === 'decision'
            ? `{"${escapeMermaidLabel(node.label)}"}`
            : `["${escapeMermaidLabel(node.label)}"]`;
      lines.push(`  ${node.id}${shape}`);
    }
    for (const edge of this.edges) {
      const label = edge.label ? `|${escapeMermaidLabel(edge.label)}|` : '';
      lines.push(`  ${edge.from} -->${label} ${edge.to}`);
    }
    const selectedEdges = this.edges
      .map((edge, index) => edge.highlighted ? index : -1)
      .filter((index) => index >= 0);
    if (selectedEdges.length > 0) {
      lines.push(
        `  linkStyle ${selectedEdges.join(',')} stroke:#2e8b57,stroke-width:3px`
      );
    }
    return {
      mermaid: lines.join('\n'),
      unresolvedConditions: [...this.unresolvedConditions],
      graph: {
        nodes: this.nodes,
        edges: this.edges,
      },
    };
  }

  private pipelineSequence(root: unknown, continuation: string): string {
    if (!root || typeof root !== 'object' || Array.isArray(root)) {
      return continuation;
    }
    const object = root as Record<string, unknown>;
    const sequence = Array.isArray(object.stages)
      ? object.stages
      : Array.isArray(object.jobs)
        ? object.jobs
        : Array.isArray(object.steps)
          ? object.steps
          : [];
    const kind = Array.isArray(object.stages)
      ? 'Stage'
      : Array.isArray(object.jobs)
        ? 'Job'
        : Array.isArray(object.steps)
          ? 'Step'
          : undefined;
    return kind ? this.sequence(sequence, kind, continuation) : continuation;
  }

  private sequence(items: unknown[], kind: string, continuation: string): string {
    let next = continuation;
    for (let index = items.length - 1; index >= 0; index--) {
      if (items[index] && typeof items[index] === 'object' && !Array.isArray(items[index])) {
        const current = Object.entries(items[index] as Record<string, unknown>)
          .map(([key, value]) => ({ key, conditional: conditionalKey(key), value }))
          .find((entry) => entry.conditional !== undefined);
        if (current?.conditional) {
          let start = index;
          let foundIf = current.conditional.kind === 'if';
          while (start > 0 && !foundIf) {
            const previous = items[start - 1];
            if (!previous || typeof previous !== 'object' || Array.isArray(previous)) {
              break;
            }
            const previousConditional = Object.keys(previous as Record<string, unknown>)
              .map(conditionalKey)
              .find((conditional) => conditional !== undefined);
            if (!previousConditional ||
              !['if', 'elseif'].includes(previousConditional.kind)) {
              break;
            }
            start--;
            foundIf = previousConditional.kind === 'if';
          }
          if (!foundIf) {
            const branchItems = Array.isArray(current.value) ? current.value : [current.value];
            next = current.conditional.kind === 'else'
              ? this.sequence(branchItems, kind, next)
              : this.gate(
                `Include ${kind.toLowerCase()} block?`,
                current.conditional.expression,
                this.sequence(branchItems, kind, next),
                next,
                this.entrySourceRanges.get(items[index] as object)?.get(current.key)?.key ??
                this.sourceRanges.get(items[index] as object)
              );
            continue;
          }

          let branch = next;
          for (let branchIndex = index; branchIndex >= start; branchIndex--) {
            const branchObject = items[branchIndex] as Record<string, unknown>;
            const entry = Object.entries(branchObject)
              .map(([key, value]) => ({ key, conditional: conditionalKey(key), value }))
              .find((item) => item.conditional !== undefined);
            if (!entry?.conditional) {
              continue;
            }
            const branchItems = Array.isArray(entry.value) ? entry.value : [entry.value];
            const included = this.sequence(branchItems, kind, next);
            if (entry.conditional.kind === 'else') {
              branch = included;
            } else {
              branch = this.gate(
                `Include ${kind.toLowerCase()} block?`,
                entry.conditional.expression,
                included,
                branch,
                this.entrySourceRanges.get(branchObject)?.get(entry.key)?.key ??
                this.sourceRanges.get(branchObject)
              );
            }
          }
          next = branch;
          index = start;
          continue;
        }
      }
      if (kind === 'Step' && this.isSequentialStep(items[index])) {
        let start = index;
        while (start > 0 && this.isSequentialStep(items[start - 1])) {
          start--;
        }
        const run = items.slice(start, index + 1);
        next = run.length > 1
          ? this.stepGroup(run, start, next)
          : this.item(items[index], kind, index, next);
        index = start;
        continue;
      }
      next = this.item(items[index], kind, index, next);
    }
    return next;
  }

  private item(value: unknown, kind: string, index: number, continuation: string): string {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return this.action(kind, `${kind} ${index + 1}`, undefined, continuation);
    }
    const object = value as Record<string, unknown>;
    const conditionalEntry = Object.entries(object)
      .map(([key, value]) => ({ key, value, conditional: conditionalKey(key) }))
      .find((entry) => entry.conditional !== undefined);
    if (conditionalEntry) {
      const branchValues = Array.isArray(conditionalEntry.value)
        ? conditionalEntry.value
        : [conditionalEntry.value];
      const included = this.sequence(branchValues, kind, continuation);
      return conditionalEntry.conditional?.kind === 'else'
        ? included
        : this.gate(
          `Include ${kind.toLowerCase()} block?`,
          conditionalEntry.conditional?.expression ?? '',
          included,
          continuation,
          this.entrySourceRanges.get(object)?.get(conditionalEntry.key)?.key ??
          this.sourceRanges.get(object)
        );
    }

    const label = this.itemLabel(object, kind, index);
    const condition = typeof object.condition === 'string' ? object.condition : undefined;
    const childSequence = kind === 'Stage' && Array.isArray(object.jobs)
      ? this.sequence(object.jobs, 'Job', continuation)
      : kind === 'Job' && Array.isArray(object.steps)
        ? this.sequence(object.steps, 'Step', continuation)
        : continuation;
    return this.action(
      kind,
      label,
      condition,
      childSequence,
      continuation,
      this.sourceRanges.get(object),
      this.propertySourceRange(object, 'condition')
    );
  }

  private isSequentialStep(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return true;
    }
    const object = value as Record<string, unknown>;
    return !Object.hasOwn(object, 'condition') &&
      !Object.keys(object).some((key) => conditionalKey(key) !== undefined);
  }

  private stepGroup(items: unknown[], firstIndex: number, continuation: string): string {
    const members = items.map((value, offset) => {
      const index = firstIndex + offset;
      const label = value && typeof value === 'object' && !Array.isArray(value)
        ? this.itemLabel(value as Record<string, unknown>, 'Step', index)
        : `Step ${index + 1}`;
      const sourceRange = value && typeof value === 'object'
        ? this.sourceRanges.get(value)
        : undefined;
      return { label, sourceRange };
    });
    const ranges = members
      .map((member) => member.sourceRange)
      .filter((range): range is SourceRange => range !== undefined);
    const sameSource = ranges.length > 0 &&
      ranges.every((range) => range.sourcePath === ranges[0].sourcePath);
    const sourceRange = sameSource
      ? ranges.reduce<SourceRange | undefined>((combined, range) => ({
        start: combined ? Math.min(combined.start, range.start) : range.start,
        end: combined ? Math.max(combined.end, range.end) : range.end,
        sourcePath: range.sourcePath,
      }), undefined)
      : ranges[0];
    const labels = members.map((member) => member.label);
    const sourceLocations = members
      .filter((member): member is typeof member & { sourceRange: SourceRange } =>
        member.sourceRange !== undefined
      )
      .map((member) => ({
        label: member.label,
        range: member.sourceRange,
      }));
    const nodeId = this.addNode(
      labels.join('\n'),
      'action',
      sourceRange,
      labels,
      mergeSourceLocations(sourceLocations.map((location) => ({
        id: '',
        label: location.label,
        shape: 'action',
        sourceRange: location.range,
      }))),
      sourceRange
    );
    this.addEdge(nodeId, continuation, undefined, true);
    return nodeId;
  }

  private action(
    kind: string,
    label: string,
    condition: string | undefined,
    bodyContinuation: string,
    skipContinuation = bodyContinuation,
    sourceRange?: SourceRange,
    conditionSourceRange?: SourceRange
  ): string {
    const actionId = this.addNode(
      `${kind}: ${label}`,
      'action',
      sourceRange,
      undefined,
      sourceRange ? [{ label: `${kind}: ${label}`, range: sourceRange }] : undefined
    );
    this.addEdge(actionId, bodyContinuation, undefined, true);
    return condition
      ? this.gate(
        `Run ${kind.toLowerCase()} "${label}"?`,
        condition,
        actionId,
        skipContinuation,
        conditionSourceRange ?? sourceRange
      )
      : actionId;
  }

  private gate(
    label: string,
    source: string,
    includePath: string,
    skipPath: string,
    sourceRange?: SourceRange
  ): string {
    let result: boolean | typeof unknownValue = unknownValue;
    try {
      result = asBoolean(evaluate(parseExpression(source), this.inputs));
    } catch {
      this.unresolvedConditions.add(source);
    }
    const decisionId = this.addNode(
      `${label}\n${source}`,
      'decision',
      sourceRange,
      undefined,
      sourceRange ? [{ label, range: sourceRange }] : undefined
    );
    this.addEdge(decisionId, includePath, 'true', result === true);
    this.addEdge(decisionId, skipPath, 'false', result === false);
    if (result === unknownValue) {
      this.unresolvedConditions.add(source);
    }
    return decisionId;
  }

  private itemLabel(object: Record<string, unknown>, kind: string, index: number): string {
    const labelKeys = kind === 'Stage'
      ? ['stage', 'displayName']
      : kind === 'Job'
        ? ['job', 'deployment', 'displayName']
        : ['name', 'displayName', 'task', 'script', 'bash', 'pwsh', 'powershell'];
    for (const key of labelKeys) {
      const value = object[key];
      if (typeof value === 'string' || typeof value === 'number') {
        return `${value}`;
      }
    }
    if (typeof object.template === 'string') {
      return object.template;
    }
    return `${kind} ${index + 1}`;
  }

  private addNode(
    label: string,
    shape: FlowNode['shape'],
    sourceRange?: SourceRange,
    members?: string[],
    sourceLocations?: SourceLocation[],
    navigationRange?: SourceRange
  ): string {
    const id = `n${this.nextId++}`;
    this.nodes.push({
      id,
      label,
      shape,
      sourceRange,
      navigationRange,
      members,
      sourceLocations,
    });
    return id;
  }

  private addEdge(
    from: string,
    to: string,
    label: string | undefined,
    scenarioChoice = false
  ): void {
    this.edges.push({ from, to, label, scenarioChoice, highlighted: false });
  }

  private collapseSequentialHierarchyActions(): void {
    const nodesById = new Map(this.nodes.map((node) => [node.id, node]));
    for (const stage of this.nodes) {
      if (stage.shape !== 'action' || !stage.label.startsWith('Stage: ') ||
        !stage.sourceRange) {
        continue;
      }
      const outgoing = this.edges.filter((edge) => edge.from === stage.id);
      if (outgoing.length !== 1 || !outgoing[0].scenarioChoice) {
        continue;
      }
      const stageToJob = outgoing[0];
      const job = nodesById.get(stageToJob.to);
      if (!job || job.shape !== 'action' || !job.label.startsWith('Job: ') ||
        !job.sourceRange || job.sourceRange.sourcePath !== stage.sourceRange.sourcePath) {
        continue;
      }
      const incoming = this.edges.filter((edge) => edge.to === job.id);
      if (incoming.length !== 1 || incoming[0] !== stageToJob) {
        continue;
      }

      stage.label = `${stage.label}\n${job.label}`;
      stage.members = [stage.label.split('\n')[0], job.label];
      stage.sourceLocations = mergeSourceLocations([stage, job]);
      stage.sourceRange = stage.sourceLocations[0]?.range;
      stage.navigationRange = stage.navigationRange ?? job.navigationRange;
      this.edges.splice(this.edges.indexOf(stageToJob), 1);
      for (const edge of this.edges) {
        if (edge.from === job.id) {
          edge.from = stage.id;
        }
      }
      this.nodes.splice(this.nodes.indexOf(job), 1);
      nodesById.delete(job.id);
    }
  }

  private collapseLinearActionSequences(): void {
    const nodesById = new Map(this.nodes.map((node) => [node.id, node]));
    const outgoing = new Map<string, FlowEdge[]>();
    const incoming = new Map<string, FlowEdge[]>();
    for (const edge of this.edges) {
      const fromEdges = outgoing.get(edge.from) ?? [];
      fromEdges.push(edge);
      outgoing.set(edge.from, fromEdges);
      const toEdges = incoming.get(edge.to) ?? [];
      toEdges.push(edge);
      incoming.set(edge.to, toEdges);
    }

    const remainingIncoming = new Map(
      this.nodes.map((node) => [node.id, incoming.get(node.id)?.length ?? 0])
    );
    const pending = this.nodes
      .filter((node) => remainingIncoming.get(node.id) === 0)
      .map((node) => node.id);
    const topologicalOrder: string[] = [];
    let pendingIndex = 0;
    while (pendingIndex < pending.length) {
      const id = pending[pendingIndex++];
      topologicalOrder.push(id);
      for (const edge of outgoing.get(id) ?? []) {
        const remaining = remainingIncoming.get(edge.to);
        if (remaining === undefined) {
          continue;
        }
        remainingIncoming.set(edge.to, remaining - 1);
        if (remaining === 1) {
          pending.push(edge.to);
        }
      }
    }

    const groups: FlowNode[][] = [];
    const absorbed = new Set<string>();
    for (const id of topologicalOrder) {
      const first = nodesById.get(id);
      if (!first || first.shape !== 'action' || absorbed.has(id)) {
        continue;
      }
      const chain = [first];
      let current = first;
      while (true) {
        const edges = outgoing.get(current.id) ?? [];
        if (edges.length !== 1 || !edges[0].scenarioChoice || edges[0].label !== undefined) {
          break;
        }
        const next = nodesById.get(edges[0].to);
        if (!next || next.shape !== 'action' ||
          (incoming.get(next.id)?.length ?? 0) !== 1 || absorbed.has(next.id)) {
          break;
        }
        chain.push(next);
        absorbed.add(next.id);
        current = next;
      }
      if (chain.length > 1) {
        groups.push(chain);
      }
    }
    if (groups.length === 0) {
      return;
    }

    const groupByNodeId = new Map<string, string>();
    for (const group of groups) {
      const first = group[0];
      const items = group.flatMap((node) => node.members ?? [
        node.label.replace(/^(Stage|Job|Step): /, '$1 '),
      ]);
      first.label = items.join('\n');
      first.members = items;
      first.sourceLocations = mergeSourceLocations(group);
      first.navigationRange = group.find((node) => node.navigationRange)?.navigationRange;
      first.sourceRange = first.navigationRange ?? first.sourceLocations[0]?.range;

      for (const node of group) {
        groupByNodeId.set(node.id, first.id);
      }
    }

    const retainedEdges: FlowEdge[] = [];
    for (const edge of this.edges) {
      const from = groupByNodeId.get(edge.from) ?? edge.from;
      const to = groupByNodeId.get(edge.to) ?? edge.to;
      if (from === to) {
        continue;
      }
      edge.from = from;
      edge.to = to;
      retainedEdges.push(edge);
    }
    this.edges.length = 0;
    for (const edge of retainedEdges) {
      this.edges.push(edge);
    }
    const retainedNodes = this.nodes.filter((node) =>
      !groupByNodeId.has(node.id) || groupByNodeId.get(node.id) === node.id
    );
    this.nodes.length = 0;
    for (const node of retainedNodes) {
      this.nodes.push(node);
    }
  }

  private highlightScenarioPath(start: string): void {
    let current = start;
    const visited = new Set<string>();
    while (!visited.has(current)) {
      visited.add(current);
      const node = this.nodes.find((item) => item.id === current);
      if (!node || node.shape === 'finish') {
        return;
      }
      const outgoing = this.edges
        .map((edge, index) => ({ edge, index }))
        .filter(({ edge }) => edge.from === current);
      const next = node.shape === 'decision'
        ? outgoing.find(({ edge }) => edge.scenarioChoice)
        : outgoing[0];
      if (!next) {
        return;
      }
      next.edge.highlighted = true;
      current = next.edge.to;
    }
  }

}

export function generateDecisionPaths(
  content: string,
  inputs: Record<string, unknown>,
  sourceMap: ExpandedSourceMapEntry[] = []
): DecisionPathResult {
  const documents = yaml.parseAllDocuments(content, { prettyErrors: true });
  const parseErrors = documents.flatMap((document) => document.errors);
  if (parseErrors.length > 0) {
    throw new Error(`Could not parse YAML: ${parseErrors.map((error) => error.message).join('; ')}`);
  }
  const sourceRanges = new WeakMap<object, SourceRange>();
  const entrySourceRanges = new WeakMap<
    object,
    Map<string, { key?: SourceRange; value?: SourceRange }>
  >();
  const expandedSourceMap = new Map(
    sourceMap.map((location) => [
      `${location.expandedRange.start}:${location.expandedRange.end}`,
      location,
    ])
  );
  const values = documents.map((document) => {
    const value = document.toJS();
    mapYamlSourceRanges(
      document.contents,
      value,
      sourceRanges,
      entrySourceRanges,
      expandedSourceMap
    );
    return value;
  });
  return new MermaidFlowBuilder(inputs, sourceRanges, entrySourceRanges).build(values);
}

const unsetScenarioValue = Symbol('unset-scenario-value');
const maxDisplayedScenarios = 256;
const maxSelectionAttempts = 5000;

function sameScenarioValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  return JSON.stringify(left) === JSON.stringify(right);
}

function uniqueScenarioValues(values: unknown[]): unknown[] {
  return values.filter((value, index) =>
    values.findIndex((other) => sameScenarioValue(value, other)) === index
  );
}

function expandScenarioVariants(
  inputs: ScenarioInput[],
  variants: Record<string, unknown[]>,
  limit: number
): { scenarios: Record<string, unknown>[]; truncated: boolean } {
  let scenarios: Record<string, unknown>[] = [{}];
  let truncated = false;
  for (const input of inputs) {
    const choices = uniqueScenarioValues(variants[input.key] ?? []);
    if (choices.length === 0) {
      continue;
    }
    const next: Record<string, unknown>[] = [];
    for (const scenario of scenarios) {
      for (const value of choices) {
        if (next.length >= limit) {
          truncated = true;
          break;
        }
        next.push({ ...scenario, [input.key]: value });
      }
      if (truncated) {
        break;
      }
    }
    scenarios = next;
  }
  return { scenarios: scenarios.length ? scenarios : [{}], truncated };
}

function escapeMermaidLabel(label: string): string {
  return label.replace(/&/g, '#amp;').replace(/"/g, '#quot;').replace(/\n/g, '<br/>');
}

function renderMermaid(result: DecisionPathResult): string {
  const lines = ['flowchart TD'];
  for (const node of result.graph.nodes) {
    const label = escapeMermaidLabel(node.label);
    const shape = node.shape === 'start'
      ? `(["${label}"])`
      : node.shape === 'finish'
        ? `(["${label}"])`
        : node.shape === 'decision'
          ? `{"${label}"}`
          : `["${label}"]`;
    lines.push(`  ${node.id}${shape}`);
  }
  for (const edge of result.graph.edges) {
    const label = edge.label ? `|${escapeMermaidLabel(edge.label)}|` : '';
    lines.push(`  ${edge.from} -->${label} ${edge.to}`);
  }
  const selectedEdges = result.graph.edges
    .map((edge, index) => edge.highlighted ? index : -1)
    .filter((index) => index >= 0);
  if (selectedEdges.length > 0) {
    lines.push(`  linkStyle ${selectedEdges.join(',')} stroke:#2e8b57,stroke-width:3px`);
  }
  return lines.join('\n');
}

function createCoverageResult(
  content: string,
  scenarios: Record<string, unknown>[],
  sourceMap: ExpandedSourceMapEntry[]
): { result: DecisionPathResult; activeByScenario: Set<string>[] } {
  const results = scenarios.map((scenario) =>
    generateDecisionPaths(content, scenario, sourceMap)
  );
  const result = results[0];
  result.graph.edges.forEach((edge, index) => {
    edge.highlighted = results.some((scenarioResult) =>
      scenarioResult.graph.edges[index]?.highlighted
    );
  });
  result.unresolvedConditions = [
    ...new Set(results.flatMap((scenarioResult) => scenarioResult.unresolvedConditions)),
  ];
  result.mermaid = renderMermaid(result);
  return {
    result,
    activeByScenario: results.map(traversedNodes),
  };
}

function traversedNodes(result: DecisionPathResult): Set<string> {
  const nodes = new Set<string>();
  const nodesById = new Map(result.graph.nodes.map((node) => [node.id, node]));
  const outgoing = new Map<string, FlowEdge[]>();
  for (const edge of result.graph.edges) {
    const edges = outgoing.get(edge.from) ?? [];
    edges.push(edge);
    outgoing.set(edge.from, edges);
  }
  let current = result.graph.nodes.find((node) => node.shape === 'start')?.id;
  while (current && !nodes.has(current)) {
    nodes.add(current);
    const node = nodesById.get(current);
    if (!node || node.shape === 'finish') {
      break;
    }
    current = outgoing.get(current)?.find((edge) => edge.highlighted)?.to;
  }
  return nodes;
}

function scenarioForVariants(
  inputs: ScenarioInput[],
  variants: Record<string, unknown[]>
): Record<string, unknown[]> {
  return Object.fromEntries(inputs.map((input) => [
    input.key,
    uniqueScenarioValues(variants[input.key] ?? []),
  ]));
}

export function createDecisionPathPanelState(
  content: string,
  inputs: ScenarioInput[],
  variants: Record<string, unknown[]>,
  selectedNodeIds: string[],
  sourceMap: ExpandedSourceMapEntry[] = [],
  activateSelection = false
): DecisionPathPanelState {
  let effectiveVariants = scenarioForVariants(inputs, variants);
  const selectedIds = [...new Set(selectedNodeIds)];
  let selectionIssue: DecisionPathPanelState['selectionIssue'];
  let selectionScenarios: Record<string, unknown>[] | undefined;
  let selectionSearchTruncated = false;

  if (activateSelection && selectedIds.length > 0) {
    const domains = inputs.map((input) => {
      const current = effectiveVariants[input.key] ?? [];
      const values = uniqueScenarioValues([
        ...current,
        ...input.candidates,
        ...(input.defaultValue === undefined ? [] : [input.defaultValue]),
      ]);
      return {
        key: input.key,
        values: values.length ? values : [unsetScenarioValue],
      };
    });
    const total = domains.reduce((count, domain) => count * domain.values.length, 1);
    const individuallyReachable = new Set<string>();
    let unresolvedFound = false;
    let attempts = 0;
    const matchedScenarios: Record<string, unknown>[] = [];

    const visit = (index: number, scenario: Record<string, unknown>): void => {
      if (attempts >= maxSelectionAttempts ||
        matchedScenarios.length >= maxDisplayedScenarios ||
        (selectedIds.length === 1 && matchedScenarios.length > 0)) {
        return;
      }
      if (index === domains.length) {
        attempts++;
        const result = generateDecisionPaths(content, scenario, sourceMap);
        unresolvedFound ||= result.unresolvedConditions.length > 0;
        const activeNodes = traversedNodes(result);
        for (const selectedId of selectedIds) {
          if (activeNodes.has(selectedId)) {
            individuallyReachable.add(selectedId);
          }
        }
        if (selectedIds.some((selectedId) => activeNodes.has(selectedId))) {
          matchedScenarios.push({ ...scenario });
        }
        return;
      }
      const domain = domains[index];
      for (const value of domain.values) {
        const nextScenario = { ...scenario };
        if (value !== unsetScenarioValue) {
          nextScenario[domain.key] = value;
        }
        visit(index + 1, nextScenario);
        if (attempts >= maxSelectionAttempts ||
          matchedScenarios.length >= maxDisplayedScenarios ||
          (selectedIds.length === 1 && matchedScenarios.length > 0)) {
          break;
        }
      }
    };
    visit(0, {});

    selectionScenarios = matchedScenarios.length ? matchedScenarios : undefined;
    selectionSearchTruncated = total > attempts &&
      (attempts >= maxSelectionAttempts || matchedScenarios.length >= maxDisplayedScenarios);
    if (matchedScenarios.length > 0) {
      effectiveVariants = Object.fromEntries(inputs.map((input) => [
        input.key,
        uniqueScenarioValues(matchedScenarios
          .filter((scenario) => Object.hasOwn(scenario, input.key))
          .map((scenario) => scenario[input.key])),
      ]));
    }

    const missingSelection = selectedIds.some((selectedId) =>
      !individuallyReachable.has(selectedId)
    );
    if (missingSelection &&
      (unresolvedFound || selectionSearchTruncated || total > maxSelectionAttempts)) {
      selectionIssue = {
        severity: 'warning',
        message: 'Could not find parameter alternatives for every selected block because some conditions are unresolved or the search limit was reached.',
      };
    } else if (missingSelection) {
      selectionIssue = {
        severity: 'error',
        message: 'No available parameter alternative activates every selected block.',
      };
    }
  }

  const expanded = expandScenarioVariants(inputs, effectiveVariants, maxDisplayedScenarios);
  const scenarios = selectionScenarios ?? expanded.scenarios;
  const coverage = createCoverageResult(content, scenarios, sourceMap);
  const result = coverage.result;
  if (!activateSelection && selectedIds.length > 0) {
    const activeByScenario = coverage.activeByScenario;
    const everyBlockCovered = selectedIds.every((selectedId) =>
      activeByScenario.some((active) => active.has(selectedId))
    );
    if (!everyBlockCovered) {
      selectionIssue = {
        severity: 'warning',
        message: 'The current parameter alternatives do not cover every selected block.',
      };
    }
  }

  return {
    result,
    variants: effectiveVariants,
    selectedNodeIds: selectedIds,
    selectionIssue,
    coverageWarning: selectionSearchTruncated
      ? `Showing up to ${maxDisplayedScenarios} parameter alternatives for selected blocks.`
      : expanded.truncated
        ? `Showing paths for the first ${maxDisplayedScenarios} parameter combinations only.`
        : undefined,
  };
}
