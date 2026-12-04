import { expect, it } from 'vitest';
import { deferred, shownInputBox } from './fixtures';
import { window } from './vscodeMock';

it('前の入力欄が表示されていても、新しい入力欄が表示されるまで待つ', async () => {
  const previous = window.createInputBox();
  previous.show();
  const release = deferred<void>();
  const closed = deferred<void>();
  const shown = shownInputBox(async () => {
    await release.promise;
    const box = window.createInputBox();
    box.onDidHide(() => closed.resolve());
    box.show();
    await closed.promise;
  });
  release.resolve();
  const { box, pending } = await shown;
  expect(box).not.toBe(previous);
  box.hide();
  await pending;
});

it.each(['resolve', 'reject'] as const)('表示前のコマンドの %s で入力欄の待機を終える', async (outcome) => {
  const command = deferred<void>();
  const shown = shownInputBox(() => command.promise);
  const expected = outcome === 'resolve' ? '入力欄が表示されませんでした' : 'コマンドの失敗';
  const rejected = expect(shown).rejects.toThrow(expected);
  if (outcome === 'resolve') {
    command.resolve();
  } else {
    command.reject(new Error(expected));
  }
  await rejected;
});
