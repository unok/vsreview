import { describe, expect, it, vi } from 'vitest';
import { ExplanationPermissions, explanationPermissionKey } from '../src/ui/explanationPermissions';
import { RevisionArchivePermissions, archivePermissionKey } from '../src/ui/revisionArchivePermissions';
import { deferred, KeyedState } from './fixtures';
import { warning } from './vscodeMock';

async function partiallyFailingReset() {
  const state = new KeyedState();
  const first = explanationPermissionKey('/first', 'claude');
  const failed = explanationPermissionKey('/failed', 'claude');
  const remaining = explanationPermissionKey('/remaining', 'claude');
  // KeyedState.keys() が登録順に返すので、first を削除した後で失敗し、remaining は未処理になる。
  await state.update(first, true);
  await state.update(failed, false);
  await state.update(remaining, true);
  await state.update(archivePermissionKey('/failed'), true);
  const stateUpdate = state.update.bind(state);
  const error = new Error('許可の削除に失敗');
  let deletionError: Error | undefined = error;
  const update = vi.spyOn(state, 'update').mockImplementation((key, value) => {
    if (key === failed && value === undefined && deletionError) {
      const failure = deletionError;
      deletionError = undefined;
      return Promise.reject(failure);
    }
    return stateUpdate(key, value);
  });
  return { state, permissions: new ExplanationPermissions(state), error, update };
}

function failPersistenceOnce(state: KeyedState, persisted: KeyedState, error: Error): void {
  const update = state.update.bind(state);
  vi.spyOn(state, 'update')
    .mockImplementation(async (key, value) => {
      await update(key, value);
      await persisted.update(key, value);
    })
    .mockImplementationOnce(async (key, value) => {
      await update(key, value);
      throw error;
    });
}

