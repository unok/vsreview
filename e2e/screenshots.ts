import * as assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';
import {
  E2E_PULL_REQUEST_NUMBER,
  SCREENSHOT_ADDITIONAL_PULL_REQUEST_NUMBER,
  SCREENSHOT_EXPLANATION_BODY,
  SCREENSHOT_FILENAMES,
  SCREENSHOT_REVIEW_LINE,
} from '../fixtures/e2eFixtures.mts';
import type { ReviewApi } from '../src/extension';
import type { CommitNode } from '../src/ui/trees';
import { clickCommentInput, clickCommentSaveButton, createCommentInput } from './commentInput';
import { assertScreenshotPng } from './screenshotPng';
import { poll, waitForActiveEditor } from './timeouts';
import {
  captureWorkbenchPng,
  clickWorkbenchElement,
  evaluateWorkbench,
  evaluateWorkbenchWebview,
  moveWorkbenchPointerAway,
  paneExpression,
  paneRowExpression,
  visibleElementExpression,
} from './workbench';

const mainPath = 'main.ts';
const commentBody = '空文字もテストしてください。';
// Files の変更前・変更後のルート名と PR の番号・件名を読める幅。
const minimumSidebarWidth = 295;

async function collapsePane(title: string): Promise<void> {
  const header = `(${paneExpression(title)})?.querySelector('.pane-header')`;
  const expanded = await evaluateWorkbench<boolean>(`${header}?.getAttribute('aria-expanded') === 'true'`);
  if (expanded) {
    await clickWorkbenchElement(visibleElementExpression(header, `${title} の見出しが表示されませんでした`));
    await poll(
      () => evaluateWorkbench(`${header}?.getAttribute('aria-expanded') === 'false' || undefined`),
      `${title} が折りたたまれませんでした`,
    );
  }
}

async function expandRow(title: string, selector: string): Promise<void> {
  await clickWorkbenchElement(
    visibleElementExpression(
      `${paneRowExpression(title, selector)}?.querySelector('.monaco-tl-twistie.collapsed')`,
      `${title} の折りたたまれた行が見つかりませんでした`,
    ),
  );
}

async function openDiff(node: Extract<CommitNode, { kind: 'file' }>): Promise<vscode.TextEditor> {
  await vscode.commands.executeCommand('vsreview.openDiff', node);
  await vscode.commands.executeCommand('workbench.action.closeOtherEditors');
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert.ok(input instanceof vscode.TabInputTextDiff);
  await vscode.commands.executeCommand('workbench.action.compareEditor.focusPrimarySide');
  await waitForActiveEditor(input.modified, `${node.file.path} の差分が表示されませんでした`);
  const editor = vscode.window.activeTextEditor;
  assert.ok(editor);
  return editor;
}

function fileBadgeExpression(rootExpression: string, filename: string, badge: string): string {
  return `(() => {
    const root = ${rootExpression};
    for (let row = root?.nextElementSibling; row && row.getAttribute('aria-level') !== '1'; row = row.nextElementSibling) {
      if (row.getAttribute('aria-level') !== '2' || row.querySelector('.label-name')?.textContent !== ${JSON.stringify(filename)}) {
        continue;
      }
      const label = row.querySelector('.monaco-icon-label.monaco-decoration-text-badge');
      if (!label) {
        return;
      }
      const decoration = getComputedStyle(label, '::after');
      return decoration.content === ${JSON.stringify(JSON.stringify(badge))} && decoration.display !== 'none' ? label : undefined;
    }
  })()`;
}

