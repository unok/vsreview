import { describe, expect, it, vi } from 'vitest';
import { showError, showInfo, showWarning, confirmClear, showStatus } from '../src/ui/common';
import { window, warning } from './vscodeMock';
import { waitFor } from './fixtures';

describe('common', () => {
  it('リンク以外の記号とステータスはそのまま表示する', () => {
    const text = 'node_modules \\ ` * _ < > ! (x) [x]';
    showInfo(text);
    expect(window.showInformationMessage).toHaveBeenCalledWith(`VSReview: ${text}`);
    showStatus('[x](command:y)');
    expect(window.setStatusBarMessage).toHaveBeenCalledWith('VSReview: [x](command:y)', 5000);
    showInfo('\\[x](command:y)');
    expect(window.showInformationMessage).toHaveBeenLastCalledWith('VSReview: \\[x]\\(command:y)');
  });
  it.each(['[a[b]](command:x)', '[a](x) [b](command:y)', '[a\nb](command:z)'])(
    '入れ子・複数・改行のリンク %s も無効化する',
    (text) => {
      showInfo(text);
      expect(window.showInformationMessage).toHaveBeenLastCalledWith(`VSReview: ${text.replace(/\]\(/g, ']\\(')}`);
    },
  );
  it('履歴のファイル名をリンクやコマンドリンクとして解釈させない', async () => {
    const path = '[修正](command:workbench.action.terminal.sendSequence)/x';
    const escaped = 'VSReview: [修正]\\(command:workbench.action.terminal.sendSequence)/x';
    showError(new Error(path));
    showInfo(path);
    await showWarning(path);
    expect(window.showErrorMessage).toHaveBeenCalledWith(escaped);
    expect(window.showInformationMessage).toHaveBeenCalledWith(escaped);
    expect(warning).toHaveBeenCalledWith(escaped, {});
    warning.mockResolvedValue('全削除');
    expect(await confirmClear(path)).toBe(true);
    expect(warning).toHaveBeenLastCalledWith(`VSReview: ${path}`, { modal: true }, '全削除');
  });

  it('ボタン付きの通知でも本文のリンク表記を無効化する', () => {
    const action = { label: '解説ビューを開く', run: vi.fn(async () => {}) };
    showInfo('[対象](command:y) の解説を保存しました', action);
    showError(new Error('[対象](command:y) を保存できません'), action);
    expect(window.showInformationMessage).toHaveBeenCalledExactlyOnceWith(
      'VSReview: [対象]\\(command:y) の解説を保存しました',
      '解説ビューを開く',
    );
    expect(window.showErrorMessage).toHaveBeenCalledExactlyOnceWith(
      'VSReview: [対象]\\(command:y) を保存できません',
      '解説ビューを開く',
    );
  });

  describe.each([
    ['情報通知', showInfo, window.showInformationMessage],
    ['エラー通知', showError, window.showErrorMessage],
  ] as const)('%sのボタン', (_, show, message) => {
    it('選択した処理を一度実行する', async () => {
      const run = vi.fn(async () => {});
      message.mockResolvedValueOnce('開く');
      show('対象', { label: '開く', run });
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
    });

    it('閉じたときは処理を実行しない', async () => {
      const run = vi.fn(async () => {});
      message.mockResolvedValueOnce(undefined);
      show('対象', { label: '開く', run });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(run).not.toHaveBeenCalled();
    });

    it('処理が失敗したときは一度ログに記録し、再通知しない', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      message.mockResolvedValueOnce('開く');
      show('対象', { label: '開く', run: () => Promise.reject(new Error('処理に失敗しました')) });
      await waitFor(() =>
        expect(log).toHaveBeenCalledExactlyOnceWith('VSReview: 通知の処理に失敗しました', '処理に失敗しました'),
      );
      expect(window.showInformationMessage.mock.calls.length + window.showErrorMessage.mock.calls.length).toBe(1);
    });
  });
});
