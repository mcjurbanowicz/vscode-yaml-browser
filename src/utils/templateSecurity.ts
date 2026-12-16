import * as path from 'path';
import * as fs from 'fs';

export function isPathWithin(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function resolveExistingCanonicalPath(candidatePath: string): string {
  let current = path.resolve(candidatePath);
  const suffix: string[] = [];

  while (true) {
    try {
      return path.join(fs.realpathSync.native(current), ...suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw error;
      }
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

export function assertWorkspacePath(filePath: string, workspaceRoot: string): void {
  const canonicalRoot = resolveExistingCanonicalPath(workspaceRoot);
  const canonicalCandidate = resolveExistingCanonicalPath(filePath);
  if (!isPathWithin(canonicalRoot, canonicalCandidate)) {
    throw new Error(`Template path escapes the workspace: ${filePath}`);
  }
}

export function resolveTemplatePath(
  templatePath: string,
  sourceFile: string,
  workspaceRoot: string
): string {
  const root = path.resolve(workspaceRoot);
  const source = path.resolve(sourceFile);

  let resolved: string;
  if (templatePath.startsWith('/') || templatePath.startsWith('\\')) {
    resolved = path.resolve(root, templatePath.replace(/^[/\\]+/, ''));
  } else if (path.isAbsolute(templatePath)) {
    resolved = path.normalize(templatePath);
  } else {
    resolved = path.resolve(path.dirname(source), templatePath);
  }

  if (!isPathWithin(root, resolved)) {
    throw new Error(`Template path escapes the workspace: ${templatePath}`);
  }
  assertWorkspacePath(resolved, root);
  return resolved;
}

export function matchesGlob(value: string, pattern: string): boolean {
  const normalizedValue = value.replace(/\\/g, '/');
  const normalizedPattern = pattern.replace(/\\/g, '/');

  const parts = normalizedPattern.split('/');
  const valueParts = normalizedValue.split('/');
  const memo = new Map<string, boolean>();

  function match(patternIndex: number, valueIndex: number): boolean {
    const key = `${patternIndex}:${valueIndex}`;
    if (memo.has(key)) {
      return memo.get(key)!;
    }
    if (patternIndex === parts.length) {
      const result = valueIndex === valueParts.length;
      memo.set(key, result);
      return result;
    }

    const part = parts[patternIndex];
    if (part === '**') {
      for (let next = valueIndex; next <= valueParts.length; next++) {
        if (match(patternIndex + 1, next)) {
          memo.set(key, true);
          return true;
        }
      }
      memo.set(key, false);
      return false;
    }

    if (valueIndex >= valueParts.length) {
      memo.set(key, false);
      return false;
    }

    if (matchText(valueParts[valueIndex], part)) {
      const result = match(patternIndex + 1, valueIndex + 1);
      memo.set(key, result);
      return result;
    }
    memo.set(key, false);
    return false;
  }

  return match(0, 0);
}

function matchText(value: string, pattern: string): boolean {
  const memo = new Map<string, boolean>();
  function match(patternIndex: number, valueIndex: number): boolean {
    const key = `${patternIndex}:${valueIndex}`;
    if (memo.has(key)) {
      return memo.get(key)!;
    }
    if (patternIndex === pattern.length) {
      const result = valueIndex === value.length;
      memo.set(key, result);
      return result;
    }
    if (pattern[patternIndex] === '*') {
      const result = match(patternIndex + 1, valueIndex) ||
        (valueIndex < value.length && match(patternIndex, valueIndex + 1));
      memo.set(key, result);
      return result;
    }
    const result = valueIndex < value.length &&
      (pattern[patternIndex] === '?' || pattern[patternIndex] === value[valueIndex]) &&
      match(patternIndex + 1, valueIndex + 1);
    memo.set(key, result);
    return result;
  }
  return match(0, 0);
}
