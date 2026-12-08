import type { RevisionArchives } from './revisionArchives';
import { contributes } from '../../package.json';
import type { PullRequestCommands } from './pullRequestCommands';
import type { PullRequestsTree } from './pullRequests';
import type { FilesTree } from './files';
import * as vscode from 'vscode';
import { updateFileView } from './fileView';
import { isRecord, isRevision } from '../core/validation';
import { isCommit, type Worktree } from '../core/gitParsing';
import { detachedHeadLabel, escapeIcons, replaceDisplayControls, UNKNOWN_BRANCH_LABEL } from '../core/presentation';
import { targetFromComment } from '../core/documents';
import type { ReviewComments } from './comments';
import type { ReviewDocuments } from './documents';
import type { ReviewDiff } from './diff';
import type { RepositoryAccess } from './repositories';
import { commentContextValue, type CommentNode, type CommitsTree } from './trees';
import { comparisonKey, commitKey, commentGroupKey } from '../core/comparisons';
import { isReviewComment, isCommentPurpose, selectComments, type ReviewComment } from '../core/model';
import type { RewrittenComments } from './rewritten';
import type { ReviewExplanations } from './explanations';
import { basename } from 'node:path';
import { registerCommand, showError, showInfo, showStatus } from './common';
import { isExportRequest, exportComments, copyInstructions } from './export';
import { workingPosition } from './navigation';
import type { SelectedWorktree } from './selectedWorktree';
interface SelectRepositoryOptions {
  includeWorktrees?: boolean;
  preserveSelection?: boolean;
  discover?: boolean;
  restoredRoot?: string;
}
interface SelectRepositoryEffects {
  selectedWorktree?: SelectedWorktree;
  synchronizeEditors?: () => Promise<void>;
}
async function synchronizeRepositories(access: RepositoryAccess, effects: SelectRepositoryEffects): Promise<void> {
  const known = access.all();
  const discovery = await access.discover();
  const saving = discovery && effects.selectedWorktree?.reconcile(access, discovery.invalidWorktrees);
  // 既知性を失った文書は、戻り先の QuickPick が開いている間も再評価する。
  if (known.length !== access.all().length || known.some((root) => !access.isKnown(root))) {
    await effects.synchronizeEditors?.();
  }
  await saving;
}
interface RepositoryPick extends vscode.QuickPickItem {
  root?: string;
  external?: boolean;
}
function worktreePick({ path, branch, head, detached }: Worktree): RepositoryPick {
  const name = branch ?? (detached ? detachedHeadLabel(head) : UNKNOWN_BRANCH_LABEL);
  return {
    label: escapeIcons(replaceDisplayControls(name)) || UNKNOWN_BRANCH_LABEL,
    description: escapeIcons(replaceDisplayControls(path)),
    root: path,
    external: true,
  };
}
export async function selectRepository(
  access: RepositoryAccess,
  commitsTree: CommitsTree,
  options: SelectRepositoryOptions = {},
  effects: SelectRepositoryEffects = {},
): Promise<void> {
  const isCurrent = access.beginSelection();
  if (options.discover !== false) {
    await synchronizeRepositories(access, effects);
  }
  if (!isCurrent()) {
    return;
  }
  const selectedRoot = commitsTree.selectedRoot;
  const selectionKnown = selectedRoot !== undefined && access.isKnown(selectedRoot);
  if (selectedRoot !== undefined && !selectionKnown) {
    await commitsTree.select(undefined);
  }
  if (!isCurrent()) {
    return;
  }
  const roots = access.workspaceRoots();
  if (!roots.length) {
    await commitsTree.select(undefined);
    if (isCurrent()) {
      showInfo('ワークスペースに Git リポジトリがありません');
    }
    return;
  }
  if (options.preserveSelection && selectionKnown) {
    try {
      await commitsTree.reload();
    } catch (error) {
      if (isCurrent()) {
        showError(error);
      }
    } finally {
      // 確定した外部の選択は再読込が失敗しても保存し、暗黙のワークスペース選択では保存値を保つ。
      await saveSelection(selectedRoot, { externalOnly: true });
    }
    if (!isCurrent()) {
      return;
    }
    // 引き継いだ選択が失敗し、戻り先も外れていれば通常の候補を選び直す。
    const root = commitsTree.git?.root;
    if (root && access.isKnown(root)) {
      return;
    }
  }
  const restoredRoot = options.restoredRoot;
  if (restoredRoot && access.isKnown(restoredRoot)) {
    try {
      await commitsTree.select(access.client(restoredRoot));
      return;
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      // 復元の検証は済んでいる。保存値を保ち、今回の表示は通常の候補から選ぶ。
      showError(error);
    }
  }
  // 起動やフォルダ変更で、外部候補の取得待ちや一覧元のエラーを持ち込まない。
  const candidates = options.includeWorktrees ? await access.worktreeCandidates(isCurrent) : [];
  if (!isCurrent()) {
    return;
  }
  const items: RepositoryPick[] = roots.map((root) => ({
    label: escapeIcons(replaceDisplayControls(basename(root))),
    description: escapeIcons(replaceDisplayControls(root)),
    root,
  }));
  if (candidates.length) {
    items.push({ label: '他の worktree', kind: vscode.QuickPickItemKind.Separator }, ...candidates.map(worktreePick));
  }
  const currentRoot = commitsTree.selectedRoot;
  // 外部 worktree から自動で離れず、候補が 1 件でもワークスペースへ戻れるようにする。
  const needsConfirmation =
    options.includeWorktrees && currentRoot !== undefined && currentRoot !== roots[0] && access.isKnown(currentRoot);
  const requiresPick = items.length > 1 || needsConfirmation;
  const item = requiresPick
    ? await vscode.window.showQuickPick(items, { title: 'リポジトリを選択', matchOnDescription: true })
    : items[0];
  if (!isCurrent()) {
    return;
  }
  let root = item?.root;
  const wasKnown = root !== undefined && access.isKnown(root);
  if (root && item?.external) {
    try {
      root = await access.rememberWorktree(root, isCurrent);
    } catch (error) {
      if (isCurrent()) {
        showError(error);
      }
      return;
    }
  }
  if (isCurrent() && root && access.isKnown(root)) {
    try {
      await commitsTree.select(access.client(root));
      // 一時的な検証失敗でも出る起動時・フォルダ変更時の候補や、自動で戻る唯一の候補は、
      // 利用者が外部 worktree を離れると決めたものとして扱わない。
      if (options.includeWorktrees && requiresPick) {
        await saveSelection(root);
      }
    } catch (error) {
      if (isCurrent()) {
        showError(error);
      }
    } finally {
      if (!wasKnown && access.isKnown(root)) {
        await effects.synchronizeEditors?.();
      }
    }
  }

  async function saveSelection(root: string, { externalOnly = false } = {}): Promise<void> {
    // 履歴取得中にも後続の選択が始まるため、保存の直前に選択を照合する。
    if (isCurrent() && commitsTree.git?.root === root && access.isKnown(root)) {
      const workspaceRoot = access.workspaceRoots().includes(root);
      if (!externalOnly || !workspaceRoot) {
        await effects.selectedWorktree?.save(workspaceRoot ? undefined : root);
      }
    }
  }
}
interface RepositoryUpdate extends SelectRepositoryEffects {
  access: RepositoryAccess;
  commitsTree: CommitsTree;
  rewritten: RewrittenComments;
  comments: ReviewComments;
  pullRequestsTree: PullRequestsTree;
  rewatch?: () => Promise<void>;
}
export async function updateRepository(
  app: RepositoryUpdate,
  options: SelectRepositoryOptions & { select?: boolean } = {},
): Promise<void> {
  let selectedRoot = app.commitsTree.selectedRoot;
  if (!options.select && selectedRoot !== undefined && app.access.isKnown(selectedRoot)) {
    await app.commitsTree.reload();
    // 選択を待つ間に、失敗した選択の戻り先が外れることがある。
    selectedRoot = app.commitsTree.selectedRoot;
  }
  if (options.select || selectedRoot === undefined || !app.access.isKnown(selectedRoot)) {
    await selectRepository(app.access, app.commitsTree, options, app);
  }
  void app.pullRequestsTree.reload().catch(showError);
  await app.rewritten.refresh();
  await app.comments.refresh();
  await app.rewatch?.();
}
export function registerReviewCommands(
  context: vscode.ExtensionContext,
  app: RepositoryUpdate & {
    archives: RevisionArchives;
    filesTree: FilesTree;
    documents: ReviewDocuments;
    diff: ReviewDiff;
    pullRequestCommands: PullRequestCommands;
    explanations?: Pick<ReviewExplanations, 'load'>;
  },
): void {
  const { documents, filesTree, diff, comments, commitsTree, rewritten, access } = app;
  const command = (
    name: string,
    fn: (...args: unknown[]) => unknown,
    options?: Parameters<typeof registerCommand>[3],
  ): void => registerCommand(context, name, fn, options);
  command('clearRevisionArchives', () => app.archives.clear());
  command('resetRevisionArchivePermissions', () => app.archives.resetPermissions());
  command('openRevisionFile', (arg) => filesTree.open(arg));
  command('showFileTree', () => updateFileView('tree', commitsTree.git?.root));
  command('showFileList', () => updateFileView('list', commitsTree.git?.root));
  command('refresh', async () => {
    const revalidate = access.hasExternalRoots();
    // git worktree list が必要なのは既知の外部 worktree があるときで、選択が既知なら updateRepository は検出しない。
    // ここで再検証し、選択が外れた場合も updateRepository で検出を繰り返さない。
    if (revalidate) {
      await synchronizeRepositories(access, app);
    }
    await updateRepository(app, { discover: !revalidate });
    // 一時的な失敗の後も、手動の更新で解説の索引と失敗の記録を読み直す。
    const root = commitsTree.git?.root;
    if (root) {
      await app.explanations?.load(root);
    }
  });
  command('selectRepository', () => updateRepository(app, { select: true, includeWorktrees: true }));
  command('refreshPullRequests', () => app.pullRequestsTree.reload());
  command('openPullRequest', (node) => app.pullRequestCommands.open(node, diff));
  command('openPullRequestNumber', () => app.pullRequestCommands.openNumber(diff));
  command('loadMore', () => commitsTree.loadMore());
  command('copyHash', (arg) => {
    if (isRecord(arg) && typeof arg.repo === 'string' && access.isKnown(arg.repo) && isCommit(arg.commit)) {
      return vscode.env.clipboard.writeText(arg.commit.hash);
    }
  });
  command('openDiff', async (arg) => {
    const filesTarget = filesTree.targetFrom(arg);
    const resolved = filesTarget ?? (await documents.targetFrom(arg));
    // ツリー選択では選択時の内容を固定し、URI の再表示では元のスナップショットを保つ。
    const target =
      isRecord(arg) && arg.kind === 'file' && resolved?.uncommitted
        ? await commitsTree.refreshUncommitted(resolved)
        : resolved;
    if (target) {
      if (filesTarget) {
        await filesTree.openWithoutReveal(filesTarget, () => diff.openDiff(filesTarget));
      } else {
        await diff.openDiff(target);
      }
      await comments.refresh();
    }
  });
  command('nextFile', (arg) => diff.openAdjacentDiff(1, arg));
  command('previousFile', (arg) => diff.openAdjacentDiff(-1, arg));
  command('addFileComment', async (arg) => {
    const resolved = await documents.fileCommentTargetFrom(arg);
    if (resolved) {
      // 差分を開かずツリーからコメントする場合も、選択時の内容へ結び付ける。
      const target =
        isRecord(arg) && arg.kind === 'file' && resolved.target.uncommitted
          ? await commitsTree.refreshUncommitted(resolved.target)
          : resolved.target;
      if (target) {
        await comments.addFileComment(target, resolved.document);
      }
    }
  });
  command('openWorkingFile', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      return;
    }
    const target = await workingPosition(editor.document, editor.selection.active, documents, access);
    if ('reason' in target) {
      showStatus(target.reason);
      return;
    }
    await vscode.window.showTextDocument(target.uri, {
      selection: new vscode.Range(target.position, target.position),
    });
  });
  // VS Code はコマンドが正常終了すると入力欄を空にする。
  command('addRangeComment', (arg) => comments.addRangeComment(arg, 'fix'), { propagateError: true });
  command('addRangeQuestion', (arg) => comments.addRangeComment(arg, 'question'), {
    propagateError: true,
  });
  command('editComment', (arg) => comments.edit(arg));
  command('saveComment', (arg) => comments.save(arg));
  command('cancelEdit', (arg) => comments.cancelEdit(arg));
  command('deleteComment', (arg) => comments.delete(arg));
  command('toggleResolved', (arg) => comments.toggle(arg));
  command('togglePurpose', (arg) => comments.togglePurpose(arg));
  command('clearComments', () => comments.clear());
  for (const [name, contextValue] of [
    ['clearCommitComments', 'commentCommitGroup'],
    ['clearPullRequestComments', 'commentPullRequestGroup'],
    ['clearFileComments', 'commentFile'],
  ] as const) {
    // メニューと確認文の対象表記は、マニフェストのタイトルを共通の出所にする。
    const title = contributes.commands.find((entry) => entry.command === `vsreview.${name}`)!.title;
    const scope = title.slice('VSReview: '.length, -'コメントを削除'.length);
    command(name, (arg) => {
      if (!isCommentGroupOrFileNode(arg) || commentContextValue(arg) !== contextValue) {
        return;
      }
      return comments.clearMatching(commentNodeFilter(arg), scope);
    });
  }
  command('clearRewrittenComments', async () => {
    await rewritten.refresh();
    await comments.clearRewritten(rewritten.has);
  });
  command('copyInstructions', (arg) => {
    if (!isCopyInstructionsNode(arg)) {
      return;
    }
    const selected = selectComments(commentsForNode(arg, comments.all), { unresolvedOnly: true });
    return copyInstructions(selected, access, rewritten.has);
  });
  command('exportComments', (arg) => {
    // view/title は { $treeViewId } を渡すため、出力指定のないオブジェクトも対話に進める。
    const request = isExportRequest(arg) ? arg : undefined;
    const purpose = request ? request.purpose : isRecord(arg) ? arg.purpose : undefined;
    if ((purpose !== undefined && !isCommentPurpose(purpose)) || (!request && !hasNoExportSpec(arg))) {
      throw new Error('エクスポートの出力指定が不正です');
    }
    return exportComments(comments.all, access, {
      currentRepo: commitsTree.git?.root,
      request: request ?? (purpose === undefined ? undefined : { purpose }),
      rewritten: rewritten.has,
    });
  });
  command('openComment', async (arg) => {
    const comment = comments.all.find((c) => c.id === comments.id(arg));
    if (comment && access.isKnown(comment.repoRoot)) {
      await diff.openDiff(targetFromComment(comment), comment);
    }
  });
}

