import { describe, expect, it } from 'vitest';
import { join, normalize } from 'node:path';
import { realpath, rm, writeFile } from 'node:fs/promises';
import { GitClient, runGit } from '../src/git/client';
import { repository, temporaryDirectory } from './fixtures';
import { commitAll, gitAsAuthor } from './gitFixtures';

const worktreeFlags = { detached: false, bare: false, locked: false, prunable: false };

async function worktreesWithRealPaths(git: GitClient) {
  return Promise.all(
    (await git.worktrees()).map(async (worktree) => ({ ...worktree, path: await realpath(worktree.path) })),
  );
}

describe('gitDirectories', () => {
  it('本体と linked worktree の HEAD・ブランチ・パスを一覧で返す', async () => {
    const { directory, git } = await repository();
    await writeFile(join(directory, 'file'), 'one');
    await commitAll(directory, 'one');
    const head = await git.head();
    const main = {
      ...worktreeFlags,
      path: await realpath(git.root),
      head,
      branch: 'main',
    };
    expect(await worktreesWithRealPaths(git)).toStrictEqual([main]);

    const worktree = join(await temporaryDirectory(), 'worktree 日本 space');
    await runGit(directory, ['worktree', 'add', '-b', 'agent/fix', worktree]);
    try {
      const linked = await GitClient.resolve(worktree);
      await writeFile(join(linked.root, 'file'), 'two');
      await commitAll(linked.root, 'two');
      const linkedHead = await linked.head();
      expect(linkedHead).toBeDefined();
      expect(linkedHead).not.toBe(head);
      const expected = [main, { ...main, path: await realpath(linked.root), head: linkedHead, branch: 'agent/fix' }];
      expect(await worktreesWithRealPaths(git)).toStrictEqual(expected);
      expect(await worktreesWithRealPaths(linked)).toStrictEqual(expected);
    } finally {
      await runGit(directory, ['worktree', 'remove', '--force', worktree]);
    }
  });
  it('改行を含む理由でロックした worktree を 1 件として読む', async () => {
    const { directory, git } = await repository();
    await gitAsAuthor(directory, ['commit', '--allow-empty', '-m', 'one']);
    const worktree = join(await temporaryDirectory(), 'locked');
    await runGit(directory, ['worktree', 'add', '--detach', worktree, 'HEAD']);
    try {
      await runGit(directory, ['worktree', 'lock', '--reason', '外付け\nディスク', worktree]);
      const worktrees = await worktreesWithRealPaths(git);
      expect(worktrees.map(({ path, locked }) => ({ path, locked }))).toStrictEqual([
        { path: await realpath(git.root), locked: false },
        { path: await realpath(worktree), locked: true },
      ]);
    } finally {
      await runGit(directory, ['worktree', 'remove', '--force', '--force', worktree]);
    }
  });
  it('フォルダを消した linked worktree を削除候補として読む', async () => {
    const { directory, git } = await repository();
    await gitAsAuthor(directory, ['commit', '--allow-empty', '-m', 'one']);
    const head = await git.head();
    const worktree = join(await realpath(await temporaryDirectory()), 'missing');
    await runGit(directory, ['worktree', 'add', '--detach', worktree, 'HEAD']);
    try {
      const linkedPath = await realpath(worktree);
      await rm(worktree, { recursive: true });
      const worktrees = await Promise.all(
        (await git.worktrees()).map(async (entry, index) => ({
          ...entry,
          path: index === 0 ? await realpath(entry.path) : normalize(entry.path),
        })),
      );
      expect(worktrees).toStrictEqual([
        { ...worktreeFlags, path: await realpath(git.root), head, branch: 'main' },
        { ...worktreeFlags, path: linkedPath, head, detached: true, prunable: true },
      ]);
    } finally {
      await runGit(directory, ['worktree', 'remove', '--force', worktree]);
    }
  });
  it('bare リポジトリを 1 件として読む', async () => {
    const directory = await temporaryDirectory();
    await runGit(directory, ['init', '--bare']);
    const git = new GitClient(directory);
    expect(await worktreesWithRealPaths(git)).toStrictEqual([
      { ...worktreeFlags, path: await realpath(directory), bare: true },
    ]);
  });
  it('コミット前の本体はブランチを返す', async () => {
    const { git } = await repository();
    expect(await worktreesWithRealPaths(git)).toStrictEqual([
      { ...worktreeFlags, path: await realpath(git.root), branch: 'main' },
    ]);
  });
  it('Git の一覧取得に失敗したらエラーを返す', async () => {
    const missing = new GitClient(await temporaryDirectory());
    await expect(missing.worktrees()).rejects.toThrow('not a git repository');
  });
  it('通常リポジトリ・linked worktree・detached HEADの管理先を解決する', async () => {
    const { directory, git } = await repository();
    await writeFile(join(directory, 'file'), 'one');
    await commitAll(directory, 'one');
    const dirs = await git.directories();
    expect(dirs).toEqual({ gitDir: join(directory, '.git'), commonDir: join(directory, '.git') });
    const worktree = join(await temporaryDirectory(), 'worktree 日本 space');
    await runGit(directory, ['worktree', 'add', '--detach', worktree, 'HEAD']);
    try {
      const linked = await GitClient.resolve(worktree);
      const linkedDirs = await linked.directories();
      expect(linkedDirs.commonDir).toBe(dirs.commonDir);
      expect(linkedDirs.gitDir.startsWith(join(dirs.commonDir, 'worktrees') + '/')).toBe(true);
      const head = await git.head();
      expect(await linked.head()).toBe(head);
      expect(await linked.branch()).toEqual({ head });
      expect(await worktreesWithRealPaths(git)).toStrictEqual([
        { ...worktreeFlags, path: await realpath(git.root), head, branch: 'main' },
        { ...worktreeFlags, path: await realpath(linked.root), head, detached: true },
      ]);
    } finally {
      await runGit(directory, ['worktree', 'remove', '--force', worktree]);
    }
  });
  it('未作成リポジトリでも解決し、管理外ならGitエラーを返す', async () => {
    const { git, directory } = await repository();
    expect((await git.directories()).gitDir).toBe(join(directory, '.git'));
    const missing = new GitClient(await temporaryDirectory());
    await expect(missing.directories()).rejects.toThrow('not a git repository');
  });
});
