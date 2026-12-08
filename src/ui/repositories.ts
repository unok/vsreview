import { comparisonKey } from '../core/comparisons';
import { PromiseCache } from '../core/collections';
import type { ChangedFile, Commit, Worktree } from '../core/gitParsing';
import { realpath } from 'node:fs/promises';
import * as vscode from 'vscode';
import { GitClient, GitError, isNotRepository, type GitFactory } from '../git/client';
import { isRecord } from '../core/validation';
import { showError } from './common';
export const CHANGED_FILES_CACHE_LIMIT = 32;
export class ChangedFiles {
  private readonly changedFiles = new PromiseCache<ChangedFile[]>(CHANGED_FILES_CACHE_LIMIT);
  constructor(private readonly access: RepositoryAccess) {}
  get(repo: string, commit: Commit): Promise<ChangedFile[]> {
    this.access.assertKnown(repo);
    return this.changedFiles.get(comparisonKey({ repo, commit, parent: commit.parents[0] ?? '' }), () =>
      this.access.client(repo).files(commit),
    );
  }
}
export class RepositoryAccess {
  private discoveryGeneration = 0;
  private pendingDiscovery: Promise<RepositoryDiscovery | undefined> | undefined;
  private selectionGeneration = 0;
  private roots = new Set<string>();
  private externalRoots = new Map<string, string>();
  constructor(private readonly factory: GitFactory) {}
  isKnown(repo: string): boolean {
    return this.roots.has(repo) || this.externalRoots.has(repo);
  }
  all(): readonly string[] {
    return [...this.roots, ...this.externalRoots.keys()];
  }
  workspaceRoots(): readonly string[] {
    return [...this.roots];
  }
  hasExternalRoots(): boolean {
    return this.externalRoots.size > 0;
  }
  assertKnown(repo: string): void {
    if (!this.isKnown(repo)) {
      throw new Error('ワークスペース外の未選択のリポジトリは参照できません');
    }
  }
  client(repo: string): GitClient {
    this.assertKnown(repo);
    return this.factory(repo);
  }
  beginSelection(): () => boolean {
    const generation = ++this.selectionGeneration;
    return () => generation === this.selectionGeneration;
  }
  async worktreeCandidates(isCurrent: () => boolean = () => true): Promise<Worktree[]> {
    const listings = await this.listWorktrees(this.roots);
    const candidates = new Map<string, Worktree>();
    if (!isCurrent()) {
      return [];
    }
    for (const { result } of listings) {
      if (result.status === 'rejected') {
        showError(result.reason);
      } else {
        for (const entry of result.value.entries) {
          if (!candidates.has(entry.path)) {
            candidates.set(entry.path, entry);
          }
        }
      }
    }
    return [...candidates.values()];
  }
  async rememberWorktree(path: string, isCurrent: () => boolean = () => true): Promise<string | undefined> {
    const result = await this.admitWorktree(path, { isCurrent });
    if (isCurrent() && !result?.root) {
      throw new Error('選択した worktree を確認できませんでした');
    }
    return result?.root;
  }
  async admitWorktree(
    path: string,
    {
      isCurrent = () => true,
      incompleteSources = false,
    }: { isCurrent?: () => boolean; incompleteSources?: boolean } = {},
  ): Promise<{ root?: string; unverified?: boolean } | undefined> {
    while (isCurrent()) {
      // フォルダ変更中は、変更前の一覧元で外部ルートを許可しない。
      if (this.pendingDiscovery) {
        await this.pendingDiscovery;
        continue;
      }
      const generation = this.discoveryGeneration;
      const canonical = await worktreePath(path);
      const root = canonical.path;
      const listings = root && !this.roots.has(root) ? await this.listWorktrees(this.roots) : [];
      const validation = root ? await this.validateWorktree(root, listings, incompleteSources) : canonical;
      if (!isCurrent()) {
        return undefined;
      }
      if (generation !== this.discoveryGeneration) {
        continue;
      }
      if (!root) {
        return canonical;
      }
      if (!('commonDir' in validation)) {
        return validation;
      }
      this.externalRoots.set(root, validation.commonDir);
      return { root };
    }
    return undefined;
  }
  discover(
    folders: readonly vscode.WorkspaceFolder[] = vscode.workspace.workspaceFolders ?? [],
  ): Promise<RepositoryDiscovery | undefined> {
    const generation = ++this.discoveryGeneration;
    this.pendingDiscovery = this.discoverRoots(folders, generation).finally(() => {
      if (generation === this.discoveryGeneration) {
        this.pendingDiscovery = undefined;
      }
    });
    return this.pendingDiscovery;
  }
  private async discoverRoots(
    folders: readonly vscode.WorkspaceFolder[],
    generation: number,
  ): Promise<RepositoryDiscovery | undefined> {
    const results = await Promise.allSettled(
      folders.filter((folder) => folder.uri.scheme === 'file').map((folder) => GitClient.resolve(folder.uri.fsPath)),
    );
    if (generation !== this.discoveryGeneration) {
      return;
    }
    const roots: string[] = [];
    let incompleteSources = false;
    for (const result of results) {
      if (result.status === 'fulfilled') {
        roots.push(result.value.root);
      } else {
        // 一時的な失敗では不掲載を確定できないため、一覧元の欠落を記録して保存値を残す。
        incompleteSources ||= !isMissingWorktree(result.reason);
        // Git リポジトリでないフォルダもワークスペースに含められるため、従来どおり通知の対象から外す。
        if (!isNotRepository(result.reason)) {
          showError(result.reason);
        }
      }
    }
    const workspaceRoots = new Set(roots);
    const { externalRoots, invalidWorktrees } = await this.revalidateWorktrees(workspaceRoots, incompleteSources);
    if (generation === this.discoveryGeneration) {
      this.roots = workspaceRoots;
      this.externalRoots = externalRoots;
      return { incompleteSources, invalidWorktrees };
    }
    return undefined;
  }
  private async revalidateWorktrees(
    roots: ReadonlySet<string>,
    incompleteSources: boolean,
  ): Promise<{ externalRoots: Map<string, string>; invalidWorktrees: ReadonlySet<string> }> {
    // 外部ルートは、ワークスペースに同じ Git リポジトリの一覧元があって初めて参照できる。
    const externalRoots = [...this.externalRoots].filter(([root]) => !roots.has(root));
    const listings = roots.size && externalRoots.length ? await this.listWorktrees(roots) : [];
    const checked = await Promise.all(
      externalRoots.map(async ([root, previousCommonDir]) => {
        const validation = await this.validateWorktree(root, listings, incompleteSources, previousCommonDir);
        return { root, validation };
      }),
    );
    const known = new Map<string, string>();
    const invalidWorktrees = new Set<string>();
    for (const { root, validation } of checked) {
      if ('commonDir' in validation) {
        known.set(root, validation.commonDir);
      } else if (!validation.unverified) {
        invalidWorktrees.add(root);
      }
    }
    return { externalRoots: known, invalidWorktrees };
  }
  private async listWorktrees(roots: ReadonlySet<string>): Promise<WorktreeListing[]> {
    const sources = [...roots];
    const results = await Promise.allSettled(
      sources.map(async (source) => {
        const worktrees = await this.factory(source).worktrees();
        const entries = await Promise.all(
          worktrees
            .filter(({ bare, prunable }) => !bare && !prunable)
            .map(async (entry) => {
              // 別名のパスで同じ worktree を候補に重ねない。
              const { path, unverified } = await worktreePath(entry.path);
              return { entry: path && !roots.has(path) ? { ...entry, path } : undefined, unverified };
            }),
        );
        return {
          entries: entries.flatMap(({ entry }) => (entry ? [entry] : [])),
          incomplete: entries.some(({ unverified }) => unverified),
        };
      }),
    );
    return sources.map((source, index) => ({ source, result: results[index]! }));
  }
  private async validateWorktree(
    root: string,
    listings: readonly WorktreeListing[],
    incompleteSources: boolean,
    previousCommonDir?: string,
  ): Promise<{ commonDir: string } | { unverified?: boolean }> {
    const matching = listings.filter(
      ({ result }) => result.status === 'fulfilled' && result.value.entries.some(({ path }) => path === root),
    );
    // 一覧元の検出・一覧取得・実体確認に失敗した場合は、不掲載を確定できない。
    const incomplete =
      incompleteSources || listings.some(({ result }) => result.status === 'rejected' || result.value.incomplete);
    if (!matching.length && (!previousCommonDir || listings.every(({ result }) => result.status === 'fulfilled'))) {
      return { unverified: incomplete };
    }
    // 同じパスが別の場所を指すようになっていれば、以前に選んだ worktree として扱えない。
    const canonical = await worktreePath(root);
    if (canonical.path !== root) {
      return canonical;
    }
    const resolved = await GitClient.resolve(root).then(
      (git) => ({ git }),
      (error: unknown) => ({ unverified: !isMissingWorktree(error) }),
    );
    if (!('git' in resolved)) {
      return resolved;
    }
    if (resolved.git.root !== root) {
      return {};
    }
    // パスの掲載だけでは、同じ場所に作られた別リポジトリの worktree を除外できない。
    const commonDir = await worktreeCommonDir(resolved.git);
    if (!commonDir) {
      return { unverified: true };
    }
    if (previousCommonDir && previousCommonDir !== commonDir) {
      return {};
    }
    const listingsToCheck = matching.length ? matching : listings;
    const commonDirs = await Promise.all(listingsToCheck.map(({ source }) => worktreeCommonDir(this.factory(source))));
    const sameRepository = listingsToCheck.filter((_, index) => commonDirs[index] === commonDir);
    // 共通ディレクトリから以前と同じリポジトリだと確かめられれば、
    // 一時的な一覧取得の失敗で開いている差分が使えなくなるのを避ける。
    return sameRepository.length &&
      (matching.length || sameRepository.every(({ result }) => result.status === 'rejected'))
      ? { commonDir }
      : { unverified: incomplete || commonDirs.includes(undefined) };
  }
}

