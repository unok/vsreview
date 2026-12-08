import { lstatSync } from 'node:fs';
import fs, { rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, relative } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { QuickPickItem, TextEditor, Uri as VscodeUri } from 'vscode';
import { revisionRef } from '../src/core/documents';
import { activate } from '../src/extension';
import { GitClient, GitError, runGit } from '../src/git/client';
import * as uncommitted from '../src/git/uncommitted';
import { revisionUri } from '../src/ui/revisions';
import {
  KeyedState,
  accessFor,
  deferred,
  extensionContext,
  gitProcesses,
  repository,
  revisionSnapshots,
  temporaryDirectory,
  waitFor,
  workspaceFolder,
} from './fixtures';
import { commitAll, createRepository, createTemporaryDirectory } from './gitFixtures';
import { RevisionArchives } from '../src/ui/revisionArchives';
import {
  cancellationToken,
  commands,
  editorChanged,
  foldersChanged,
  pick,
  textDocument,
  Uri,
  watchers,
  warning,
  window,
  workspace,
} from './vscodeMock';

const key = 'vsreview.selectedWorktree';
function worktreeListCount(processes: ReturnType<typeof gitProcesses>): number {
  return processes.mock.calls.filter(
    ([, args]) => Array.isArray(args) && args.includes('worktree') && args.includes('list'),
  ).length;
}
describe('選んだ worktree の保存と復元', () => {
  async function fixture() {
    const { directory: root, git, dispose } = await createRepository();
    const linkedParent = await createTemporaryDirectory();
    const linked = join(linkedParent, '作業 A');
    let added = false;
    onTestFinished(async () => {
      try {
        if (added) {
          const metadata = lstatSync(join(linked, '.git'), { throwIfNoEntry: false });
          if (metadata?.isFile()) {
            await runGit(root, ['worktree', 'remove', '--force', linked]);
          } else {
            await rm(linked, { recursive: true, force: true });
            await runGit(root, ['worktree', 'prune', '--expire', 'now']);
          }
        }
      } finally {
        await rm(linkedParent, { recursive: true, force: true });
        await dispose();
      }
    });
    await writeFile(join(root, 'file'), 'one');
    await commitAll(root, 'initial');
    await runGit(root, ['worktree', 'add', '--detach', linked]);
    added = true;
    workspace.workspaceFolders = [workspaceFolder(root)];
    const state = new KeyedState();
    const [commit] = await git.log(0, 1);
    const target = {
      repo: linked,
      commit: commit!,
      parent: await git.parent(commit!),
      file: { path: 'file', status: 'A' as const },
    };
    const uri = revisionUri(target, 'new');
    async function start(selected: string | undefined) {
      const api = (await activate(extensionContext(state)))!;
      await waitFor(() => expect(api.commitsTree.git?.root).toBe(selected));
      return api;
    }
    return { root, linked, state, start, uri, target };
  }

  function choose(root: string): void {
    pick.mockImplementationOnce((items) =>
      Promise.resolve((items as QuickPickItem[]).find((item) => item.description === root)),
    );
  }

  function watcherFor(path: string) {
    return watchers.find(({ disposed, pattern }) => !disposed && pattern.baseUri.fsPath === path);
  }

  async function waitForWatcher(path: string) {
    await waitFor(() => expect(watcherFor(path)).toBeDefined());
    return watcherFor(path)!;
  }

  function waitForRewatch(
    previousWatcher: NonNullable<ReturnType<typeof watcherFor>>,
    expectedRoots: readonly string[],
  ): Promise<void> {
    // 一時 worktree の削除との競合を避けるため、監視の張り直しまでを待つ。
    // 監視対象がある場合、expectedRoots には最後に監視されるルートを含める。
    return waitFor(() => {
      expect(previousWatcher.disposed).toBe(true);
      for (const root of expectedRoots) {
        expect(watcherFor(root), root).toBeDefined();
      }
    });
  }

  function reviewDocumentContext(): unknown {
    return commands.executeCommand.mock.calls
      .filter(([name, context]) => name === 'setContext' && context === 'vsreview.isReviewDocument')
      .at(-1)?.[2];
  }

  function gitMethods<K extends 'head' | 'log' | 'directories' | 'worktrees'>(
    method: K,
    roots = workspace.workspaceFolders.map(({ uri }) => uri.fsPath),
  ): Map<string, GitClient[K]> {
    return new Map(
      roots.map((root) => {
        const git = new GitClient(root);
        return [root, git[method].bind(git) as GitClient[K]];
      }),
    );
  }

  async function reuseUncommittedSnapshot(root: string): Promise<void> {
    const createdAt = new Date().toISOString();
    const snapshot = await uncommitted.createUncommittedChanges(new GitClient(root), createdAt);
    vi.spyOn(uncommitted, 'captureUncommittedChanges').mockImplementation((git) =>
      git.root === root ? Promise.resolve(snapshot) : uncommitted.createUncommittedChanges(git, createdAt),
    );
  }

  async function failSelectionLoad(root: string, method: 'head' | 'log', message: string): Promise<void> {
    const roots = [...workspace.workspaceFolders.map(({ uri }) => uri.fsPath), root];
    let failed = false;
    const failOnce = (git: GitClient): Promise<never> | undefined => {
      if (git.root === root && !failed) {
        failed = true;
        return Promise.reject(new Error(message));
      }
    };
    if (method === 'head') {
      const head = gitMethods('head', roots);
      vi.spyOn(GitClient.prototype, 'head').mockImplementation(function (this: GitClient) {
        return failOnce(this) ?? head.get(this.root)!();
      });
    } else {
      // 合成コミット用の log は実行済みのスナップショットで置き換え、履歴の取得だけを失敗させる。
      await reuseUncommittedSnapshot(root);
      const log = gitMethods('log', roots);
      vi.spyOn(GitClient.prototype, 'log').mockImplementation(function (this: GitClient, ...args) {
        return failOnce(this) ?? log.get(this.root)!(...args);
      });
    }
  }

  it('外部 worktree を選んで履歴を表示できたら保存する', async () => {
    const { root, linked, state, start } = await fixture();
    const api = await start(root);
    choose(linked);
    await commands.executeCommand('vsreview.selectRepository');
    expect(api.commitsTree.git?.root).toBe(linked);
    expect(state.get(key)).toBe(linked);
  });

  it('外部 worktree を表示中に選択をキャンセルしたら表示と保存値を保つ', async () => {
    const { linked, state, start } = await fixture();
    await state.update(key, linked);
    const api = await start(linked);
    pick.mockResolvedValueOnce(undefined);
    await commands.executeCommand('vsreview.selectRepository');
    expect(api.commitsTree.git?.root).toBe(linked);
    expect(state.get(key)).toBe(linked);
  });

  it('保存済みの外部 worktree を選び直したら、選択を保ち保存値を書き直さない', async () => {
    const { linked, state, start } = await fixture();
    await state.update(key, linked);
    const api = await start(linked);
    const update = vi.spyOn(state, 'update');
    choose(linked);
    await commands.executeCommand('vsreview.selectRepository');
    expect(api.commitsTree.git?.root).toBe(linked);
    expect(state.get(key)).toBe(linked);
    expect(update.mock.calls.filter(([name]) => name === key)).toEqual([]);
  });

  it('ワークスペースを選び直したら外部 worktree の既知性を保って保存値を消す', async () => {
    const { root, linked, state, start, uri } = await fixture();
    await state.update(key, linked);
    const api = await start(linked);
    choose(root);
    await commands.executeCommand('vsreview.selectRepository');
    expect(api.commitsTree.git?.root).toBe(root);
    expect(state.get(key)).toBeUndefined();
    expect(await api.resolveDocumentRef(uri)).toMatchObject({ repo: linked });
  });

  it('複数のワークスペースから有効な保存先を復元し、プロバイダ登録時から内容を読める', async () => {
    const { linked, state, uri, target } = await fixture();
    workspace.workspaceFolders.push(workspaceFolder((await repository()).directory, 1));
    await state.update(key, linked);
    const context = extensionContext(state, { storageUri: Uri.file(await temporaryDirectory()) as VscodeUri });
    const access = await accessFor(linked);
    warning.mockResolvedValueOnce('許可');
    const expanded = (await RevisionArchives.create(context, access, revisionSnapshots(access)).uri(
      revisionRef(target, 'new'),
    ))!;
    expect(expanded.scheme).toBe('file');
    warning.mockClear();
    const register = workspace.registerTextDocumentContentProvider;
    const initialReads: Promise<PromiseSettledResult<string | null | undefined>[]>[] = [];
    vi.spyOn(workspace, 'registerTextDocumentContentProvider').mockImplementation((scheme, provider) => {
      initialReads.push(Promise.allSettled([provider.provideTextDocumentContent(uri, cancellationToken)]));
      return register(scheme, provider);
    });
    const api = (await activate(context))!;
    expect((await Promise.all(initialReads)).flat()).toEqual([{ status: 'fulfilled', value: 'one' }]);
    expect(await api.resolveDocumentRef(expanded)).toMatchObject({ repo: linked });
    await waitFor(() => expect(api.commitsTree.git?.root).toBe(linked));
    expect(pick).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
    expect(state.get(key)).toBe(linked);
  });

  it('保存キーがなければ一覧取得も保存の書き込みもせず起動する', async () => {
    const { root, state, start } = await fixture();
    const processes = gitProcesses();
    const update = vi.spyOn(state, 'update');
    await start(root);
    expect(worktreeListCount(processes)).toBe(0);
    expect(update.mock.calls.some(([name]) => name === key)).toBe(false);
    expect(state.keys()).not.toContain(key);
  });

  it.each([
    ['オブジェクト', { root: '/linked' }],
    ['数値', 7],
    ['null', null],
    ['空文字', ''],
    ['相対パス', (linked: string) => relative(process.cwd(), linked)],
    ['NUL を含むパス', '/linked\0'],
  ])('%sの保存値は一覧取得せず消去し、ワークスペースを選ぶ', async (_case, saved) => {
    const { root, linked, state } = await fixture();
    const value = typeof saved === 'function' ? saved(linked) : saved;
    await state.update(key, value);
    const processes = gitProcesses();
    const canonicalize = vi.spyOn(fs, 'realpath');
    syncBuiltinESMExports();
    const api = (await activate(extensionContext(state)))!;
    expect(worktreeListCount(processes)).toBe(0);
    expect(canonicalize).not.toHaveBeenCalledWith(value);
    await waitFor(() => expect(api.commitsTree.git?.root).toBe(root));
    expect(
      processes.mock.calls.some(([, args]) => Array.isArray(args) && args.includes('log') && args.includes(linked)),
    ).toBe(false);
    expect(state.get(key)).toBeUndefined();
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });

  it.each([
    { name: '保存先が消えたら通知せず消去する', condition: 'deleted' },
    { name: '保存先が別リポジトリに置き換わったら通知せず消去する', condition: 'replaced' },
    { name: '保存先が一覧に載っていなければ通知せず消去する', condition: 'unlisted' },
  ])('$name', async ({ condition }) => {
    const { root, linked, state, start, uri } = await fixture();
    await state.update(key, linked);
    // 置き換えでは一覧に古い登録を残し、パスの一致だけで許可されないことを確かめる。
    if (condition === 'deleted' || condition === 'replaced') {
      await rm(linked, { recursive: true });
    }
    if (condition === 'replaced') {
      await runGit(root, ['init', linked]);
    }
    if (condition === 'unlisted') {
      vi.spyOn(GitClient.prototype, 'worktrees').mockResolvedValue([]);
    }
    const api = await start(root);
    expect(await api.resolveDocumentRef(uri)).toBeUndefined();
    expect(state.get(key)).toBeUndefined();
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });

  it('起動時に消失した worktree の保存値を削除できなければ、一度通知して次のフォルダ変更で削除し直す', async () => {
    const { linked, root, state, start, uri } = await fixture();
    await state.update(key, linked);
    await rm(linked, { recursive: true });
    vi.spyOn(state, 'update').mockRejectedValueOnce(new Error('削除失敗'));

    const api = await start(root);
    expect(await api.resolveDocumentRef(uri)).toBeUndefined();
    expect(state.get(key)).toBe(linked);
    expect(window.showErrorMessage).toHaveBeenCalledExactlyOnceWith('VSReview: 削除失敗');

    const removed = workspace.workspaceFolders[0]!;
    const previousWatcher = await waitForWatcher(root);
    workspace.workspaceFolders = [];
    foldersChanged.fire({ added: [], removed: [removed] });
    await waitFor(() => expect(api.commitsTree.git).toBeUndefined());
    await waitForRewatch(previousWatcher, []);
    expect(state.get(key)).toBeUndefined();
    expect(window.showErrorMessage).toHaveBeenCalledOnce();
  });

  it.each([
    { name: '唯一の一覧元が失敗したら保存値を保ち、次の起動で復元する', multiple: false },
    { name: '一部の一覧元が失敗し、他の一覧に保存先がなくても保存値を保ち、次の起動で復元する', multiple: true },
  ])('$name', async ({ multiple }) => {
    const { root, linked, state, start, uri } = await fixture();
    await state.update(key, linked);
    if (multiple) {
      workspace.workspaceFolders.push(workspaceFolder((await repository()).directory, 1));
      choose(root);
    }
    const worktrees = gitMethods('worktrees');
    const listing = vi.spyOn(GitClient.prototype, 'worktrees').mockImplementation(function (this: GitClient) {
      return this.root === root ? Promise.reject(new Error('一覧の取得に失敗')) : worktrees.get(this.root)!();
    });
    const api = await start(root);
    expect(await api.resolveDocumentRef(uri)).toBeUndefined();
    expect(state.get(key)).toBe(linked);
    expect(window.showErrorMessage).not.toHaveBeenCalled();

    listing.mockRestore();
    pick.mockClear();
    const restored = await start(linked);
    expect(await restored.resolveDocumentRef(uri)).toMatchObject({ repo: linked });
    expect(pick).not.toHaveBeenCalled();
    expect(state.get(key)).toBe(linked);
  });

  it.each([
    {
      name: '唯一の一覧元の検出がタイムアウトしたら通知して保存値を保つ',
      multiple: false,
      error: new Error('一覧元の検出がタイムアウト'),
      saved: true,
      notified: true,
    },
    {
      name: '一覧元の一部の検出がタイムアウトしたら通知して保存値を保つ',
      multiple: true,
      error: new Error('一覧元の検出がタイムアウト'),
      saved: true,
      notified: true,
    },
    {
      name: '一覧元に権限不足で移動できなければ通知せず保存値を保つ',
      multiple: true,
      error: new GitError(['rev-parse'], "fatal: cannot change to '/workspace': Permission denied", 128),
      saved: true,
      notified: false,
    },
    {
      name: '一覧元が消失して Git が移動できなければ通知せず保存値を消す',
      multiple: true,
      error: new GitError(['rev-parse'], "fatal: cannot change to '/workspace': No such file or directory", 128),
      saved: false,
      notified: false,
    },
    {
      name: '一覧元が Git リポジトリでなければ通知せず保存値を消す',
      multiple: true,
      error: new GitError(['rev-parse'], 'fatal: not a git repository', 128),
      saved: false,
      notified: false,
    },
    {
      name: '一覧元の検出が ENOENT なら通知して保存値を消す',
      multiple: true,
      error: Object.assign(new Error('一覧元が消失'), { code: 'ENOENT' }),
      saved: false,
      notified: true,
    },
    {
      name: '一覧元の検出が ENOTDIR なら通知して保存値を消す',
      multiple: true,
      error: Object.assign(new Error('親がファイル'), { code: 'ENOTDIR' }),
      saved: false,
      notified: true,
    },
  ])('$name', async ({ multiple, error, saved, notified }) => {
    const { root, linked, state, start, uri } = await fixture();
    await state.update(key, linked);
    const other = multiple ? (await repository()).directory : undefined;
    if (other) {
      workspace.workspaceFolders.push(workspaceFolder(other, 1));
    }
    const resolve = GitClient.resolve.bind(GitClient);
    vi.spyOn(GitClient, 'resolve').mockImplementation((path) =>
      path === root ? Promise.reject(error) : resolve(path),
    );
    const api = await start(other);
    expect(await api.resolveDocumentRef(uri)).toBeUndefined();
    expect(state.get(key)).toBe(saved ? linked : undefined);
    expect(window.showErrorMessage).toHaveBeenCalledTimes(notified ? 1 : 0);
  });

  it('一覧の別エントリの実体確認に失敗して不掲載を確定できなければ保存値を保つ', async () => {
    const { root, linked, state, start, uri } = await fixture();
    await state.update(key, linked);
    const worktrees = await new GitClient(root).worktrees();
    const other = await temporaryDirectory();
    vi.spyOn(GitClient.prototype, 'worktrees').mockResolvedValue(
      worktrees.map((entry) => (entry.path === linked ? { ...entry, path: other } : entry)),
    );
    const realpath = fs.realpath;
    vi.spyOn(fs, 'realpath').mockImplementation((path, options) =>
      path === other
        ? Promise.reject(Object.assign(new Error('権限がない'), { code: 'EACCES' }))
        : realpath(path, options),
    );
    syncBuiltinESMExports();
    const api = await start(root);
    expect(await api.resolveDocumentRef(uri)).toBeUndefined();
    expect(state.get(key)).toBe(linked);
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'パスが ENOTDIR なら保存値を消す',
      stage: 'realpath',
      error: Object.assign(new Error('親がファイル'), { code: 'ENOTDIR' }),
      saved: false,
    },
    {
      name: 'パスの実体を EACCES で確認できなければ保存値を保つ',
      stage: 'realpath',
      error: Object.assign(new Error('権限がない'), { code: 'EACCES' }),
      saved: true,
    },
    {
      name: 'Git がリポジトリでないと判定したら保存値を消す',
      stage: 'resolve',
      error: new GitError(['rev-parse'], 'fatal: not a git repository', 128),
      saved: false,
    },
    {
      name: 'Git が worktree を必要とするエラーを終了コード 128 で返したら保存値を消す',
      stage: 'resolve',
      error: new GitError(['rev-parse'], 'fatal: this operation must be run in a work tree', 128),
      saved: false,
    },
    {
      name: 'リポジトリでないという Git のエラーでも終了コードが 128 以外なら保存値を保つ',
      stage: 'resolve',
      error: new GitError(['rev-parse'], 'fatal: not a git repository', 1),
      saved: true,
    },
    {
      name: 'Git のリポジトリ解決が ENOENT なら保存値を消す',
      stage: 'resolve',
      error: Object.assign(new Error('保存先が消失'), { code: 'ENOENT' }),
      saved: false,
    },
    {
      name: 'Git のリポジトリ解決が ENOTDIR なら保存値を消す',
      stage: 'resolve',
      error: Object.assign(new Error('親がファイル'), { code: 'ENOTDIR' }),
      saved: false,
    },
    {
      name: 'Git が保存先の消失で移動できなければ保存値を消す',
      stage: 'resolve',
      error: new GitError(['rev-parse'], "fatal: cannot change to '/worktree': No such file or directory", 128),
      saved: false,
    },
    {
      name: 'Git が保存先の親がファイルで移動できなければ保存値を消す',
      stage: 'resolve',
      error: new GitError(['rev-parse'], "fatal: cannot change to '/worktree': Not a directory", 128),
      saved: false,
    },
    {
      name: 'Git が権限不足で移動できなければ保存値を保つ',
      stage: 'resolve',
      error: new GitError(['rev-parse'], "fatal: cannot change to '/worktree': Permission denied", 128),
      saved: true,
    },
    {
      name: 'リポジトリの解決がタイムアウトしたら保存値を保つ',
      stage: 'resolve',
      error: new Error('解決のタイムアウト'),
      saved: true,
    },
    {
      name: '保存先の共通ディレクトリを取得できなければ保存値を保つ',
      stage: 'linkedDirectories',
      error: new Error('保存先のタイムアウト'),
      saved: true,
    },
    {
      name: '一覧元の共通ディレクトリを取得できなければ保存値を保つ',
      stage: 'sourceDirectories',
      error: new Error('一覧元のタイムアウト'),
      saved: true,
    },
  ])('$name', async ({ stage, error, saved }) => {
    const { root, linked, state, start, uri } = await fixture();
    await state.update(key, linked);
    // 復元先の検証だけを失敗させ、ワークスペースの検出と選択は成功させる。
    if (stage === 'realpath') {
      const realpath = fs.realpath;
      vi.spyOn(fs, 'realpath').mockImplementation((path, options) =>
        path === linked ? Promise.reject(error) : realpath(path, options),
      );
      syncBuiltinESMExports();
    } else if (stage === 'resolve') {
      const resolve = GitClient.resolve.bind(GitClient);
      vi.spyOn(GitClient, 'resolve').mockImplementation((path) =>
        path === linked ? Promise.reject(error) : resolve(path),
      );
    } else {
      const directories = gitMethods('directories', [root, linked]);
      const failedRoot = stage === 'linkedDirectories' ? linked : root;
      let failed = false;
      vi.spyOn(GitClient.prototype, 'directories').mockImplementation(function (this: GitClient) {
        if (this.root === failedRoot && !failed) {
          failed = true;
          return Promise.reject(error);
        }
        return directories.get(this.root)!();
      });
    }
    const api = await start(root);
    expect(await api.resolveDocumentRef(uri)).toBeUndefined();
    expect(state.get(key)).toBe(saved ? linked : undefined);
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: '復元先の HEAD が取れなければ唯一のワークスペースを選び、フォルダ変更後も保存値を保つ',
      method: 'head',
      multiple: false,
    },
    {
      name: '復元先の履歴が取れなければ起動を終えて通常の候補を表示し、フォルダ変更後も保存値を保つ',
      method: 'log',
      multiple: true,
    },
  ] as const)('$name', async ({ method, multiple }) => {
    const { root, linked, state, start } = await fixture();
    await state.update(key, linked);
    await failSelectionLoad(linked, method, '復元先の取得失敗');
    const other = workspaceFolder((await repository()).directory, 1);
    let api: Awaited<ReturnType<typeof start>>;
    if (multiple) {
      workspace.workspaceFolders.push(other);
      const answer = deferred<void>();
      pick.mockImplementationOnce(async (items) => {
        await answer.promise;
        return (items as QuickPickItem[]).find((item) => item.description === root);
      });
      try {
        api = await start(undefined);
        await waitFor(() => expect(pick).toHaveBeenCalledOnce());
      } finally {
        answer.resolve();
      }
      await waitFor(() => expect(api.commitsTree.git?.root).toBe(root));
    } else {
      api = await start(root);
      expect(pick).not.toHaveBeenCalled();
    }
    await waitForWatcher(linked);
    const previousWatcher = watcherFor(root);
    expect(previousWatcher).toBeDefined();
    if (multiple) {
      workspace.workspaceFolders.pop();
    } else {
      workspace.workspaceFolders.push(other);
    }
    foldersChanged.fire(multiple ? { added: [], removed: [other] } : { added: [other], removed: [] });
    await waitForRewatch(previousWatcher!, multiple ? [root, linked] : [root, other.uri.fsPath, linked]);
    expect(api.commitsTree.git?.root).toBe(root);
    expect(state.get(key)).toBe(linked);
    expect(window.showErrorMessage).toHaveBeenCalledExactlyOnceWith('VSReview: 復元先の取得失敗');
  });

  it('復元先の HEAD 取得が後続の選択に追い越されて失敗しても、通知せず後続の選択を保つ', async () => {
    const { root, linked, state, start } = await fixture();
    const other = workspaceFolder((await repository()).directory, 1);
    workspace.workspaceFolders.push(other);
    await state.update(key, linked);
    const entered = deferred<void>();
    const release = deferred<void>();
    const head = gitMethods('head', [root, linked, other.uri.fsPath]);
    vi.spyOn(GitClient.prototype, 'head').mockImplementation(async function (this: GitClient) {
      if (this.root === linked) {
        entered.resolve();
        await release.promise;
        throw new Error('復元先の取得失敗');
      }
      return head.get(this.root)!();
    });
    const api = await start(undefined);
    await entered.promise;
    let previousWatcher: ReturnType<typeof watcherFor>;
    try {
      choose(other.uri.fsPath);
      await commands.executeCommand('vsreview.selectRepository');
      previousWatcher = watcherFor(other.uri.fsPath);
      expect(previousWatcher).toBeDefined();
    } finally {
      release.resolve();
    }
    // 起動側の処理が監視を張り直すまで待ってから、再選択と通知がないことを確かめる。
    await waitForRewatch(previousWatcher!, [root, other.uri.fsPath, linked]);
    expect(api.commitsTree.git?.root).toBe(other.uri.fsPath);
    expect(state.get(key)).toBeUndefined();
    expect(pick).toHaveBeenCalledOnce();
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });

  it('保存先がワークスペース由来なら保存を消し、通常の候補を表示する', async () => {
    const { root, linked, state, start } = await fixture();
    await state.update(key, linked);
    workspace.workspaceFolders.push(workspaceFolder(linked, 1));
    choose(root);
    const processes = gitProcesses();
    await start(root);
    expect(pick).toHaveBeenCalledOnce();
    expect(worktreeListCount(processes)).toBe(0);
    expect(state.get(key)).toBeUndefined();
  });

  it('フォルダが空なら一覧取得せず保存を消し、未選択で起動する', async () => {
    const { linked, state, start } = await fixture();
    await state.update(key, linked);
    workspace.workspaceFolders = [];
    const processes = gitProcesses();
    const api = await start(undefined);
    await waitFor(() =>
      expect(window.showInformationMessage).toHaveBeenCalledWith(
        'VSReview: ワークスペースに Git リポジトリがありません',
      ),
    );
    expect(api.commitsTree.git).toBeUndefined();
    expect(worktreeListCount(processes)).toBe(0);
    expect(state.get(key)).toBeUndefined();
  });

  it('選択中の外部 worktree がフォルダに加わったら、選択を保って保存を消す', async () => {
    const { root, linked, state, start } = await fixture();
    await state.update(key, linked);
    const api = await start(linked);
    const previousWatcher = await waitForWatcher(linked);
    const added = workspaceFolder(linked, 1);
    workspace.workspaceFolders.push(added);
    foldersChanged.fire({ added: [added], removed: [] });
    await waitFor(() => expect(state.get(key)).toBeUndefined());
    await waitForRewatch(previousWatcher, [root, linked]);
    expect(api.commitsTree.git?.root).toBe(linked);
    expect(pick).not.toHaveBeenCalled();
  });

  it('フォルダ変更で引き継いだ外部選択の再読込に失敗しても、一度だけ通知して追加フォルダを監視する', async () => {
    const { root, linked, state, start } = await fixture();
    await state.update(key, linked);
    const api = await start(linked);
    const previousWatcher = await waitForWatcher(linked);
    const other = workspaceFolder((await repository()).directory, 1);
    workspace.workspaceFolders.push(other);
    await failSelectionLoad(linked, 'head', '再読込の失敗');
    foldersChanged.fire({ added: [other], removed: [] });

    await waitFor(() => expect(window.showErrorMessage).toHaveBeenCalledExactlyOnceWith('VSReview: 再読込の失敗'));
    await waitForRewatch(previousWatcher, [root, other.uri.fsPath, linked]);
    expect(window.showErrorMessage).toHaveBeenCalledOnce();
    expect(api.commitsTree.git?.root).toBe(linked);
    expect(state.get(key)).toBe(linked);
  });

  it.each([
    {
      name: '選択中の外部が消えたら手動更新でワークスペースに戻り保存を消す',
      selected: 'linked',
      removed: true,
      expected: 'root',
      known: false,
      revalidations: 1,
    },
    {
      name: '有効な外部を手動更新しても選択と保存を保つ',
      selected: 'linked',
      removed: false,
      expected: 'linked',
      known: true,
      revalidations: 1,
    },
    {
      name: '外部が既知でなければ手動更新で一覧を取らない',
      selected: 'root',
      removed: false,
      expected: 'root',
      known: false,
      revalidations: 0,
    },
  ] as const)('$name', async ({ selected, removed, expected, known, revalidations }) => {
    const setup = await fixture();
    const { root, linked, state, start, uri } = setup;
    await state.update(key, selected === 'linked' ? linked : undefined);
    const api = await start(setup[selected]);
    // 一覧に登録が残る消失を再現する。
    if (removed) {
      await rm(linked, { recursive: true });
    }
    const processes = gitProcesses();
    await commands.executeCommand('vsreview.refresh');
    expect(
      processes.mock.calls.filter(
        ([, args]) => Array.isArray(args) && args.includes(root) && args.includes('--show-toplevel'),
      ),
    ).toHaveLength(revalidations);
    expect(api.commitsTree.git?.root).toBe(setup[expected]);
    expect(Boolean(await api.resolveDocumentRef(uri))).toBe(known);
    expect(state.get(key)).toBe(known ? linked : undefined);
    expect(worktreeListCount(processes)).toBe(revalidations);
  });

  it('手動更新が取得を待つ間に戻り先が外れ、選択が失敗したら通常の候補を選び直す', async () => {
    const { root, linked, state, start } = await fixture();
    const previous = workspaceFolder((await repository()).directory, 1);
    workspace.workspaceFolders.push(previous);
    choose(previous.uri.fsPath);
    await reuseUncommittedSnapshot(linked);
    const api = await start(previous.uri.fsPath);
    const entered = deferred<void>();
    const release = deferred<void>();
    const log = gitMethods('log', [root, linked, previous.uri.fsPath]);
    let failed = false;
    vi.spyOn(GitClient.prototype, 'log').mockImplementation(async function (this: GitClient, ...args) {
      if (this.root === linked && !failed) {
        failed = true;
        entered.resolve();
        await release.promise;
        throw new Error('外部 worktree の履歴取得失敗');
      }
      return log.get(this.root)!(...args);
    });
    choose(linked);
    const selection = commands.executeCommand('vsreview.selectRepository');
    await entered.promise;
    // 更新が保留中の選択を引き継いでから失敗させるため、再読込の入口を待つ。
    const reload = api.commitsTree.reload.bind(api.commitsTree);
    const reloading = deferred<void>();
    vi.spyOn(api.commitsTree, 'reload').mockImplementationOnce((options) => {
      const pending = reload(options);
      reloading.resolve();
      return pending;
    });
    workspace.workspaceFolders.pop();
    const refresh = commands.executeCommand('vsreview.refresh');
    try {
      await reloading.promise;
    } finally {
      release.resolve();
      await Promise.all([selection, refresh]);
    }
    expect(api.commitsTree.git?.root).toBe(root);
    expect((await api.commitsTree.getChildren())[0]).toMatchObject({ kind: 'commit', repo: root });
    expect(state.get(key)).toBeUndefined();
    expect(pick).toHaveBeenCalledTimes(2);
    expect(window.showErrorMessage).toHaveBeenCalledExactlyOnceWith('VSReview: 外部 worktree の履歴取得失敗');
  });

  it('フォルダ変更が手動更新の検出を追い越したら、フォルダ変更で無効な保存値を消す', async () => {
    const { root, linked, state, start, uri } = await fixture();
    await state.update(key, linked);
    const api = await start(linked);
    await waitForWatcher(linked);
    const entered = deferred<void>();
    const release = deferred<void>();
    const deleting = deferred<void>();
    const finishDeletion = deferred<void>();
    const resolve = GitClient.resolve.bind(GitClient);
    vi.spyOn(GitClient, 'resolve').mockImplementationOnce(async (path) => {
      entered.resolve();
      await release.promise;
      return resolve(path);
    });
    const update = state.update.bind(state);
    vi.spyOn(state, 'update').mockImplementationOnce(async (name, value) => {
      deleting.resolve();
      await finishDeletion.promise;
      await update(name, value);
    });
    let refreshed = false;
    const refresh = commands.executeCommand('vsreview.refresh');
    void refresh.then(() => {
      refreshed = true;
    });
    await entered.promise;
    let previousWatcher: ReturnType<typeof watcherFor>;
    try {
      await rm(linked, { recursive: true });
      const added = workspaceFolder(await temporaryDirectory(), 1);
      workspace.workspaceFolders.push(added);
      foldersChanged.fire({ added: [added], removed: [] });
      await deleting.promise;
      release.resolve();
      // 古い更新は、新しい検出が始めた削除の完了を待たずに終わる。
      await vi.waitFor(() => expect(refreshed).toBe(true));
      expect(state.get(key)).toBe(linked);
      // 削除の待機を解除する前に、張り直し前の監視を取得する。
      previousWatcher = watcherFor(root);
      expect(previousWatcher).toBeDefined();
    } finally {
      release.resolve();
      finishDeletion.resolve();
      await refresh;
    }
    await waitFor(() => expect(state.get(key)).toBeUndefined());
    await waitForRewatch(previousWatcher!, [root]);
    expect(api.commitsTree.git?.root).toBe(root);
    expect(await api.resolveDocumentRef(uri)).toBeUndefined();
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: '一覧元の検出が失敗した手動更新では、外部 worktree を外して保存値を保つ',
      stage: 'discovery',
      trigger: 'refresh',
    },
    {
      name: '一覧元の検出が失敗したフォルダ変更では、外部 worktree を外して保存値を保つ',
      stage: 'discovery',
      trigger: 'folders',
    },
    {
      name: '一覧元の検出が失敗し、選択コマンドが唯一の候補に自動で戻った場合は保存値を保つ',
      stage: 'discovery',
      trigger: 'selectRepository',
    },
    {
      name: '共通ディレクトリが読めない手動更新では、外部 worktree を外して保存値を保つ',
      stage: 'directories',
      trigger: 'refresh',
    },
    {
      name: '共通ディレクトリが読めないフォルダ変更では、外部 worktree を外して保存値を保つ',
      stage: 'directories',
      trigger: 'folders',
    },
  ] as const)('$name', async ({ stage, trigger }) => {
    const { root, linked, state, start, uri } = await fixture();
    const other = workspaceFolder((await repository()).directory, 1);
    if (stage === 'discovery' && trigger !== 'folders') {
      workspace.workspaceFolders.push(other);
    }
    await state.update(key, linked);
    const api = await start(linked);
    // 再検証だけを失敗させるため、起動時に最後に監視される外部 worktree の登録を待つ。
    const previousWatcher = await waitForWatcher(linked);
    const resolve = GitClient.resolve.bind(GitClient);
    const directories = gitMethods('directories', [root, linked]);
    const failure = new Error('再検証のタイムアウト');
    const failing =
      stage === 'discovery'
        ? vi
            .spyOn(GitClient, 'resolve')
            .mockImplementation((path) => (path === root ? Promise.reject(failure) : resolve(path)))
        : vi.spyOn(GitClient.prototype, 'directories').mockImplementation(function (this: GitClient) {
            return this.root === linked ? Promise.reject(failure) : directories.get(this.root)!();
          });
    const fallback = stage === 'discovery' ? other.uri.fsPath : root;
    if (trigger === 'folders') {
      const added = stage === 'discovery' ? other : workspaceFolder(await temporaryDirectory(), 1);
      workspace.workspaceFolders.push(added);
      foldersChanged.fire({ added: [added], removed: [] });
      await waitFor(() => expect(api.commitsTree.git?.root).toBe(fallback));
      await waitForRewatch(previousWatcher, [fallback]);
    } else {
      await commands.executeCommand(`vsreview.${trigger}`);
    }
    expect(api.commitsTree.git?.root).toBe(fallback);
    expect(pick).not.toHaveBeenCalled();
    expect(await api.resolveDocumentRef(uri)).toBeUndefined();
    expect(state.get(key)).toBe(linked);
    failing.mockRestore();
    await commands.executeCommand('vsreview.refresh');
    expect(api.commitsTree.git?.root).toBe(fallback);
    expect(state.get(key)).toBe(linked);
    await start(linked);
    await waitForWatcher(linked);
  });

  it('選択が同じでも別リポジトリに置き換わった外部 worktree を外し、エディタの状態を更新する', async () => {
    const { root, linked, state, start, uri } = await fixture();
    await state.update(key, linked);
    const api = await start(linked);
    choose(root);
    await commands.executeCommand('vsreview.selectRepository');
    window.activeTextEditor = { document: textDocument(uri, 'one') } as TextEditor;
    editorChanged.fire(window.activeTextEditor);
    await waitFor(() =>
      expect(commands.executeCommand).toHaveBeenCalledWith('setContext', 'vsreview.isReviewDocument', true),
    );
    await rm(linked, { recursive: true });
    await runGit(root, ['init', linked]);
    commands.executeCommand.mockClear();
    await commands.executeCommand('vsreview.refresh');
    expect(api.commitsTree.git?.root).toBe(root);
    expect(await api.resolveDocumentRef(uri)).toBeUndefined();
    expect(reviewDocumentContext()).toBe(false);
  });

  it('保存の書き込みが失敗しても選択を保ち、同じ先を選び直せば保存できる', async () => {
    const { root, linked, state, start } = await fixture();
    const api = await start(root);
    vi.spyOn(state, 'update').mockRejectedValueOnce(new Error('保存失敗'));
    choose(linked);
    await commands.executeCommand('vsreview.selectRepository');
    expect(api.commitsTree.git?.root).toBe(linked);
    expect(state.get(key)).toBeUndefined();
    expect(window.showErrorMessage).toHaveBeenCalledExactlyOnceWith('VSReview: 保存失敗');

    choose(linked);
    await commands.executeCommand('vsreview.selectRepository');
    expect(api.commitsTree.git?.root).toBe(linked);
    expect(state.get(key)).toBe(linked);
    expect(window.showErrorMessage).toHaveBeenCalledOnce();
  });

  it('別の外部 worktree の保存がメモリだけに反映されたら、元の外部を選び直して保存値を戻す', async () => {
    const { root, linked, state, start } = await fixture();
    const other = join(await temporaryDirectory(), '作業 B');
    await runGit(root, ['worktree', 'add', '--detach', other]);
    onTestFinished(async () => {
      await runGit(root, ['worktree', 'remove', '--force', other]);
    });
    await state.update(key, linked);
    const api = await start(linked);
    const update = state.update.bind(state);
    vi.spyOn(state, 'update').mockImplementationOnce(async (name, value) => {
      await update(name, value);
      throw new Error('保存失敗');
    });
    choose(other);
    await commands.executeCommand('vsreview.selectRepository');
    expect(api.commitsTree.git?.root).toBe(other);
    expect(state.get(key)).toBe(other);

    choose(linked);
    await commands.executeCommand('vsreview.selectRepository');
    expect(api.commitsTree.git?.root).toBe(linked);
    expect(state.get(key)).toBe(linked);
    expect(window.showErrorMessage).toHaveBeenCalledExactlyOnceWith('VSReview: 保存失敗');
  });

  it.each([
    { name: 'HEAD の取得に失敗した選択は保存されず、手動更新も元の選択を使う', method: 'head' },
    { name: '履歴の取得に失敗した選択は保存されず、手動更新も元の選択を使う', method: 'log' },
  ] as const)('$name', async ({ method }) => {
    const { root, linked, state, start } = await fixture();
    await failSelectionLoad(linked, method, '取得失敗');
    const api = await start(root);
    choose(linked);
    await commands.executeCommand('vsreview.selectRepository');
    expect(api.commitsTree.git?.root).toBe(root);
    expect(state.get(key)).toBeUndefined();
    expect(window.showErrorMessage).toHaveBeenCalledExactlyOnceWith('VSReview: 取得失敗');
    await commands.executeCommand('vsreview.refresh');
    expect(api.commitsTree.git?.root).toBe(root);
  });

  it.each([
    { name: '未知の外部 worktree を選ぶと、開いていた文書がレビュー対象になる', failed: false },
    { name: '外部 worktree の履歴表示に失敗しても、既知になった文書はレビュー対象になる', failed: true },
  ])('$name', async ({ failed }) => {
    const { root, linked, state, start, uri } = await fixture();
    if (failed) {
      await failSelectionLoad(linked, 'log', '履歴の取得失敗');
    }
    const api = await start(root);
    window.activeTextEditor = { document: textDocument(uri, 'one') } as TextEditor;
    editorChanged.fire(window.activeTextEditor);
    await waitFor(() =>
      expect(commands.executeCommand).toHaveBeenLastCalledWith('setContext', 'vsreview.isReviewDocument', false),
    );
    choose(linked);
    await commands.executeCommand('vsreview.selectRepository');
    expect(reviewDocumentContext()).toBe(true);
    expect(api.commitsTree.git?.root).toBe(failed ? root : linked);
    expect(state.get(key)).toBe(failed ? undefined : linked);
  });

  it('履歴取得中に後続の選択をキャンセルしても、追い越された要求は保存しない', async () => {
    const { root, linked, state, start } = await fixture();
    await start(root);
    const entered = deferred<void>();
    const release = deferred<void>();
    const linkedGit = new GitClient(linked);
    const workspaceGit = new GitClient(root);
    const linkedLog = linkedGit.log.bind(linkedGit);
    const workspaceLog = workspaceGit.log.bind(workspaceGit);
    vi.spyOn(GitClient.prototype, 'log').mockImplementation(async function (this: GitClient, ...args) {
      if (this.root === linked) {
        entered.resolve();
        await release.promise;
        return linkedLog(...args);
      }
      return workspaceLog(...args);
    });
    choose(linked);
    const first = commands.executeCommand('vsreview.selectRepository');
    await entered.promise;
    try {
      pick.mockResolvedValueOnce(undefined);
      await commands.executeCommand('vsreview.selectRepository');
    } finally {
      release.resolve();
      await first;
    }
    expect(state.get(key)).toBeUndefined();
  });

  it.each([
    { name: 'フォルダ変更が取得中の外部選択を引き継いだら保存する', folderChange: true, reloadFails: false },
    {
      name: '外部選択を引き継いだ後の再読込に失敗しても保存し、一度だけ通知する',
      folderChange: true,
      reloadFails: true,
    },
    {
      name: '後続の選択が確定した後で先の取得が失敗しても選択を保ち通知しない',
      folderChange: false,
      reloadFails: false,
    },
  ])('$name', async ({ folderChange, reloadFails }) => {
    const { root, linked, state, start } = await fixture();
    if (reloadFails) {
      // 初回の選択中に合成コミットを作る処理からは HEAD を再取得しない。
      await reuseUncommittedSnapshot(linked);
    }
    const api = await start(root);
    if (folderChange) {
      // 先の選択が作る監視を取得できるよう、起動時に唯一のルートの監視登録を待つ。
      await waitForWatcher(root);
    }
    const other = workspaceFolder((await repository()).directory, 1);
    const entered = deferred<void>();
    const release = deferred<void>();
    const head = gitMethods('head', [root, linked, other.uri.fsPath]);
    let linkedHeadRead = false;
    vi.spyOn(GitClient.prototype, 'head').mockImplementation(async function (this: GitClient) {
      if (this.root === linked) {
        if (!linkedHeadRead) {
          linkedHeadRead = true;
          entered.resolve();
          await release.promise;
          if (!folderChange) {
            throw new Error('追い越された取得の失敗');
          }
        } else if (reloadFails) {
          throw new Error('再読込の失敗');
        }
      }
      return head.get(this.root)!();
    });
    choose(linked);
    const first = commands.executeCommand('vsreview.selectRepository');
    await entered.promise;
    const releaseReload = deferred<void>();
    let previousWatcher: ReturnType<typeof watcherFor>;
    try {
      if (folderChange) {
        // フォルダ変更イベントは処理の完了を返さない。再読込を止めて、その後の監視の張り直しを待たせる。
        const reload = api.commitsTree.reload.bind(api.commitsTree);
        const reloading = vi.spyOn(api.commitsTree, 'reload').mockImplementationOnce(async (options) => {
          try {
            await reload(options);
          } finally {
            await releaseReload.promise;
          }
        });
        // 既知集合の変化によるエディタ同期まで待ってから、先の取得を解放する。
        commands.executeCommand.mockClear();
        workspace.workspaceFolders.push(other);
        foldersChanged.fire({ added: [other], removed: [] });
        await waitFor(() =>
          expect(commands.executeCommand).toHaveBeenCalledWith('setContext', 'vsreview.isReviewDocument', false),
        );
        await waitFor(() => expect(reloading).toHaveBeenCalled());
      } else {
        workspace.workspaceFolders.push(other);
        choose(other.uri.fsPath);
        await commands.executeCommand('vsreview.selectRepository');
      }
    } finally {
      release.resolve();
      try {
        await first;
        if (folderChange) {
          // 再読込の待機を解除する前に、張り直し前の監視を取得する。
          previousWatcher = watcherFor(linked);
          expect(previousWatcher).toBeDefined();
        }
      } finally {
        releaseReload.resolve();
      }
    }
    if (folderChange) {
      await waitForRewatch(previousWatcher!, [root, other.uri.fsPath, linked]);
    }
    if (reloadFails) {
      await waitFor(() => expect(window.showErrorMessage).toHaveBeenCalledExactlyOnceWith('VSReview: 再読込の失敗'));
      expect(state.get(key)).toBe(linked);
      expect(api.commitsTree.git?.root).toBe(linked);
    } else if (folderChange) {
      await waitFor(() => expect(state.get(key)).toBe(linked));
      expect(api.commitsTree.git?.root).toBe(linked);
    } else {
      await commands.executeCommand('vsreview.refresh');
      expect(api.commitsTree.git?.root).toBe(other.uri.fsPath);
      expect(state.get(key)).toBeUndefined();
    }
    if (!reloadFails) {
      expect(window.showErrorMessage).not.toHaveBeenCalled();
    }
  });

  it('フォルダ変更で戻り先が外れ、引き継いだ選択が失敗したら通常の候補を選び直す', async () => {
    const { linked, state, start, uri } = await fixture();
    const original = workspace.workspaceFolders[0]!;
    const other = workspaceFolder((await repository()).directory, 1);
    workspace.workspaceFolders.push(other);
    await state.update(key, linked);
    const api = await start(linked);
    // 選び直し前の監視を取得できるよう、起動時に最後に監視される外部 worktree の登録を待つ。
    await waitForWatcher(linked);

    const entered = deferred<void>();
    const release = deferred<void>();
    const releaseFallback = deferred<void>();
    const head = gitMethods('head', [original.uri.fsPath, linked, other.uri.fsPath]);
    let failed = false;
    vi.spyOn(GitClient.prototype, 'head').mockImplementation(async function (this: GitClient) {
      if (this.root === other.uri.fsPath) {
        if (!failed) {
          failed = true;
          entered.resolve();
          await release.promise;
          throw new Error('引き継いだ選択の失敗');
        }
        await releaseFallback.promise;
      }
      return head.get(this.root)!();
    });
    choose(other.uri.fsPath);
    const selected = commands.executeCommand('vsreview.selectRepository');
    await entered.promise;
    let previousWatcher: ReturnType<typeof watcherFor>;
    try {
      workspace.workspaceFolders = [other];
      foldersChanged.fire({ added: [], removed: [original] });
      // 一覧元の消失が反映されてから取得を失敗させ、外れたルートへの巻き戻しを再現する。
      await waitFor(async () => expect(await api.resolveDocumentRef(uri)).toBeUndefined());
    } finally {
      release.resolve();
      try {
        await selected;
        // 選び直しの待機を解除する前に、張り直し前の監視を取得する。
        previousWatcher = watcherFor(other.uri.fsPath);
        expect(previousWatcher).toBeDefined();
      } finally {
        releaseFallback.resolve();
      }
    }
    await waitFor(() => expect(api.commitsTree.git?.root).toBe(other.uri.fsPath));
    await waitForRewatch(previousWatcher!, [other.uri.fsPath]);
    expect(state.get(key)).toBeUndefined();
    expect(pick).toHaveBeenCalledOnce();
    expect(window.showErrorMessage).not.toHaveBeenCalled();
  });

  it.each([
    { name: '一覧元をワークスペースから外すと外部 worktree の保存値を消す', failed: false },
    { name: '無効な保存値の削除に失敗したら次のフォルダ変更で削除し直す', failed: true },
  ])('$name', async ({ failed }) => {
    const { linked, state, start, uri } = await fixture();
    await state.update(key, linked);
    const api = await start(linked);
    const previousWatcher = await waitForWatcher(linked);
    // ディスクに残った worktree も、一覧元がなくなれば許可を外す。
    if (failed) {
      vi.spyOn(state, 'update').mockRejectedValueOnce(new Error('削除失敗'));
    }
    const removed = workspace.workspaceFolders[0]!;
    const other = workspaceFolder((await repository()).directory);
    workspace.workspaceFolders = [other];
    foldersChanged.fire({ added: [other], removed: [removed] });
    await waitFor(() => expect(api.commitsTree.git?.root).toBe(other.uri.fsPath));
    await waitForRewatch(previousWatcher, [other.uri.fsPath]);
    expect(await api.resolveDocumentRef(uri)).toBeUndefined();
    if (failed) {
      expect(state.get(key)).toBe(linked);
      expect(window.showErrorMessage).toHaveBeenCalledExactlyOnceWith('VSReview: 削除失敗');
      // 自動選択による保存に頼らず、再検証そのものが削除を再試行する。
      const nextWatcher = watcherFor(other.uri.fsPath);
      expect(nextWatcher).toBeDefined();
      workspace.workspaceFolders = [];
      foldersChanged.fire({ added: [], removed: [other] });
      await waitFor(() => expect(api.commitsTree.git).toBeUndefined());
      await waitForRewatch(nextWatcher!, []);
      expect(window.showErrorMessage).toHaveBeenCalledOnce();
    }
    expect(state.get(key)).toBeUndefined();
  });

  it('先の書き込み中に次の選択が確定しても、最後に確定した選択を保存する', async () => {
    const { root, linked, state, start } = await fixture();
    const api = await start(root);
    const entered = deferred<void>();
    const release = deferred<void>();
    const update = state.update.bind(state);
    vi.spyOn(state, 'update').mockImplementationOnce(async (name, value) => {
      entered.resolve();
      await release.promise;
      await update(name, value);
    });
    choose(linked);
    const first = commands.executeCommand('vsreview.selectRepository');
    await entered.promise;
    choose(root);
    const second = commands.executeCommand('vsreview.selectRepository');
    try {
      await waitFor(() => expect(api.commitsTree.git?.root).toBe(root));
    } finally {
      release.resolve();
      await Promise.all([first, second]);
    }
    expect(state.get(key)).toBeUndefined();
  });
});
