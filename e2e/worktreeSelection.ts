import * as assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import * as vscode from 'vscode';
import { E2E_EXTERNAL_WORKTREE_BRANCH, E2E_EXTERNAL_WORKTREE_FILE } from '../fixtures/e2eFixtures.mts';
import type { ReviewApi } from '../src/extension';
import { runGitText } from '../src/git/client';
import { errorMessage } from '../src/ui/common';
import { selectQuickPick, waitForQuickPickItem } from './quickPick';
import { E2E_TIMEOUT_MS, poll } from './timeouts';

const repositoryPickerTitle = 'リポジトリを選択';

async function rethrowAfterCleanup(error: unknown, cleanup: () => Promise<void>): Promise<never> {
  try {
    await cleanup();
  } catch (cleanupError) {
    throw new AggregateError(
      [error, cleanupError],
      `${errorMessage(error)}\n後始末に失敗しました: ${errorMessage(cleanupError)}`,
      { cause: cleanupError },
    );
  }
  throw error;
}

async function withPickerDeadline<T>(operation: PromiseLike<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), E2E_TIMEOUT_MS);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function closeQuickPick(): Promise<void> {
  await withPickerDeadline(
    vscode.commands.executeCommand('workbench.action.closeQuickOpen'),
    'リポジトリの選択画面を閉じる操作が期限内に終わりませんでした',
  );
}

async function runRepositoryPicker(interact: () => Promise<void>): Promise<void> {
  try {
    await withPickerDeadline(
      Promise.all([vscode.commands.executeCommand('vsreview.selectRepository'), interact()]),
      'リポジトリを選択するコマンドと選択画面の操作が期限内に終わりませんでした',
    );
  } catch (error) {
    await rethrowAfterCleanup(error, closeQuickPick);
  }
}

export async function checkExternalWorktreeSelection(api: ReviewApi): Promise<void> {
  const folders = vscode.workspace.workspaceFolders;
  assert.equal(folders?.length, 1);
  const workspacePath = folders?.[0]?.uri.fsPath;
  assert.ok(workspacePath);
  const workspaceRoot = await realpath(workspacePath);
  const externalPath = process.env.VSREVIEW_E2E_EXTERNAL_WORKTREE;
  assert.ok(externalPath, '外部 worktree の fixture が未指定です');
  const externalRoot = await realpath(externalPath);
  const workspaceHead = (await runGitText(workspaceRoot, ['rev-parse', 'HEAD'])).trim();
  const externalHead = (await runGitText(externalRoot, ['rev-parse', 'HEAD'])).trim();
  assert.notEqual(externalRoot, workspaceRoot);
  assert.notEqual(externalHead, workspaceHead);

  const beforeSelection = (await api.commitsTree.getChildren()).filter((node) => node.kind === 'commit');
  assert.equal(beforeSelection[0]?.repo, workspaceRoot);
  assert.equal(beforeSelection[0]?.commit.hash, workspaceHead);
  assert.ok(!beforeSelection.some((node) => node.commit.hash === externalHead));

  const waitForHead = (repo: string, hash: string, message: string) =>
    // コマンドは履歴取得の失敗を通知に変えるため、終了後に Commits の先頭を確かめる。
    poll(async () => {
      const head = (await api.commitsTree.getChildren()).find((node) => node.kind === 'commit');
      return head?.repo === repo && head.commit.hash === hash ? head : undefined;
    }, message);

  const restoreWorkspace = async (): Promise<void> => {
    await runRepositoryPicker(() => selectQuickPick(repositoryPickerTitle, basename(workspaceRoot)));
    await waitForHead(workspaceRoot, workspaceHead, 'Commits が元の worktree の HEAD に戻りませんでした');
  };

  try {
    await runRepositoryPicker(() => selectQuickPick(repositoryPickerTitle, E2E_EXTERNAL_WORKTREE_BRANCH));
    const externalCommit = await waitForHead(
      externalRoot,
      externalHead,
      'Commits が外部 worktree の HEAD に切り替わりませんでした',
    );
    assert.deepEqual(
      vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath),
      [workspacePath],
    );
    const externalFile = (await api.commitsTree.getChildren(externalCommit)).find(
      (node) => node.kind === 'file' && node.file.path === E2E_EXTERNAL_WORKTREE_FILE,
    );
    assert.ok(externalFile, `外部 worktree の先頭コミットに ${E2E_EXTERNAL_WORKTREE_FILE} がありません`);
    await vscode.commands.executeCommand('vsreview.openDiff', externalFile);
    const externalDiff = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    assert.ok(externalDiff instanceof vscode.TabInputTextDiff, '外部 worktree の差分が開きませんでした');
    assert.equal((await api.resolveDocumentRef(externalDiff.original))?.repo, externalRoot);
    assert.equal(externalDiff.modified.scheme, 'vsreview', '変更後の内容が仮想 URI で開かれていません');
    const reference = await api.resolveDocumentRef(externalDiff.modified);
    assert.equal(reference?.repo, externalRoot);
    assert.equal(reference?.rev, externalHead);
    assert.equal(reference?.path, E2E_EXTERNAL_WORKTREE_FILE);
    assert.equal((await vscode.workspace.openTextDocument(externalDiff.modified)).getText(), 'external review\n');
    await vscode.commands.executeCommand('vsreview.files.focus');
    await poll(async () => {
      for (const root of await api.filesTree.getChildren()) {
        const children = await api.filesTree.getChildren(root);
        if (
          children.some(
            (node) =>
              node.kind === 'file' &&
              node.path === E2E_EXTERNAL_WORKTREE_FILE &&
              node.root.snapshot.target.repo === externalRoot,
          )
        ) {
          return true;
        }
      }
      return undefined;
    }, `外部 worktree の ${E2E_EXTERNAL_WORKTREE_FILE} が Files に表示されませんでした`);
    await runRepositoryPicker(async () => {
      await waitForQuickPickItem(repositoryPickerTitle, E2E_EXTERNAL_WORKTREE_BRANCH);
      await closeQuickPick();
    });
    const afterCancel = (await api.commitsTree.getChildren()).find((node) => node.kind === 'commit');
    assert.equal(afterCancel?.repo, externalRoot);
    assert.equal(afterCancel?.commit.hash, externalHead);
  } catch (error) {
    await rethrowAfterCleanup(error, restoreWorkspace);
  }
  await restoreWorkspace();
}