function hasNoExportSpec(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) &&
      Object.getPrototypeOf(value) === Object.prototype &&
      !('scope' in value) &&
      !('format' in value))
  );
}

function isCommentGroupOrFileNode(value: unknown): value is Exclude<CommentNode, { kind: 'comment' }> {
  return (
    isRecord(value) &&
    (value.kind === 'group' || value.kind === 'file') &&
    typeof value.label === 'string' &&
    Array.isArray(value.comments) &&
    value.comments.every(isReviewComment)
  );
}
function reviewComparisonKey(comment: ReviewComment): string {
  // PR は複数の比較を含むので reviewGroupKey では広すぎる。comparisonKey で同じコミットの通常レビューとも区別する。
  // 通常レビューは親の有無にかかわらず、既存のグループ分けと同じコミット単位で扱う。
  // 同じハッシュを持つ未コミットのスナップショットと通常レビューを分けるため、表示区分も含める。
  return JSON.stringify([commentGroupKey(comment), comment.pullRequest ? comparisonKey(comment) : commitKey(comment)]);
}

function isCopyInstructionsNode(value: unknown): value is CommentNode {
  if (!isRecord(value) || Array.isArray(value)) {
    return false;
  }
  if (value.kind === 'comment') {
    return isReviewComment(value.comment);
  }
  return (
    (value.kind === 'group' ||
      value.kind === 'file' ||
      value.kind === 'uncommittedGroup' ||
      (value.kind === 'uncommittedSnapshot' && isRevision(value.hash))) &&
    typeof value.label === 'string' &&
    Array.isArray(value.comments) &&
    // Array.from は疎配列の穴も検証する。
    Array.from(value.comments).every(isReviewComment)
  );
}

function commentsForNode(node: CommentNode, comments: readonly ReviewComment[]): readonly ReviewComment[] {
  if (node.kind === 'comment') {
    return comments.filter((comment) => comment.id === node.comment.id);
  }
  if (node.kind === 'group' || node.kind === 'file') {
    return comments.filter(commentNodeFilter(node));
  }
  const first = node.comments[0];
  if (!first) {
    return [];
  }
  return comments.filter(
    (comment) =>
      comment.repoRoot === first.repoRoot &&
      comment.uncommitted !== undefined &&
      comment.uncommitted.kind === first.uncommitted?.kind &&
      (node.kind !== 'uncommittedSnapshot' || comment.commit === node.hash),
  );
}

function commentNodeFilter(node: Exclude<CommentNode, { kind: 'comment' }>): (comment: ReviewComment) => boolean {
  // ノードの comments は描画時の値なので、表示区分・比較・パスを保存済みコメントへ照合し直し、
  // 同じ比較への描画後の追加・編集・解決状態の変更を反映する。
  const keys = new Set(node.comments.map(reviewComparisonKey));
  const path = node.kind === 'file' ? node.label : undefined;
  return (comment) => keys.has(reviewComparisonKey(comment)) && (path === undefined || comment.path === path);
}
