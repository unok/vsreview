import * as assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import * as vscode from 'vscode';
import { comparisonKey } from '../src/core/comparisons';
import type { ReviewApi } from '../src/extension';
import { resolveExecutable } from '../src/git/executable.mts';
import type { CommitNode } from '../src/ui/trees';
import { poll } from './timeouts';
import { clickWorkbenchElement, evaluateWorkbench, visibleElementExpression } from './workbench';

const explainedLabel = /(?:^| · )解説あり(?: · |$)/u;

export async function checkExplanations(
  api: ReviewApi,
  commit: Extract<CommitNode, { kind: 'commit' }>,
  main: Extract<CommitNode, { kind: 'file' }>,
  nested: Extract<CommitNode, { kind: 'file' }>,
): Promise<void> {
  const executable = process.env.VSREVIEW_E2E_CLAUDE;
  const log = process.env.VSREVIEW_E2E_CLAUDE_LOG;
  assert.ok(executable && log, 'テスト用 claude が設定されていません');
  assert.equal(await realpath(resolveExecutable('claude')), await realpath(executable));

  const expectedComparison = comparisonKey(main);
  const initial = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(initial instanceof vscode.TabInputTextDiff, '生成前に別の差分が開いていません');
  const initialRef = await api.resolveDocumentRef(initial.modified);
  assert.ok(initialRef);
  assert.notEqual(comparisonKey(initialRef), expectedComparison);
  // 初回の解決前は getExplanationView() が undefined なので、一度開いてから閉じる。
  await vscode.commands.executeCommand('vsreview.explanation.focus');
  await poll(
    () => Promise.resolve(api.getExplanationView()?.visible === true ? true : undefined),
    '生成前に Explanation ビューを開けませんでした',
  );
  await vscode.commands.executeCommand('workbench.action.closePanel');
  await poll(
    () => Promise.resolve(api.getExplanationView()?.visible === false ? true : undefined),
    '生成前にパネルを閉じられませんでした',
  );
  await vscode.commands.executeCommand('notifications.clearAll');
  await vscode.commands.executeCommand('vsreview.generateExplanation', commit);
  await vscode.commands.executeCommand('notifications.showList');
  const assertPanelClosed = async () => {
    const active = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    assert.ok(active instanceof vscode.TabInputTextDiff);
    assert.equal(active.original.toString(), initial.original.toString(), '通知を押す前に差分が切り替わりました');
    assert.equal(active.modified.toString(), initial.modified.toString(), '通知を押す前に差分が切り替わりました');
    assert.equal(api.getExplanationView()?.visible, false, '通知を押す前に Explanation ビューが開きました');
    assert.equal(
      await evaluateWorkbench<boolean>(
        `document.getElementById('workbench.parts.panel')?.checkVisibility({ visibilityProperty: true })`,
      ),
      false,
      '通知を押す前にパネルが見つからないか、開いています',
    );
  };
  try {
    await assertPanelClosed();
    const prefix = `VSReview: ${commit.commit.hash.slice(0, 8)} の解説を保存しました`;
    await clickWorkbenchElement(
      visibleElementExpression(
        `Array.from(document.querySelectorAll('.notifications-center .notification-list-item'))
          .filter(item => item.getClientRects().length
            && item.querySelector('.notification-list-item-icon.codicon-info')
            && item.querySelector('.notification-list-item-message')?.textContent?.startsWith(${JSON.stringify(prefix)}))
          .flatMap(item => Array.from(item.querySelectorAll('.notification-list-item-buttons-container .monaco-button')))
          .find(button => button.textContent.trim() === '解説ビューを開く')`,
        '解説を保存した通知のボタンが表示されませんでした',
      ),
      'left',
      undefined,
      assertPanelClosed,
    );
    await poll(
      () => Promise.resolve(api.getExplanationView()?.visible === true ? true : undefined),
      '通知のボタンで Explanation ビューが開きませんでした',
    );
  } finally {
    await vscode.commands.executeCommand('notifications.hideList');
  }
  const invocation = JSON.parse(await readFile(log, 'utf8')) as {
    args: string[];
    cwd: string;
    entries: string[];
    prompt: string;
    fileCount: number;
  };
  assert.deepEqual(invocation.args, [
    '-p',
    '--safe-mode',
    '--tools',
    '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--permission-prompts',
    'none',
    '--output-format',
    'text',
  ]);
  assert.ok(invocation.fileCount > 0, 'テスト用 claude がプロンプトからファイルの ID とパスを読み取れませんでした');
  assert.match(invocation.prompt, /^\+console\.log\(greet\('review'\)\);$/mu, 'main.ts の追加行が送信されていません');
  const fromRepo = relative(await realpath(commit.repo), invocation.cwd);
  assert.ok(fromRepo === '..' || fromRepo.startsWith(`..${sep}`) || isAbsolute(fromRepo), invocation.cwd);
  assert.deepEqual(invocation.entries, []);
  await poll(() => {
    const description = api.commitsTree.getTreeItem(main).description;
    return Promise.resolve(typeof description === 'string' && explainedLabel.test(description) ? true : undefined);
  }, 'main.ts のツリーに「解説あり」と表示されませんでした');

  const firstExplained = await poll(() => {
    const view = api.getExplanationView();
    return Promise.resolve(
      view?.visible &&
        view.comparison === expectedComparison &&
        view.path === 'deleted.ts' &&
        view.state === 'explained'
        ? view
        : undefined,
    );
  }, '解説ビューに最初のファイル deleted.ts の解説が表示されませんでした');
  assert.match(firstExplained.html, /<p>deleted\.ts の差分を読みました。<\/p>/u);
  const opened = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(opened instanceof vscode.TabInputTextDiff, '通知を押しても対象の差分が開きませんでした');
  const openedRef = await api.resolveDocumentRef(opened.original);
  assert.ok(openedRef);
  assert.equal(comparisonKey(openedRef), expectedComparison);
  assert.equal(openedRef.file.path, 'deleted.ts');

  await vscode.commands.executeCommand('vsreview.openDiff', main);
  const explained = await poll(() => {
    const view = api.getExplanationView();
    return Promise.resolve(
      view?.visible && view.path === main.file.path && view.state === 'explained' ? view : undefined,
    );
  }, '解説ビューに main.ts の解説が表示されませんでした');
  assert.match(explained.html, /<h2>テスト用の解説<\/h2>/u);
  assert.match(explained.html, /<p>main\.ts の差分を読みました。<\/p>/u);

  await vscode.commands.executeCommand('workbench.action.closePanel');
  await poll(
    () => Promise.resolve(api.getExplanationView()?.visible === false ? true : undefined),
    '下部パネルを閉じても解説ビューが表示されています',
  );
  await vscode.commands.executeCommand('vsreview.explanation.focus');
  await clickWorkbenchElement(
    visibleElementExpression(
      `Array.from(document.querySelector('#active-frame')?.contentDocument?.querySelectorAll('a[href^="command:vsreview.openExplanationDiff?"]') ?? [])
        .find(link => link.textContent === 'src/ui/nested.ts')`,
      '解説の差分リンクが Webview に表示されませんでした',
    ),
    'left',
    'iframe.webview',
  );
  const skipped = await poll(() => {
    const view = api.getExplanationView();
    return Promise.resolve(
      view?.visible && view.path === nested.file.path && view.state === 'skipped' ? view : undefined,
    );
  }, '空白の出力を返したファイルに解説なしの理由が表示されませんでした');
  assert.equal(skipped.comparison, explained.comparison);
  assert.match(skipped.html, /出力が不正のため解説なし/u);
  assert.doesNotMatch(String(api.commitsTree.getTreeItem(nested).description ?? ''), explainedLabel);
}

export async function checkExplanationFailure(
  api: ReviewApi,
  commit: Extract<CommitNode, { kind: 'commit' }>,
  main: Extract<CommitNode, { kind: 'file' }>,
): Promise<void> {
  await vscode.commands.executeCommand('vsreview.openDiff', main);
  await vscode.commands.executeCommand('vsreview.explanation.focus');
  // 拡張ホストと同じプロセスで実行され、runAgent が process.env を子プロセスに渡す。
  process.env.VSREVIEW_E2E_CLAUDE_FAILURE = '1';
  try {
    await vscode.commands.executeCommand('vsreview.generateExplanation', commit);
  } finally {
    delete process.env.VSREVIEW_E2E_CLAUDE_FAILURE;
  }
  const failed = await poll(() => {
    const view = api.getExplanationView();
    return Promise.resolve(view?.visible && view.path === main.file.path && view.failure ? view : undefined);
  }, '生成の失敗が解説ビューに表示されませんでした');
  assert.equal(failed.state, 'none');
  assert.match(failed.html, /最後の解説生成に失敗しました。 claude が終了コード 7 で失敗しました: テスト用の失敗/u);
}
