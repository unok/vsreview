import type { RevisionArchives } from './revisionArchives';
import type { PullRequestSource } from '../git/gh';
import { restorePullRequestComparison } from '../git/pullRequests';
import type { PullRequestReviews } from './pullRequestReviews';
import { fileSide } from '../core/gitParsing';
import * as vscode from 'vscode';
import { orderedFiles } from './fileView';
import { commentRange } from './ranges';
import type { ReviewComment } from '../core/model';
import type { FileTarget } from '../core/documents';
import { shortHash, uncommittedLabel } from '../core/presentation';
import type { ReviewDocuments } from './documents';
import { ChangedFiles, type RepositoryAccess } from './repositories';
import { showInfo, showStatus } from './common';

interface OpenDiffOptions {
  onUnavailable?: (message: string) => void;
  canOpen?: () => boolean;
}

export class ReviewDiff {
  constructor(
    private readonly documents: ReviewDocuments,
    private readonly access: RepositoryAccess,
    private readonly changedFiles: ChangedFiles,
    private readonly source: PullRequestSource,
    private readonly pullRequestReviews: Pick<PullRequestReviews, 'review'>,
    private readonly archives: Pick<RevisionArchives, 'withLease'>,
  ) {}
  async openDiff(target: FileTarget, comment?: ReviewComment, options?: OpenDiffOptions): Promise<boolean> {
    return this.archives.withLease(() => this.showDiff(target, comment, options));
  }
  private async showDiff(
    target: FileTarget,
    comment: ReviewComment | undefined,
    options: OpenDiffOptions | undefined,
  ): Promise<boolean> {
    const onUnavailable = options?.onUnavailable ?? showInfo;
    const git = this.access.client(target.repo);
    if (target.uncommitted) {
      // HEAD のない staged の親は空ツリーなので、コミットの存在確認から除く。
      const checkParent = target.uncommitted.kind === 'unstaged' || target.uncommitted.head !== undefined;
      if (!(await git.hasCommit(target.commit.hash)) || (checkParent && !(await git.hasCommit(target.parent)))) {
        onUnavailable('保存したスナップショットのオブジェクトが見つからないため、差分を開けません');
        return false;
      }
    }
    if (target.pullRequest) {
      await restorePullRequestComparison(
        git,
        target.pullRequest,
        this.source.remote(),
        this.source.gh(git.root),
        comment?.pullRequest ?? this.pullRequestReviews.review(target),
      );
    }
    if (await git.isSubmoduleChange(target.parent, target.commit.hash, target.file)) {
      onUnavailable('サブモジュールの差分は表示できません');
      return false;
    }
    const old = fileSide(target.file, 'old');
    const next = fileSide(target.file, 'new');
    const oldContent = old.empty ? undefined : await git.content(target.parent, old.path);
    const newContent = next.empty ? undefined : await git.content(target.commit.hash, next.path);
    if (oldContent?.binary || newContent?.binary) {
      onUnavailable('バイナリファイルの差分は表示できません');
      return false;
    }
    const { left, right } = await this.documents.diffUris(target);
    const selectedUri = comment?.side === 'old' ? left : right;
    const selectedDoc =
      comment && comment.side !== 'file' ? await vscode.workspace.openTextDocument(selectedUri) : undefined;
    const range = comment && selectedDoc ? commentRange(comment, selectedDoc) : undefined;
    // 差分の準備を待つ間に、破棄や別の通知ボタンの押下が起こり得る。
    if (options?.canOpen?.() === false) {
      return false;
    }
    await vscode.commands.executeCommand(
      'vscode.diff',
      left,
      right,
      `${target.file.path} (${target.uncommitted ? uncommittedLabel(target.uncommitted.kind) : shortHash(target.commit.hash)})`,
      { preview: true, ...(range && comment?.side === 'new' ? { selection: range } : {}) },
    );
    if (range && comment) {
      await vscode.commands.executeCommand(
        comment.side === 'old'
          ? 'workbench.action.compareEditor.focusSecondarySide'
          : 'workbench.action.compareEditor.focusPrimarySide',
      );
      const editor = vscode.window.activeTextEditor;
      if (editor?.document.uri.toString() === selectedUri.toString()) {
        editor.selection = new vscode.Selection(range.start, range.end);
        editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
      }
    }
    return true;
  }
  async openAdjacentDiff(offset: number, argument: unknown): Promise<void> {
    const target = await this.documents.targetFrom(argument);
    if (!target) {
      return;
    }
    const files = orderedFiles(await this.changedFiles.get(target.repo, target.commit), target.repo);
    const index = files.findIndex((file) => file.path === target.file.path);
    const file = index >= 0 ? files[index + offset] : undefined;
    if (file) {
      await this.openDiff({ ...target, file });
    } else {
      showStatus('この方向にファイルはありません');
    }
  }
}
