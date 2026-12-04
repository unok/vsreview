import { describe, expect, it, vi } from 'vitest';
import { RevisionArchivePermissions, archivePermissionKey } from '../src/ui/revisionArchivePermissions';
import { deferred, KeyedState } from './fixtures';
import { warning } from './vscodeMock';

describe('revisionArchivePermissions', () => {
  it('要求の直後に登録したリセットを待ってから再確認する', async () => {
    const state = new KeyedState();
    const key = archivePermissionKey('/repo');
    await state.update(key, true);
    const permissions = new RevisionArchivePermissions(state);
    const deleting = deferred<void>();
    const release = deferred<void>();
    const update = state.update.bind(state);
    vi.spyOn(state, 'update').mockImplementationOnce(async (key, value) => {
      deleting.resolve();
      await release.promise;
      await update(key, value);
    });
    warning.mockResolvedValue('拒否');
    const allowed = permissions.allowed('/repo');
    const reset = permissions.reset();
    const concurrent = permissions.allowed('/repo');
    await deleting.promise;
    try {
      const result = await Promise.race([allowed, new Promise((resolve) => setImmediate(resolve, '処理中'))]);
      expect(result).toBe('処理中');
      const concurrentResult = await Promise.race([
        concurrent,
        new Promise((resolve) => setImmediate(resolve, '処理中')),
      ]);
      expect(concurrentResult).toBe('処理中');
      expect(warning).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await reset;
    }
    expect(await allowed).toBe(false);
    expect(await concurrent).toBe(false);
    expect(warning).toHaveBeenCalledTimes(1);
  });
  it('先行リセットを待つ要求は後続リセットで追加のキーが消えるまで待つ', async () => {
    const state = new KeyedState();
    await state.update(archivePermissionKey('/other'), true);
    const permissions = new RevisionArchivePermissions(state);
    const deletingFirst = deferred<void>();
    const deletingSecond = deferred<void>();
    const releaseFirst = deferred<void>();
    const releaseSecond = deferred<void>();
    const update = state.update.bind(state);
    vi.spyOn(state, 'update')
      .mockImplementationOnce(async (key, value) => {
        deletingFirst.resolve();
        await releaseFirst.promise;
        await update(key, value);
      })
      .mockImplementationOnce(async (key, value) => {
        deletingSecond.resolve();
        await releaseSecond.promise;
        await update(key, value);
      });
    warning.mockResolvedValue(undefined);
    const first = permissions.reset();
    await deletingFirst.promise;
    const allowed = permissions.allowed('/repo');
    // 先行リセットが対象キーを取得した後に、後続リセットだけが消せるキーを追加する。
    await update(archivePermissionKey('/repo'), true);
    const second = permissions.reset();
    releaseFirst.resolve();
    await deletingSecond.promise;
    try {
      const result = await Promise.race([allowed, new Promise((resolve) => setImmediate(resolve, '処理中'))]);
      expect(result).toBe('処理中');
      expect(warning).not.toHaveBeenCalled();
    } finally {
      releaseSecond.resolve();
      await Promise.all([first, second]);
    }
    expect(await allowed).toBe(false);
    expect(warning).toHaveBeenCalledTimes(1);
  });
  it('リセット中の要求は古い保存済み許可を使わず、削除後に再確認する', async () => {
    const state = new KeyedState();
    await state.update(archivePermissionKey('/repo'), true);
    const permissions = new RevisionArchivePermissions(state);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const update = state.update.bind(state);
    vi.spyOn(state, 'update').mockImplementationOnce(async (key, value) => {
      await gate;
      await update(key, value);
    });
    const reset = permissions.reset();
    warning.mockResolvedValue('拒否');
    const allowed = permissions.allowed('/repo');
    try {
      const result = await Promise.race([allowed, new Promise((resolve) => setImmediate(resolve, '処理中'))]);
      expect(result).toBe('処理中');
      expect(warning).not.toHaveBeenCalled();
    } finally {
      release();
      await reset;
    }
    expect(await allowed).toBe(false);
    expect(warning).toHaveBeenCalledTimes(1);
  });
  it('外部 PR の許可を head ごとに確認する', async () => {
    const permissions = new RevisionArchivePermissions(new KeyedState());
    warning.mockResolvedValue('許可');
    expect(await permissions.allowed('/repo', { number: 12, head: 'a'.repeat(40) })).toBe(true);
    expect(await permissions.allowed('/repo', { number: 12, head: 'a'.repeat(40) })).toBe(true);
    warning.mockResolvedValue('拒否');
    expect(await permissions.allowed('/repo', { number: 12, head: 'b'.repeat(40) })).toBe(false);
    expect(warning).toHaveBeenCalledTimes(2);
  });
  it('確認中のリセット後は回答を保存せず再確認する', async () => {
    const state = new KeyedState();
    const permissions = new RevisionArchivePermissions(state);
    let answer!: (value: string) => void;
    warning.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          answer = resolve;
        }),
    );
    const pending = permissions.allowed('/repo');
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    await permissions.reset();
    answer('許可');
    expect(await pending).toBe(false);
    expect(state.get(archivePermissionKey('/repo'))).toBeUndefined();
    warning.mockResolvedValue('許可');
    expect(await permissions.allowed('/repo')).toBe(true);
    expect(warning).toHaveBeenCalledTimes(2);
  });
  it('保存済みの値も再読取し、キャッシュに残さない', async () => {
    const state = new KeyedState();
    const permissions = new RevisionArchivePermissions(state);
    await state.update(archivePermissionKey('/repo'), true);
    expect(await permissions.allowed('/repo')).toBe(true);
    await state.update(archivePermissionKey('/repo'), false);
    expect(await permissions.allowed('/repo')).toBe(false);
    expect(warning).not.toHaveBeenCalled();
  });
  it('同時の確認を共有し、閉じた場合は次の要求で再確認する', async () => {
    const state = new KeyedState();
    const permissions = new RevisionArchivePermissions(state);
    warning.mockResolvedValue(undefined);
    expect(await Promise.all([permissions.allowed('/repo'), permissions.allowed('/repo')])).toEqual([false, false]);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(state.get(archivePermissionKey('/repo'))).toBeUndefined();
    warning.mockResolvedValue('許可');
    expect(await permissions.allowed('/repo')).toBe(true);
    expect(warning).toHaveBeenCalledTimes(2);
  });
  it('リセットは許可と拒否だけを消し、比較とコメントを保つ', async () => {
    const state = new KeyedState();
    await state.update(archivePermissionKey('/repo'), true);
    await state.update(archivePermissionKey('/repo', { number: 12, head: 'a'.repeat(40) }), false);
    await state.update('vsreview.archiveContexts', ['saved']);
    await state.update('vsreview.comments', 'comments');
    await new RevisionArchivePermissions(state).reset();
    expect(state.keys().sort()).toEqual(['vsreview.archiveContexts', 'vsreview.comments']);
    expect(state.get('vsreview.archiveContexts')).toEqual(['saved']);
    expect(state.get('vsreview.comments')).toBe('comments');
  });
  it('回答の保存中にリセットすると保存済みの回答を消し、元の要求は false を返す', async () => {
    const state = new KeyedState();
    const key = archivePermissionKey('/repo');
    const permissions = new RevisionArchivePermissions(state);
    const saving = deferred<void>();
    const release = deferred<void>();
    const update = state.update.bind(state);
    vi.spyOn(state, 'update').mockImplementationOnce(async (key, value) => {
      saving.resolve();
      await release.promise;
      await update(key, value);
    });
    warning.mockResolvedValue('許可');
    const allowed = permissions.allowed('/repo');
    await saving.promise;
    const reset = permissions.reset();
    release.resolve();
    expect(await allowed).toBe(false);
    await reset;
    expect(state.get(key)).toBeUndefined();
    expect(await permissions.allowed('/repo')).toBe(true);
    expect(warning).toHaveBeenCalledTimes(2);
  });
  it('対象キーがないリセットは保存領域を更新しない', async () => {
    const state = new KeyedState();
    await state.update('vsreview.comments', 'comments');
    const update = vi.spyOn(state, 'update');
    await expect(new RevisionArchivePermissions(state).reset()).resolves.toBeUndefined();
    expect(update).not.toHaveBeenCalled();
    expect(state.get('vsreview.comments')).toBe('comments');
  });
  it.each(['true', null])('保存値が %j なら未回答として確認する', async (saved) => {
    const state = new KeyedState();
    const permissions = new RevisionArchivePermissions(state);
    // KeyedState の get は null を既定値に置き換えるので、保存領域が返す値をここで指定する。
    const get = vi.spyOn(state, 'get').mockReturnValue(saved);
    warning.mockResolvedValue('許可');
    expect(await permissions.allowed('/repo')).toBe(true);
    expect(warning).toHaveBeenCalledTimes(1);
    get.mockRestore();
    expect(state.get(archivePermissionKey('/repo'))).toBe(true);
  });
  it('回答の保存に失敗した後は再確認できる', async () => {
    const state = new KeyedState();
    const error = new Error('回答の保存に失敗');
    vi.spyOn(state, 'update').mockRejectedValueOnce(error);
    const permissions = new RevisionArchivePermissions(state);
    warning.mockResolvedValue('許可');
    await expect(permissions.allowed('/repo')).rejects.toBe(error);
    expect(state.get(archivePermissionKey('/repo'))).toBeUndefined();
    expect(await permissions.allowed('/repo')).toBe(true);
    expect(state.get(archivePermissionKey('/repo'))).toBe(true);
    expect(warning).toHaveBeenCalledTimes(2);
  });
  it('リセット前の確認を閉じてもリセット後の同時確認を共有する', async () => {
    const state = new KeyedState();
    await state.update(archivePermissionKey('/other'), true);
    const permissions = new RevisionArchivePermissions(state);
    const oldAnswer = deferred<string | undefined>();
    const newAnswer = deferred<string | undefined>();
    warning.mockReturnValueOnce(oldAnswer.promise).mockReturnValueOnce(newAnswer.promise);
    const old = permissions.allowed('/repo');
    await vi.waitFor(() => expect(warning).toHaveBeenCalledTimes(1));
    expect(await permissions.allowed('/other')).toBe(true);
    await permissions.reset();
    const first = permissions.allowed('/repo');
    await vi.waitFor(() => expect(warning).toHaveBeenCalledTimes(2));
    oldAnswer.resolve(undefined);
    expect(await old).toBe(false);
    const second = permissions.allowed('/repo');
    await new Promise<void>((resolve) => setImmediate(resolve));
    newAnswer.resolve('許可');
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(warning).toHaveBeenCalledTimes(2);
  });
});
