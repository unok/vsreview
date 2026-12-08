import { comparisonKey } from '../core/comparisons';
import { PromiseCache } from '../core/collections';
import type { ChangedFile, Commit, Worktree } from '../core/gitParsing';
import { realpath } from 'node:fs/promises';
import * as vscode from 'vscode';
import { GitClient, isNotRepository, type GitFactory } from '../git/client';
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
  private pendingDiscovery: Promise<void> | undefined;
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
        for (const entry of result.value) {
          if (!candidates.has(entry.path)) {
            candidates.set(entry.path, entry);
          }
        }
      }
    }
    return [...candidates.values()];
  }
  async rememberWorktree(path: string, isCurrent: () => boolean = () => true): Promise<string | undefined> {
    while (isCurrent()) {
      // フォルダ変更中は、変更前の一覧元で外部ルートを許可しない。
      if (this.pendingDiscovery) {
        await this.pendingDiscovery;
        continue;
      }
      const generation = this.discoveryGeneration;
      const root = await realpath(path).catch(() => undefined);
      const commonDir = root ? await this.validateWorktree(root, await this.listWorktrees(this.roots)) : undefined;
      if (!isCurrent()) {
        return undefined;
      }
      if (generation !== this.discoveryGeneration) {
        continue;
      }
      if (!root || !commonDir) {
        throw new Error('選択した worktree を確認できませんでした');
      }
      this.externalRoots.set(root, commonDir);
      return root;
    }
    return undefined;
  }
  discover(folders: readonly vscode.WorkspaceFolder[] = vscode.workspace.workspaceFolders ?? []): Promise<void> {
    const generation = ++this.discoveryGeneration;
    this.pendingDiscovery = this.discoverRoots(folders, generation).finally(() => {
      if (generation === this.discoveryGeneration) {
        this.pendingDiscovery = undefined;
      }
    });
    return this.pendingDiscovery;
  }
  private async discoverRoots(folders: readonly vscode.WorkspaceFolder[], generation: number): Promise<void> {
    const results = await Promise.allSettled(
      folders.filter((folder) => folder.uri.scheme === 'file').map((folder) => GitClient.resolve(folder.uri.fsPath)),
    );
    if (generation !== this.discoveryGeneration) {
      return;
    }
    const roots: string[] = [];
    for (const result of results) {
      if (result.status === 'fulfilled') {
        roots.push(result.value.root);
      } else if (!isNotRepository(result.reason)) {
        showError(result.reason);
      }
    }
    const workspaceRoots = new Set(roots);
    const externalRoots = await this.revalidateWorktrees(workspaceRoots);
    if (generation === this.discoveryGeneration) {
      this.roots = workspaceRoots;
      this.externalRoots = externalRoots;
    }
  }
  private async revalidateWorktrees(roots: ReadonlySet<string>): Promise<Map<string, string>> {
    // 外部ルートは、ワークスペースに同じ Git リポジトリの一覧元があって初めて参照できる。
    const externalRoots = [...this.externalRoots].filter(([root]) => !roots.has(root));
    if (!roots.size || !externalRoots.length) {
      return new Map();
    }
    const listings = await this.listWorktrees(roots);
    const checked = await Promise.all(
      externalRoots.map(async ([root, previousCommonDir]) => {
        const commonDir = await this.validateWorktree(root, listings, previousCommonDir);
        return commonDir ? ([[root, commonDir]] as const) : [];
      }),
    );
    return new Map(checked.flat());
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
              const path = await realpath(entry.path).catch(() => undefined);
              return path && !roots.has(path) ? { ...entry, path } : undefined;
            }),
        );
        return entries.filter((entry) => entry !== undefined);
      }),
    );
    return sources.map((source, index) => ({ source, result: results[index]! }));
  }
  private async validateWorktree(
    root: string,
    listings: readonly WorktreeListing[],
    previousCommonDir?: string,
  ): Promise<string | undefined> {
    const matching = listings.filter(
      ({ result }) => result.status === 'fulfilled' && result.value.some(({ path }) => path === root),
    );
    if (!matching.length && (!previousCommonDir || listings.every(({ result }) => result.status === 'fulfilled'))) {
      return undefined;
    }
    // 同じパスが別の場所を指すようになっていれば、以前に選んだ worktree として扱えない。
    if ((await realpath(root).catch(() => undefined)) !== root) {
      return undefined;
    }
    const resolved = await GitClient.resolve(root).catch(() => undefined);
    if (resolved?.root !== root) {
      return undefined;
    }
    // パスの掲載だけでは、同じ場所に作られた別リポジトリの worktree を除外できない。
    const commonDir = await worktreeCommonDir(resolved);
    if (!commonDir || (previousCommonDir && previousCommonDir !== commonDir)) {
      return undefined;
    }
    if (matching.length) {
      const commonDirs = await Promise.all(matching.map(({ source }) => worktreeCommonDir(this.factory(source))));
      return commonDirs.includes(commonDir) ? commonDir : undefined;
    }
    // 一時的な一覧取得の失敗で既知性を失わないよう、実体を確認できた同じリポジトリで一覧が全滅した場合だけ残す。
    const commonDirs = await Promise.all(listings.map(({ source }) => worktreeCommonDir(this.factory(source))));
    const sameRepository = listings.filter((_, index) => commonDirs[index] === commonDir);
    return sameRepository.length && sameRepository.every(({ result }) => result.status === 'rejected')
      ? commonDir
      : undefined;
  }
}

interface WorktreeListing {
  source: string;
  result: PromiseSettledResult<Worktree[]>;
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
