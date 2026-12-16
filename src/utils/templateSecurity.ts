import * as path from 'path';
import * as fs from 'fs';
import * as fsPromises from 'fs/promises';

const MAX_GLOB_DEPTH = 50;

export function isPathWithin(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export function resolveExistingCanonicalPath(candidatePath: string): string {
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

export async function resolveExistingCanonicalPathAsync(
  candidatePath: string
): Promise<string> {
  let current = path.resolve(candidatePath);
  const suffix: string[] = [];

  while (true) {
    try {
      return path.join(await fsPromises.realpath(current), ...suffix);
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

export async function assertWorkspacePathAsync(
  filePath: string,
  workspaceRoot: string
): Promise<void> {
  const canonicalRoot = await resolveExistingCanonicalPathAsync(workspaceRoot);
  const canonicalCandidate = await resolveExistingCanonicalPathAsync(filePath);
  if (!isPathWithin(canonicalRoot, canonicalCandidate)) {
    throw new Error(`Template path escapes the workspace: ${filePath}`);
  }
}

export function resolveTemplatePath(
  templatePath: string,
  sourceFile: string,
  workspaceRoot: string
): string {
  const { root, resolved } = resolveTemplatePathLexically(
    templatePath,
    sourceFile,
    workspaceRoot
  );
  assertWorkspacePath(resolved, root);
  return resolved;
}

export async function resolveTemplatePathAsync(
  templatePath: string,
  sourceFile: string,
  workspaceRoot: string
): Promise<string> {
  const { root, resolved } = resolveTemplatePathLexically(
    templatePath,
    sourceFile,
    workspaceRoot
  );
  const canonicalRoot = await resolveExistingCanonicalPathAsync(root);
  const canonicalCandidate = await resolveExistingCanonicalPathAsync(resolved);
  if (!isPathWithin(canonicalRoot, canonicalCandidate)) {
    throw new Error(`Template path escapes the workspace: ${templatePath}`);
  }
  return resolved;
}

function resolveTemplatePathLexically(
  templatePath: string,
  sourceFile: string,
  workspaceRoot: string
): { root: string; resolved: string } {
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
  return { root, resolved };
}

export function matchesGlob(value: string, pattern: string): boolean {
  const normalizedValue = value.replace(/\\/g, '/');
  const normalizedPattern = pattern.replace(/\\/g, '/');

  const parts = normalizedPattern.split('/');
  const valueParts = normalizedValue.split('/');
  if (parts.length > MAX_GLOB_DEPTH || valueParts.length > MAX_GLOB_DEPTH) {
    return false;
  }

  let matches = new Array<boolean>(valueParts.length + 1).fill(false);
  matches[0] = true;

  for (const part of parts) {
    const nextMatches = new Array<boolean>(valueParts.length + 1).fill(false);
    if (part === '**') {
      nextMatches[0] = matches[0];
      for (let valueIndex = 1; valueIndex <= valueParts.length; valueIndex++) {
        nextMatches[valueIndex] =
          matches[valueIndex] || nextMatches[valueIndex - 1];
      }
    } else {
      for (let valueIndex = 1; valueIndex <= valueParts.length; valueIndex++) {
        nextMatches[valueIndex] =
          matches[valueIndex - 1] &&
          matchText(valueParts[valueIndex - 1], part);
      }
    }
    matches = nextMatches;
  }

  return matches[valueParts.length];
}

function matchText(value: string, pattern: string): boolean {
  let matches = new Array<boolean>(value.length + 1).fill(false);
  matches[0] = true;

  for (let patternIndex = 0; patternIndex < pattern.length; patternIndex++) {
    const character = pattern[patternIndex];
    const nextMatches = new Array<boolean>(value.length + 1).fill(false);
    if (character === '*') {
      nextMatches[0] = matches[0];
      for (let valueIndex = 1; valueIndex <= value.length; valueIndex++) {
        nextMatches[valueIndex] =
          matches[valueIndex] || nextMatches[valueIndex - 1];
      }
    } else {
      for (let valueIndex = 1; valueIndex <= value.length; valueIndex++) {
        nextMatches[valueIndex] =
          matches[valueIndex - 1] &&
          (character === '?' || character === value[valueIndex - 1]);
      }
    }
    matches = nextMatches;
  }

  return matches[value.length];
}
