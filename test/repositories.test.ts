import type * as vscode from 'vscode';
import { workspaceFolder, repository, accessFor, temporaryDirectory, deferred } from './fixtures';
import { describe, expect, it, vi } from 'vitest';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RepositoryAccess, showRepositoryError } from '../src/ui/repositories';
import { GitClient, GitError, isNotRepository, runGit } from '../src/git/client';
import { window, Uri } from './vscodeMock';
import { commitAll, gitAsAuthor } from './gitFixtures';

describe('repositories', () => {
  it('Git管理外は通知せず、サブフォルダは同じ正規ルートへまとめる', async () => {
    const { directory } = await repository();
    const nested = join(directory, 'nested');
    await mkdir(nested);
    const outside = await temporaryDirectory();
    const access = new RepositoryAccess((repo) => new GitClient(repo));
    const remote = {
      ...workspaceFolder(directory),
      uri: Uri.from({ scheme: 'vscode-remote', path: '/remote' }) as vscode.Uri,
    };
    await access.discover([...[directory, nested, outside].map(workspaceFolder), remote]);
    expect(access.all()).toEqual([directory]);
    expect(window.showErrorMessage).not.toHaveBeenCalled();
    await access.discover([workspaceFolder(join(directory, 'absent'))]);
    expect(window.showErrorMessage).not.toHaveBeenCalled();
    const bare = await temporaryDirectory();
    await runGit(bare, ['init', '--bare']);
    await access.discover([workspaceFolder(bare)]);
    expect(access.all()).toEqual([]);
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });
  it('不正な取得先を拒否し、Git管理外判定をgit層に閉じる', async () => {
    const { directory } = await repository();
    const access = await accessFor(directory);
    expect(() => access.client('/outside')).toThrow('ワークスペース外の未選択のリポジトリは参照できません');
    expect(isNotRepository(new GitError([], 'fatal: not a git repository', 128))).toBe(true);
    expect(isNotRepository(new GitError([], 'Permission denied', 128))).toBe(false);
    vi.stubEnv('LC_ALL', 'ja_JP.UTF-8');
    const outside = await temporaryDirectory();
    const error: unknown = await runGit(outside, ['rev-parse', '--show-toplevel']).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isNotRepository(error)).toBe(true);
    if (!(error instanceof GitError)) {
      throw new Error('GitError expected');
    }
    expect(error.stderr).toContain('not a git repository');
  });

  it('到達確認が失敗しても元の取得エラーを一度だけ通知する', async () => {
    const { directory, git } = await repository();
    const access = await accessFor(directory, () => git);
    vi.spyOn(git, 'isReachable').mockRejectedValue(new Error('reachability failed'));
    await showRepositoryError(access, directory, 'a'.repeat(40), new Error('original failure'));
    expect(window.showErrorMessage).toHaveBeenCalledExactlyOnceWith('VSReview: original failure');
  });

  it('古いdiscoverが新しい検出結果を上書きしない', async () => {
    const { directory } = await repository();
    const access = new RepositoryAccess((repo) => new GitClient(repo));
    const pending = access.discover([workspaceFolder(directory)]);
    await access.discover([]);
    await pending;
    expect(access.all()).toEqual([]);
  });

  it('一覧を正規化し、選ばれた外部 worktree だけを既知にする', async () => {
    const { directory, git } = await repository();
    await writeFile(join(directory, 'file'), 'one');
    await commitAll(directory, 'one');
    const temp = await temporaryDirectory();
    const linked = join(temp, 'linked');
    const alias = join(temp, 'alias');
    await runGit(directory, ['worktree', 'add', '--detach', linked]);
    try {
      await symlink(linked, alias, 'dir');
      const nested = join(linked, 'nested');
      await mkdir(nested);
      const outside = await repository();
      const worktrees = await git.worktrees();
      const [main, entry] = worktrees;
      const listing = vi
        .spyOn(GitClient.prototype, 'worktrees')
        .mockResolvedValue([
          main!,
          { ...entry!, path: temp, bare: true },
          { ...entry!, path: outside.directory, prunable: true },
          { ...entry!, path: join(temp, 'absent') },
          { ...entry!, path: alias, locked: true },
          entry!,
        ]);
      const access = await accessFor(directory);
      expect(await access.worktreeCandidates()).toEqual([expect.objectContaining({ path: linked, locked: true })]);
      expect(access.isKnown(linked)).toBe(false);
      expect(() => access.assertKnown(linked)).toThrow('ワークスペース外の未選択のリポジトリは参照できません');
      expect(() => access.client(linked)).toThrow('ワークスペース外の未選択のリポジトリは参照できません');
      listing.mockResolvedValue([main!, { ...entry!, path: nested }, { ...entry!, path: outside.directory }]);
      for (const path of [nested, outside.directory, directory, linked, '', join(temp, 'absent')]) {
        await expect(access.rememberWorktree(path)).rejects.toThrow('選択した worktree を確認できませんでした');
        expect(access.all()).toEqual([directory]);
      }

      listing.mockResolvedValue([main!, entry!]);
      await access.rememberWorktree(alias);
      expect(() => access.assertKnown(linked)).not.toThrow();
      expect(access.client(linked).root).toBe(linked);
      expect(access.all()).toEqual([directory, linked]);
      expect(access.workspaceRoots()).toEqual([directory]);

      const folder = workspaceFolder(directory);
      listing.mockRejectedValue(new Error('timed out'));
      await access.discover([folder]);
      expect(access.all()).toEqual([directory, linked]);
      listing.mockResolvedValue([]);
      await access.discover([folder]);
      expect(access.all()).toEqual([directory]);
      await expect(access.rememberWorktree(linked)).rejects.toThrow('選択した worktree を確認できませんでした');

      listing.mockResolvedValue([main!, entry!]);
      await access.rememberWorktree(linked);
      const delayed = deferred<typeof worktrees>();
      const started = deferred<void>();
      listing.mockImplementationOnce(() => {
        started.resolve();
        return delayed.promise;
      });
      const pending = access.discover([folder]);
      await started.promise;
      await access.discover([]);
      delayed.resolve(worktrees);
      await pending;
      expect(access.all()).toEqual([]);

      await access.discover([folder]);
      await access.rememberWorktree(linked);
      await access.discover([folder, workspaceFolder(alias, 1)]);
      expect(access.workspaceRoots()).toEqual([directory, linked]);
      expect(access.all()).toEqual([directory, linked]);
      expect(await access.worktreeCandidates()).toEqual([]);
    } finally {
      await runGit(directory, ['worktree', 'remove', '--force', linked]);
    }
  });

  it.each([
    ['一覧の取得だけが失敗したら残す', {}, true],
    ['別リポジトリの一覧だけが成功し、同じリポジトリの一覧は全て失敗したら残す', { additionalRoot: 'other' }, true],
    ['一覧の取得が失敗し、フォルダが消えていたら外す', { worktree: 'removed' }, false],
    ['一覧の取得が失敗し、同じパスが別リポジトリの worktree になっていたら外す', { worktree: 'replaced' }, false],
    ['一覧の取得に失敗し、一覧元の管理ディレクトリも読めなければ外す', { unreadableSource: true }, false],
    ['同じリポジトリの別の一覧元の一覧に載っていなければ外す', { additionalRoot: 'sibling' }, false],
    [
      '同じパスが別リポジトリの worktree になり、その一覧に載っていても外す',
      { worktree: 'replaced', additionalRoot: 'other' },
      false,
    ],
  ] as const)('再検出時の外部 worktree を検証する（%s）', async (_case, conditions, keepLinked) => {
    const { directory, git } = await repository();
    const { directory: other } = await repository();
    await gitAsAuthor(directory, ['commit', '--allow-empty', '-m', 'initial']);
    await gitAsAuthor(other, ['commit', '--allow-empty', '-m', 'initial']);
    const parent = await temporaryDirectory();
    const linked = join(parent, 'linked');
    const sibling = join(parent, 'sibling');
    await runGit(directory, ['worktree', 'add', '--detach', linked]);
    await runGit(directory, ['worktree', 'add', '--detach', sibling]);
    let owner: string | undefined = directory;
    try {
      const siblingGit = new GitClient(sibling);
      const clients = new Map([
        [directory, git],
        [sibling, siblingGit],
      ]);
      const access = await accessFor(directory, (root) => clients.get(root) ?? new GitClient(root));
      await access.rememberWorktree(linked);
      if ('worktree' in conditions) {
        await runGit(directory, ['worktree', 'remove', '--force', linked]);
        owner = undefined;
        if (conditions.worktree === 'replaced') {
          await runGit(other, ['worktree', 'add', '--detach', linked]);
          owner = other;
        }
      }
      vi.spyOn(git, 'worktrees').mockRejectedValue(new Error('timed out'));
      if ('unreadableSource' in conditions) {
        vi.spyOn(git, 'directories').mockRejectedValue(new Error('commonDir unavailable'));
      }
      const roots = [directory];
      const additionalRoot = 'additionalRoot' in conditions ? conditions.additionalRoot : undefined;
      if (additionalRoot === 'sibling') {
        vi.spyOn(siblingGit, 'worktrees').mockResolvedValue([]);
        roots.push(sibling);
      } else if (additionalRoot === 'other') {
        roots.push(other);
      }
      await access.discover(roots.map(workspaceFolder));
      expect(access.all()).toEqual(keepLinked ? [...roots, linked] : roots);
      expect(window.showErrorMessage).not.toHaveBeenCalled();
    } finally {
      if (owner) {
        await runGit(owner, ['worktree', 'remove', '--force', linked]);
      }
      await runGit(directory, ['worktree', 'remove', '--force', sibling]);
    }
  });

  it.each([
    ['同じリポジトリの一覧元が残れば既知にする', true],
    ['同じリポジトリの一覧元がなくなれば拒否する', false],
  ])('選択の検証を始めてから discover が始まる（%s）', async (_case, sameRepository) => {
    const { directory, git } = await repository();
    const { directory: other } = await repository();
    await gitAsAuthor(directory, ['commit', '--allow-empty', '-m', 'initial']);
    const parent = await temporaryDirectory();
    const linked = join(parent, 'linked');
    const sibling = join(parent, 'sibling');
    await runGit(directory, ['worktree', 'add', '--detach', linked]);
    await runGit(directory, ['worktree', 'add', '--detach', sibling]);
    try {
      const access = await accessFor(directory, (root) => (root === directory ? git : new GitClient(root)));
      const worktrees = await git.worktrees();
      const started = deferred<void>();
      const release = deferred<void>();
      vi.spyOn(git, 'worktrees').mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        return sameRepository ? worktrees.filter(({ path }) => path !== linked) : worktrees;
      });
      const selection = access.rememberWorktree(linked);
      const result = sameRepository
        ? expect(selection).resolves.toBe(linked)
        : expect(selection).rejects.toThrow('選択した worktree を確認できませんでした');
      await started.promise;
      const next = sameRepository ? sibling : other;
      try {
        await access.discover([workspaceFolder(next)]);
      } finally {
        release.resolve();
        await result;
      }
      expect(access.all()).toEqual(sameRepository ? [next, linked] : [next]);
    } finally {
      await runGit(directory, ['worktree', 'remove', '--force', sibling]);
      await runGit(directory, ['worktree', 'remove', '--force', linked]);
    }
  });

  it.each([
    ['確定後のルートが同じリポジトリなら既知にする', true, undefined],
    ['確定後のルートが別リポジトリなら拒否する', false, '選択した worktree を確認できませんでした'],
  ] as const)(
    '進行中の discover が確定したルートで選択を検証する（%s）',
    async (_case, sameRepository, expectedError) => {
      const { directory, git } = await repository();
      const { directory: other } = await repository();
      await gitAsAuthor(directory, ['commit', '--allow-empty', '-m', 'initial']);
      const linked = join(await temporaryDirectory(), 'linked');
      await runGit(directory, ['worktree', 'add', '--detach', linked]);
      try {
        const access = await accessFor(sameRepository ? other : directory);
        const next = sameRepository ? directory : other;
        const discovery = deferred<GitClient>();
        const resolve = GitClient.resolve.bind(GitClient);
        vi.spyOn(GitClient, 'resolve').mockImplementation((path) =>
          path === next ? discovery.promise : resolve(path),
        );
        const pending = access.discover([workspaceFolder(next)]);
        const selection = access.rememberWorktree(linked);
        const result = expectedError
          ? expect(selection).rejects.toThrow(expectedError)
          : expect(selection).resolves.toBe(linked);
        discovery.resolve(sameRepository ? git : new GitClient(other));
        await pending;
        await result;
        expect(access.all()).toEqual(expectedError ? [next] : [next, linked]);
      } finally {
        await runGit(directory, ['worktree', 'remove', '--force', linked]);
      }
    },
  );
});
