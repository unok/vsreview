import { isAbsolute } from 'node:path';
import type * as vscode from 'vscode';
import { SerialQueue } from '../core/collections';
import type { RepositoryAccess } from './repositories';

const STORAGE_KEY = 'vsreview.selectedWorktree';

export class SelectedWorktree {
  private readonly writes = new SerialQueue();
  private saved: unknown;
  private root: string | undefined;
  private writeUnconfirmed = false;

  constructor(
    private readonly state: vscode.Memento,
    private readonly reportFailure: (error: unknown) => void,
  ) {
    // キーなしと、キーが残っている不正な値を区別し、後者だけ削除する。
    this.saved = state.keys().includes(STORAGE_KEY) ? state.get<unknown>(STORAGE_KEY, null) : undefined;
  }

  async restore(access: RepositoryAccess, incompleteSources: boolean): Promise<string | undefined> {
    const value = this.saved;
    if (value === undefined) {
      return undefined;
    }
    if (typeof value === 'string' && value && isAbsolute(value) && !value.includes('\0')) {
      const restored = await access.admitWorktree(value, { incompleteSources });
      if (restored?.unverified) {
        // 一時的な失敗で利用者の選択を失わないよう、次の起動まで保存値を保つ。
        this.root = value;
        return undefined;
      }
      if (restored?.root) {
        this.root = restored.root;
        return this.root;
      }
    }
    await this.save(undefined);
    return undefined;
  }

  async reconcile(access: RepositoryAccess, invalidWorktrees: ReadonlySet<string>): Promise<void> {
    // 削除を要求した後も、書き込みが確認できるまでは再検証で削除を試す。
    if (
      (!this.root && this.writeUnconfirmed) ||
      (this.root && (invalidWorktrees.has(this.root) || access.workspaceRoots().includes(this.root)))
    ) {
      await this.save(undefined);
    }
  }

  save(root: string | undefined): Promise<void> {
    this.root = root;
    return this.writes
      .run(async () => {
        // Memento は書き込みに失敗してもメモリ上の値を更新することがある。
        if (this.writeUnconfirmed || this.saved !== root) {
          this.writeUnconfirmed = true;
          await this.state.update(STORAGE_KEY, root);
          this.saved = root;
          this.writeUnconfirmed = false;
        }
      })
      .catch(this.reportFailure);
  }
}