describe('explanationPermissions', () => {
  it('外部の LLM サービスへの送信を確認し、許可を保存する', async () => {
    const state = new KeyedState();
    warning.mockResolvedValue('送信を許可');
    expect(await new ExplanationPermissions(state).allowed('/repo', 'claude')).toBe(true);
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(
        /\/repo .*外部の LLM サービス（claude）へ送ります。.*ワークスペースに保存され、リセットできます/,
      ),
      { modal: true },
      '送信を許可',
      '拒否',
    );
    expect(state.get(explanationPermissionKey('/repo', 'claude'))).toBe(true);
    expect(await new ExplanationPermissions(state).allowed('/repo', 'claude')).toBe(true);
    expect(warning).toHaveBeenCalledTimes(1);
  });
  it('拒否を記憶し、次の要求では確認しない', async () => {
    const state = new KeyedState();
    const permissions = new ExplanationPermissions(state);
    warning.mockResolvedValue('拒否');
    expect(await permissions.allowed('/repo', 'claude')).toBe(false);
    expect(await permissions.allowed('/repo', 'claude')).toBe(false);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(state.get(explanationPermissionKey('/repo', 'claude'))).toBe(false);
  });
  it('閉じたら記録せず、同時の確認は 1 回にまとめる', async () => {
    const state = new KeyedState();
    const permissions = new ExplanationPermissions(state);
    warning.mockResolvedValue(undefined);
    expect(await Promise.all([permissions.allowed('/repo', 'claude'), permissions.allowed('/repo', 'claude')])).toEqual(
      [false, false],
    );
    expect(warning).toHaveBeenCalledTimes(1);
    expect(state.keys()).toEqual([]);
  });
  it('リポジトリ × エージェントごとに独立し、キーに両方を含める', async () => {
    const state = new KeyedState();
    const permissions = new ExplanationPermissions(state);
    warning.mockResolvedValueOnce('送信を許可').mockResolvedValueOnce('拒否');
    expect(await permissions.allowed('/repo', 'claude')).toBe(true);
    expect(await permissions.allowed('/other', 'claude')).toBe(false);
    expect(explanationPermissionKey('/repo', 'claude')).not.toBe(explanationPermissionKey('/other', 'claude'));
    expect(explanationPermissionKey('/repo', 'claude')).toMatch(
      /^vsreview\.explanationPermission\.[a-f0-9]{64}\.claude$/,
    );
  });
  it('展開の許可と混ざらず、リセットはそれぞれの許可だけを消す', async () => {
    const state = new KeyedState();
    await state.update(archivePermissionKey('/repo'), true);
    await state.update('vsreview.comments', 'comments');
    const explanations = new ExplanationPermissions(state);
    // 展開を許可していても、解説の送信は別に確認する。
    warning.mockResolvedValue('拒否');
    expect(await explanations.allowed('/repo', 'claude')).toBe(false);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(await new RevisionArchivePermissions(state).allowed('/repo')).toBe(true);
    await explanations.reset();
    expect(state.keys().sort()).toEqual([archivePermissionKey('/repo'), 'vsreview.comments'].sort());
    await state.update(explanationPermissionKey('/repo', 'claude'), true);
    await new RevisionArchivePermissions(state).reset();
    expect(state.keys().sort()).toEqual([explanationPermissionKey('/repo', 'claude'), 'vsreview.comments'].sort());
  });
  it('denied は保存済みの拒否だけを true とし、確認を表示しない', async () => {
    const state = new KeyedState();
    const permissions = new ExplanationPermissions(state);
    expect(await permissions.denied('/repo', 'claude')).toBe(false);
    await state.update(explanationPermissionKey('/repo', 'claude'), true);
    expect(await permissions.denied('/repo', 'claude')).toBe(false);
    await state.update(explanationPermissionKey('/repo', 'claude'), false);
    expect(await permissions.denied('/repo', 'claude')).toBe(true);
    expect(await permissions.denied('/other', 'claude')).toBe(false);
    // リセットの完了を待たずに呼んでも、リセット後の値を返す。
    const resetting = permissions.reset();
    expect(await permissions.denied('/repo', 'claude')).toBe(false);
    await resetting;
    expect(warning).not.toHaveBeenCalled();
  });
  it('リセット後は再確認する', async () => {
    const state = new KeyedState();
    const permissions = new ExplanationPermissions(state);
    warning.mockResolvedValue('送信を許可');
    expect(await permissions.allowed('/repo', 'claude')).toBe(true);
    await permissions.reset();
    expect(state.keys()).toEqual([]);
    warning.mockResolvedValue('拒否');
    expect(await permissions.allowed('/repo', 'claude')).toBe(false);
    expect(warning).toHaveBeenCalledTimes(2);
  });
  it('要求の直後にリセットすると同じエージェントで再確認して回答を保存する', async () => {
    const state = new KeyedState();
    const key = explanationPermissionKey('/repo', 'claude');
    await state.update(key, false);
    const permissions = new ExplanationPermissions(state);
    warning.mockImplementation(() => {
      expect(state.get(key)).toBeUndefined();
      return Promise.resolve('送信を許可');
    });

    const allowed = permissions.allowed('/repo', 'claude');
    await permissions.reset();

    expect(await allowed).toBe(true);
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('外部の LLM サービス（claude）'),
      { modal: true },
      '送信を許可',
      '拒否',
    );
    expect(state.get(key)).toBe(true);
  });
  it('拒否の照会は直後に登録したリセットの完了まで待つ', async () => {
    const state = new KeyedState();
    await state.update(explanationPermissionKey('/repo', 'claude'), false);
    const permissions = new ExplanationPermissions(state);
    const deleting = deferred<void>();
    const release = deferred<void>();
    const update = state.update.bind(state);
    vi.spyOn(state, 'update').mockImplementationOnce(async (key, value) => {
      deleting.resolve();
      await release.promise;
      await update(key, value);
    });
    const denied = permissions.denied('/repo', 'claude');
    const reset = permissions.reset();
    await deleting.promise;
    try {
      const result = await Promise.race([denied, new Promise((resolve) => setImmediate(resolve, '処理中'))]);
      expect(result).toBe('処理中');
    } finally {
      release.resolve();
      await reset;
    }
    expect(await denied).toBe(false);
    expect(warning).not.toHaveBeenCalled();
  });
  it('リセットの途中で削除が失敗したら古い回答を使わず、保存できた新しい回答を次の要求で使う', async () => {
    const { state, permissions, error, update } = await partiallyFailingReset();
    await expect(permissions.reset()).rejects.toBe(error);
    expect(state.get(explanationPermissionKey('/first', 'claude'))).toBeUndefined();
    expect(state.get(explanationPermissionKey('/failed', 'claude'))).toBe(false);
    expect(state.get(explanationPermissionKey('/remaining', 'claude'))).toBe(true);
    expect(state.get(archivePermissionKey('/failed'))).toBe(true);
    expect(await permissions.denied('/first', 'claude')).toBe(false);
    expect(await permissions.denied('/failed', 'claude')).toBe(false);
    expect(await permissions.denied('/remaining', 'claude')).toBe(false);
    expect(warning).not.toHaveBeenCalled();
    warning.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValue('送信を許可');
    expect(await permissions.allowed('/first', 'claude')).toBe(false);
    expect(await permissions.allowed('/remaining', 'claude')).toBe(false);
    const saveError = new Error('再確認の回答を保存できない');
    update.mockRejectedValueOnce(saveError);
    await expect(permissions.allowed('/failed', 'claude')).rejects.toBe(saveError);
    expect(await permissions.denied('/failed', 'claude')).toBe(false);
    expect(await permissions.allowed('/failed', 'claude')).toBe(true);
    expect(state.get(explanationPermissionKey('/failed', 'claude'))).toBe(true);
    expect(await permissions.allowed('/failed', 'claude')).toBe(true);
    expect(warning).toHaveBeenCalledTimes(4);
  });
  it('リセットの削除が失敗しても、処理中に受けた要求と拒否の照会は古い回答を使わない', async () => {
    const state = new KeyedState();
    await state.update(explanationPermissionKey('/repo', 'claude'), true);
    await state.update(explanationPermissionKey('/other', 'claude'), false);
    const permissions = new ExplanationPermissions(state);
    const deleting = deferred<void>();
    const release = deferred<void>();
    const error = new Error('許可の削除に失敗');
    vi.spyOn(state, 'update').mockImplementationOnce(() => {
      deleting.resolve();
      return release.promise;
    });
    warning.mockResolvedValue(undefined);
    const reset = expect(permissions.reset()).rejects.toBe(error);
    await deleting.promise;
    const answers = Promise.all([permissions.allowed('/repo', 'claude'), permissions.denied('/other', 'claude')]);
    release.reject(error);
    await Promise.all([reset, expect(answers).resolves.toEqual([false, false])]);
    expect(warning).toHaveBeenCalledTimes(1);
  });
  it('部分失敗の後に再確認で拒否すると、拒否の照会は true を返す', async () => {
    const { state, permissions, error } = await partiallyFailingReset();
    await expect(permissions.reset()).rejects.toBe(error);
    expect(await permissions.denied('/failed', 'claude')).toBe(false);
    warning.mockResolvedValue('拒否');
    expect(await permissions.allowed('/failed', 'claude')).toBe(false);
    expect(state.get(explanationPermissionKey('/failed', 'claude'))).toBe(false);
    expect(await permissions.denied('/failed', 'claude')).toBe(true);
    expect(warning).toHaveBeenCalledTimes(1);
  });
  it('失敗後にリセットをやり直すと残った回答も削除する', async () => {
    const { state, permissions, error } = await partiallyFailingReset();
    await expect(permissions.reset()).rejects.toBe(error);
    await expect(permissions.reset()).resolves.toBeUndefined();
    expect(state.keys()).toEqual([archivePermissionKey('/failed')]);
    await expect(permissions.denied('/first', 'claude')).resolves.toBe(false);
    await expect(permissions.denied('/failed', 'claude')).resolves.toBe(false);
    await expect(permissions.denied('/remaining', 'claude')).resolves.toBe(false);
    expect(warning).not.toHaveBeenCalled();
    warning.mockResolvedValue('拒否');
    expect(await permissions.allowed('/failed', 'claude')).toBe(false);
    expect(await permissions.denied('/failed', 'claude')).toBe(true);
    expect(await permissions.allowed('/remaining', 'claude')).toBe(false);
    expect(warning).toHaveBeenCalledTimes(2);
  });
  it('メモリ上だけ削除された回答も次のリセットで永続側から削除する', async () => {
    const state = new KeyedState();
    const persisted = new KeyedState();
    const key = explanationPermissionKey('/repo', 'claude');
    await state.update(key, true);
    await persisted.update(key, true);
    const error = new Error('削除の永続化に失敗');
    failPersistenceOnce(state, persisted, error);
    const permissions = new ExplanationPermissions(state);
    await expect(permissions.reset()).rejects.toBe(error);
    expect(state.keys()).toEqual([]);
    expect(persisted.get(key)).toBe(true);
    await expect(permissions.reset()).resolves.toBeUndefined();
    expect(persisted.get(key)).toBeUndefined();
  });
  it.each([
    { answer: '送信を許可', cached: true, retry: '拒否', saved: false },
    { answer: '拒否', cached: false, retry: '送信を許可', saved: true },
  ])('$answer がメモリに残っても永続化に失敗したら再確認する', async ({ answer, cached, retry, saved }) => {
    const state = new KeyedState();
    const persisted = new KeyedState();
    const key = explanationPermissionKey('/repo', 'claude');
    const error = new Error('回答の永続化に失敗');
    failPersistenceOnce(state, persisted, error);
    const permissions = new ExplanationPermissions(state);
    warning.mockResolvedValueOnce(answer).mockResolvedValueOnce(retry);

    await expect(permissions.allowed('/repo', 'claude')).rejects.toBe(error);
    expect(state.get(key)).toBe(cached);
    expect(persisted.get(key)).toBeUndefined();
    expect(await permissions.denied('/repo', 'claude')).toBe(false);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(await permissions.allowed('/repo', 'claude')).toBe(saved);
    expect(persisted.get(key)).toBe(saved);
    expect(await permissions.allowed('/repo', 'claude')).toBe(saved);
    expect(warning).toHaveBeenCalledTimes(2);
  });
  it('展開の許可の保存キーは変わらない', () => {
    expect(archivePermissionKey('/repo')).toMatch(/^vsreview\.archivePermission\.[a-f0-9]{64}$/);
    expect(archivePermissionKey('/repo', { number: 12, head: 'a'.repeat(40) })).toMatch(
      /^vsreview\.archivePermission\.[a-f0-9]{64}\.pr\.12\.a{40}$/,
    );
  });
});
