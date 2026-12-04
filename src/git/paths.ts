import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isRecord } from '../core/validation';
import { lstat, mkdir, realpath, writeFile, rm, readFile } from 'node:fs/promises';
import { isWithin } from '../core/paths';

export function notDirectoryError(path: string): Error {
  return new Error(`保存先がディレクトリではありません: ${path}`);
}

export async function directory(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  if (!(await existingDirectory(path))) {
    throw notDirectoryError(path);
  }
}

// 保存先を作らずに確かめる。なければ false、リンクなどディレクトリでなければ directory と同じ理由で失敗する。
export async function existingDirectory(path: string): Promise<boolean> {
  let stats;
  try {
    stats = await lstat(path);
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
  if (!stats.isDirectory()) {
    throw notDirectoryError(path);
  }
  return true;
}

export async function isRealFileWithin(root: string, path: string): Promise<boolean> {
  return isWithin(root, path) && isWithin(await realpath(root), await realpath(path));
}

export function isUnreachablePathError(error: unknown): boolean {
  return isRecord(error) && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(String(error.code));
}

export function isUnavailablePathError(error: unknown): boolean {
  return isUnreachablePathError(error) || (isRecord(error) && ['EINVAL', 'ENAMETOOLONG'].includes(String(error.code)));
}

export async function isRegularFileWithin(root: string, path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile() && (await isRealFileWithin(root, path));
  } catch (error) {
    if (isUnreachablePathError(error)) {
      return false;
    }
    throw error;
  }
}

async function filesystemAliases(
  directory: string,
  spelling: string,
  alias: string,
  check?: () => Promise<void>,
): Promise<boolean> {
  const path = join(directory, spelling);
  if (check) {
    await check();
  }
  await writeFile(path, '', { flag: 'wx' });
  try {
    if (check) {
      await check();
    }
    try {
      await lstat(join(directory, alias));
      return true;
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') {
        return false;
      }
      throw error;
    }
  } finally {
    await rm(path, { force: true });
  }
}
export async function isCaseInsensitiveFilesystem(directory: string, check?: () => Promise<void>): Promise<boolean> {
  const name = `.case-probe-${randomUUID()}`;
  return filesystemAliases(directory, name, name.toUpperCase(), check);
}
export function isNormalizationInsensitiveFilesystem(directory: string, check?: () => Promise<void>): Promise<boolean> {
  const name = `.normalization-probe-${randomUUID()}-é`;
  return filesystemAliases(directory, name, name.normalize('NFD'), check);
}

export function decodeText(content: Buffer): string {
  return content.toString('utf8').replace(/^\uFEFF/, '');
}

export async function matchesFileContent(root: string, path: string, expected: string): Promise<boolean> {
  try {
    return (await isRegularFileWithin(root, path)) && decodeText(await readFile(path)) === expected;
  } catch (error) {
    if (isUnreachablePathError(error)) {
      return false;
    }
    throw error;
  }
}