async function takeScreenshot(
  directory: string,
  filename: string,
  elementExpressions: string[],
  elementsDescription = '撮影に必要な要素',
): Promise<void> {
  await moveWorkbenchPointerAway();
  await poll(async () => {
    const width = await evaluateWorkbench<number>("document.getElementById('workbench.parts.sidebar')?.clientWidth");
    if (width !== undefined && width >= minimumSidebarWidth) {
      return true;
    }
    // サイズのコマンドはフォーカス先に作用する。Explanation にフォーカスしていてもサイドバー自体を広げる。
    await vscode.commands.executeCommand('workbench.action.focusSideBar');
    await vscode.commands.executeCommand('workbench.action.increaseViewSize');
  }, 'サイドバーをリストが読める幅に調整できませんでした');
  const blocked =
    '.notifications-toasts.visible, .notifications-center.visible, .monaco-hover, .context-view, .codicon-modifier-spin';
  const privatePaths = [dirname(directory), homedir()];
  await poll(async () => {
    await vscode.commands.executeCommand('notifications.clearAll');
    return evaluateWorkbench<boolean>(`(() => {
        const visible = element => element?.checkVisibility({ visibilityProperty: true, opacityProperty: true });
        return [...document.querySelectorAll(${JSON.stringify(blocked)})].every(element => !visible(element))
          && !${JSON.stringify(privatePaths)}.some(path => document.body.innerText.includes(path))
          && [${elementExpressions.join(',\n')}].every(visible) || undefined;
      })()`);
  }, `${filename} の${elementsDescription}が表示されませんでした`);
  // 描画条件を満たした DOM がコンポジターに届いてからキャプチャする。
  await evaluateWorkbench(
    'document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))',
  );
  const png = await captureWorkbenchPng();
  assertScreenshotPng(png);
  await writeFile(join(directory, filename), png, { flag: 'wx' });
}

export async function run(): Promise<void> {
  const directory = process.env.VSREVIEW_E2E_SCREENSHOT_DIR;
  const result = process.env.VSREVIEW_E2E_RESULT;
  assert.ok(directory && result, '撮影先と実行結果のパスが必要です');
  try {
    await takeScreenshots(directory);
  } catch (error) {
    await writeFile(result, JSON.stringify({ status: 'failed', error: String(error) }));
    throw error;
  }
  await writeFile(result, JSON.stringify({ status: 'passed' }));
}

