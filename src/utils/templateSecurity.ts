import * as path from 'path';

export function isPathWithin(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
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
  return resolved;
}

export function matchesGlob(value: string, pattern: string): boolean {
  const normalizedValue = value.replace(/\\/g, '/');
  const normalizedPattern = pattern.replace(/\\/g, '/');

  const parts = normalizedPattern.split('/');
  const valueParts = normalizedValue.split('/');

  function match(patternIndex: number, valueIndex: number): boolean {
    if (patternIndex === parts.length) {
      return valueIndex === valueParts.length;
    }

    const part = parts[patternIndex];
    if (part === '**') {
      for (let next = valueIndex; next <= valueParts.length; next++) {
        if (match(patternIndex + 1, next)) {
          return true;
        }
      }
      return false;
    }

    if (valueIndex >= valueParts.length) {
      return false;
    }

    if (matchText(valueParts[valueIndex], part)) {
      return match(patternIndex + 1, valueIndex + 1);
    }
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
