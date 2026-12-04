import type { ChildProcess } from 'node:child_process';

export const COMMAND_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const COMMAND_KILL_GRACE_MS = 5_000;
const COMMAND_OUTPUT_DRAIN_MS = 1_000;

// execFile の timeout は SIGTERM を受けた子がコード 0 で終わると部分出力を成功として返す。
export function commandDeadline(timeout: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let drainImmediate: ReturnType<typeof setImmediate> | undefined;
  let expired = false;
  let removeExitListener: (() => void) | undefined;
  return {
    start(child: ChildProcess): void {
      if (!(timeout > 0)) {
        return;
      }
      const hasExited = (): boolean => child.exitCode !== null || child.signalCode !== null;
      const release = (): void => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      };
      const onExit = (): void => {
        clearTimeout(timer);
        if (expired) {
          release();
        } else {
          timer = setTimeout(() => {
            // タイマーが遅れても、パイプに届いている出力を次の I/O で読んでから閉じる。
            drainImmediate = setImmediate(release);
          }, COMMAND_OUTPUT_DRAIN_MS);
        }
      };
      child.once('exit', onExit);
      removeExitListener = () => child.removeListener('exit', onExit);
      timer = setTimeout(() => {
        timer = setTimeout(() => {
          if (!hasExited()) {
            child.kill('SIGKILL');
          }
        }, COMMAND_KILL_GRACE_MS);
        // ここより先に execFile が停止シグナルを送るのは出力上限を超えた場合。
        if (!child.killed) {
          expired = true;
          child.kill('SIGTERM');
        }
      }, timeout);
    },
    finish(): string | undefined {
      clearTimeout(timer);
      clearImmediate(drainImmediate);
      removeExitListener?.();
      return expired ? `${timeout / 1000} 秒以内に応答がありませんでした` : undefined;
    },
  };
}

export function commandEnvironment(): NodeJS.ProcessEnv {
  // -C の対象やオブジェクト・設定を差し替える変数は、許可ルート外への操作や設定注入を防ぐため除く。
  // CEILING_DIRECTORIES と CONFIG_NOSYSTEM/GLOBAL/SYSTEM など、利用者が探索・設定読込を制限する変数は保持する。
  const overrides =
    /^(?:GIT_(?:DIR|WORK_TREE|INDEX_FILE|SHALLOW_FILE|ATTR_SOURCE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT)|GIT_CONFIG_(?:KEY|VALUE)_.*)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !overrides.test(key)));
  return { ...env, LC_ALL: 'C', LANGUAGE: 'C' };
}