interface RepositoryDiscovery {
  incompleteSources: boolean;
  invalidWorktrees: ReadonlySet<string>;
}

interface WorktreeListing {
  source: string;
  result: PromiseSettledResult<{ entries: Worktree[]; incomplete: boolean }>;
}

async function worktreePath(path: string): Promise<{ path?: string; unverified?: boolean }> {
  try {
    return { path: await realpath(path) };
  } catch (error) {
    return { unverified: !isMissingPath(error) };
  }
}

function isMissingPath(error: unknown): boolean {
  return isRecord(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function isMissingWorktree(error: unknown): boolean {
  if (isMissingPath(error)) {
    return true;
  }
  // Git の cannot change to には権限不足も含まれる。消失を示す理由だけを採る。
  return (
    error instanceof GitError &&
    isNotRepository(error) &&
    (!error.stderr.includes('cannot change to') ||
      /: (No such file or directory|Not a directory)\s*$/.test(error.stderr))
  );
}

async function worktreeCommonDir(git: GitClient): Promise<string | undefined> {
  // Git の管理ディレクトリもリンクを経由できるため、同じ実体かどうかを比べる。
  return git
    .directories()
    .then(({ commonDir }) => realpath(commonDir))
    .catch(() => undefined);
}

// 展開要求後の rebase/GC やリポジトリ削除は通知せず、到達確認自体の失敗では元のエラーを通知する。
export async function showRepositoryError(
  access: RepositoryAccess,
  repo: string,
  hash: string,
  error: unknown,
): Promise<void> {
  if (
    access.isKnown(repo) &&
    (await access
      .client(repo)
      .isReachable(hash)
      .catch(() => true))
  ) {
    showError(error);
  }
}
