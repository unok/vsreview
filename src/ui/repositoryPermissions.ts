import * as vscode from 'vscode';
import { PromiseCache, SerialQueue } from '../core/collections';
import { showWarning } from './common';
export interface RepositoryPermissionOptions<T extends unknown[]> {
  // リセットで消すキーの接頭辞。key はこの接頭辞で始め、他の許可の接頭辞と重ならない値にする。
  prefix: string;
  key: (repo: string, ...args: T) => string;
  message: (repo: string, ...args: T) => string;
  allow: string;
  deny: string;
}
// リポジトリ単位の確認の回答をワークスペースに保存する。閉じた確認は記録せず、次の要求で再表示する。
export class RepositoryPermissions<T extends unknown[]> {
  private generation = 0;
  private readonly writes = new SerialQueue();
  private readonly pending = new PromiseCache<boolean>();
  // 永続化に失敗したキーは、このインスタンスでは未回答として扱う。
  // リセットをやり直す前に再起動すると、削除に失敗した回答が再び有効になりうる。
  private readonly remainingResetKeys = new Set<string>();
  constructor(
    private readonly state: vscode.Memento,
    private readonly options: RepositoryPermissionOptions<T>,
  ) {}
  async allowed(repo: string, ...args: T): Promise<boolean> {
    const key = this.options.key(repo, ...args);
    const generation = this.generation;
    return this.pending.get(key, async () => {
      try {
        // この await で中断する間に PromiseCache への登録が済み、finally の削除が先行しない。
        const saved = await this.readAnswer(key, generation);
        if (generation !== this.generation) {
          // リセット後に同じキーの要求が始まっていれば、その確認を共有する。
          return await this.allowed(repo, ...args);
        }
        if (typeof saved === 'boolean') {
          return saved;
        }
        const answer = await showWarning(
          this.options.message(repo, ...args),
          { modal: true },
          this.options.allow,
          this.options.deny,
        );
        if (answer === undefined) {
          return false;
        }
        if (generation !== this.generation) {
          // リセット前に出した確認への回答なので破棄し、この要求では保存も再確認もしない。
          return false;
        }
        const allowed = answer === this.options.allow;
        return await this.writes.run(async () => {
          if (generation !== this.generation) {
            return false;
          }
          try {
            await this.state.update(key, allowed);
          } catch (error) {
            // Memento は永続化に失敗してもメモリ上の回答を更新していることがある。
            this.remainingResetKeys.add(key);
            throw error;
          }
          this.remainingResetKeys.delete(key);
          return generation === this.generation && allowed;
        });
      } finally {
        // 同時の確認だけを共有する。閉じた確認は次の要求で再表示する。
        if (generation === this.generation) {
          this.pending.delete(key);
        }
      }
    });
  }
  // 保存済みの回答が拒否かを返す。確認は表示しない。
  async denied(repo: string, ...args: T): Promise<boolean> {
    const key = this.options.key(repo, ...args);
    while (true) {
      const generation = this.generation;
      const saved = await this.readAnswer(key, generation);
      if (generation === this.generation) {
        return saved === false;
      }
    }
  }
  private readAnswer(key: string, generation: number): Promise<unknown> {
    // 先に登録されたリセットの削除後に読む。キューを待つ間のリセットはここで検出し、
    // 読み取り後に登録されたリセットは呼び出し側で検出する。
    return this.writes.run(() =>
      Promise.resolve(
        generation === this.generation && !this.remainingResetKeys.has(key) ? this.state.get<unknown>(key) : undefined,
      ),
    );
  }
  reset(): Promise<void> {
    this.generation++;
    this.pending.clear();
    return this.writes.run(async () => {
      // 削除の永続化だけが失敗したキーは keys() に現れないため、消し残しも再試行する。
      for (const key of this.state.keys()) {
        if (key.startsWith(this.options.prefix)) {
          this.remainingResetKeys.add(key);
        }
      }
      for (const key of this.remainingResetKeys) {
        await this.state.update(key, undefined);
        this.remainingResetKeys.delete(key);
      }
    });
  }
}