async function takeScreenshots(directory: string): Promise<void> {
  const extension = vscode.extensions.getExtension<ReviewApi>('vsreview.vsreview');
  assert.ok(extension);
  const api = await extension.activate();

  await vscode.commands.executeCommand('vsreview.commits.focus');
  await vscode.commands.executeCommand('vsreview.showFileList');
  const commit = await poll(async () => {
    const nodes = await api.commitsTree.getChildren();
    return nodes.find((node) => node.kind === 'commit');
  }, '撮影用のコミットが見つかりませんでした');
  const commitMain = (await api.commitsTree.getChildren(commit)).find(
    (node) => node.kind === 'file' && node.file.path === mainPath,
  );
  assert.ok(commitMain?.kind === 'file');
  await expandRow('Commits', `[aria-label^="${commit.commit.hash}"]`);
  await collapsePane('Pull Requests');
  const editor = await openDiff(commitMain);
  const offset = editor.document.getText().indexOf(SCREENSHOT_REVIEW_LINE);
  assert.ok(offset >= 0, '撮影用の差分にコメント対象の行がありません');
  const line = editor.document.lineAt(editor.document.positionAt(offset).line);
  editor.selection = new vscode.Selection(line.range.start, line.range.end);
  const draft = await createCommentInput();
  await clickCommentInput(draft.uri);
  await vscode.commands.executeCommand('type', { text: commentBody });
  await poll(
    () => Promise.resolve(draft.getText() === commentBody ? true : undefined),
    'コメント入力欄に本文が入りませんでした',
  );
  await clickCommentSaveButton(draft.uri, 'fix');
  const comment = await poll(
    () => Promise.resolve(api.comments.all.find((item) => item.body === commentBody && item.purpose === 'fix')),
    '修正依頼が保存されませんでした',
  );
  await vscode.commands.executeCommand('vsreview.comments.focus');
  for (const selector of ['[aria-level="1"]', '[aria-level="2"]']) {
    await expandRow('Review Comments', selector);
  }
  await vscode.commands.executeCommand('vsreview.openComment', comment);
  await vscode.commands.executeCommand('workbench.action.closePanel');
  await vscode.commands.executeCommand('workbench.action.compareEditor.focusPrimarySide');
  await waitForActiveEditor(editor.document.uri, 'コメントの差分が表示されませんでした');
  const commentEditor = vscode.window.activeTextEditor;
  assert.ok(commentEditor);
  commentEditor.selection = new vscode.Selection(line.range.start, line.range.start);
  await vscode.commands.executeCommand('workbench.action.focusCommentOnCurrentLine');
  const diff = "document.querySelector('.monaco-diff-editor .editor.modified .view-lines')";
  await takeScreenshot(directory, SCREENSHOT_FILENAMES.commitReview, [
    paneRowExpression('Commits', '[aria-level="2"]'),
    paneRowExpression('Review Comments', '[aria-level="3"]'),
    `[...document.querySelectorAll('.review-widget .comment-body')].find(body =>
      body.textContent.includes(${JSON.stringify(commentBody)}))`,
    diff,
  ]);

  await collapsePane('Review Comments');
  await collapsePane('Commits');
  await vscode.commands.executeCommand('vsreview.pullRequests.focus');
  await vscode.commands.executeCommand('vsreview.refreshPullRequests');
  const pr = await poll(async () => {
    const nodes = await api.pullRequestsTree.getChildren();
    return nodes.find((node) => node.kind === 'pullRequest' && node.pullRequest.number === E2E_PULL_REQUEST_NUMBER);
  }, '撮影用の PR が見つかりませんでした');
  const prMain = (await api.pullRequestsTree.getChildren(pr)).find(
    (node) => node.kind === 'file' && node.file.path === mainPath,
  );
  assert.ok(prMain?.kind === 'file');
  await api.pullRequestsTree.view.reveal(pr, { expand: true, select: true });
  await openDiff(prMain);
  await takeScreenshot(directory, SCREENSHOT_FILENAMES.pullRequest, [
    paneRowExpression('Pull Requests', '[aria-expanded="true"]'),
    paneRowExpression('Pull Requests', `[aria-label*="/pull/${SCREENSHOT_ADDITIONAL_PULL_REQUEST_NUMBER}"]`),
    diff,
  ]);

  await collapsePane('Pull Requests');
  await vscode.commands.executeCommand('vsreview.files.focus');
  const roots = await poll(async () => {
    const nodes = await api.filesTree.getChildren();
    return nodes.length === 2 ? nodes : undefined;
  }, 'Files の変更前・変更後のルートが見つかりませんでした');
  for (const root of roots) {
    await api.filesTree.view.reveal(root, { expand: true, focus: false, select: false });
  }
  const expandedRoots = `(${paneExpression('Files')})?.querySelectorAll('.monaco-list-row[aria-level="1"][aria-expanded="true"]')`;
  const expandedRoot = (label: string) =>
    `[...(${expandedRoots} ?? [])].find(row => row.innerText.startsWith(${JSON.stringify(label)}))`;
  const beforeRoot = expandedRoot('変更前');
  const afterRoot = expandedRoot('変更後');
  await takeScreenshot(
    directory,
    SCREENSHOT_FILENAMES.filesView,
    [
      beforeRoot,
      afterRoot,
      fileBadgeExpression(beforeRoot, 'deleted.ts', 'D'),
      fileBadgeExpression(beforeRoot, mainPath, 'M'),
      fileBadgeExpression(afterRoot, mainPath, 'M'),
      diff,
    ],
    '撮影に必要な要素（変更前の deleted.ts の D・main.ts の M、変更後の main.ts の M を含む）',
  );

  await collapsePane('Files');
  await vscode.commands.executeCommand('vsreview.commits.focus');
  await openDiff(commitMain);
  await vscode.commands.executeCommand('vsreview.generateExplanation', commit);
  await vscode.commands.executeCommand('vsreview.explanation.focus');
  await poll(
    () =>
      evaluateWorkbenchWebview<boolean>(
        `[...document.querySelector('#active-frame')?.contentDocument?.querySelectorAll('p') ?? []]
          .some(paragraph => paragraph.textContent.includes(${JSON.stringify(SCREENSHOT_EXPLANATION_BODY)})) || undefined`,
        'iframe.webview',
      ),
    'Explanation の本文が Webview に表示されませんでした',
  );
  await takeScreenshot(directory, SCREENSHOT_FILENAMES.explanation, [
    paneRowExpression('Commits', '[aria-level="2"]'),
    "document.getElementById('workbench.parts.panel')",
    diff,
  ]);
}
