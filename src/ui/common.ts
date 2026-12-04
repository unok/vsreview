import * as vscode from 'vscode';
const STATUS_MESSAGE_MS = 5000;
function withPrefix(text: string, notification = true): string {
  // 通知が解釈するリンクの区切りだけを壊す。通常の記号は表示内容の一部。
  return `VSReview: ${notification ? text.replace(/\]\(/g, ']\\(') : text}`;
}
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
interface NotificationAction {
  label: string;
  run(): Promise<void>;
}

// showWarning は応答を返す。通知ボタンの処理は応答を待たずに呼び出し元へ戻す。
function showNotification(
  showMessage: (message: string, ...items: string[]) => Thenable<string | undefined>,
  text: string,
  action?: NotificationAction,
): void {
  void (async () => {
    const answer = await showMessage(withPrefix(text), ...(action ? [action.label] : []));
    if (action && answer === action.label) {
      await action.run();
    }
  })().catch((error: unknown) => {
    // 通知 API の失敗を同じ API で知らせると失敗を繰り返すため、ボタン処理からの例外もログに残す。
    console.error('VSReview: 通知の処理に失敗しました', errorMessage(error));
  });
}

export function showError(error: unknown, action?: NotificationAction): void {
  showNotification(vscode.window.showErrorMessage, errorMessage(error), action);
}
export function showInfo(text: string, action?: NotificationAction): void {
  showNotification(vscode.window.showInformationMessage, text, action);
}
export function showStatus(text: string): void {
  vscode.window.setStatusBarMessage(withPrefix(text, false), STATUS_MESSAGE_MS);
}

export function showWarning(
  text: string,
  options: vscode.MessageOptions = {},
  ...items: string[]
): Thenable<string | undefined> {
  return vscode.window.showWarningMessage(withPrefix(text, !options.modal), options, ...items);
}

export async function confirmClear(text: string, action = '全削除'): Promise<boolean> {
  return (await showWarning(text, { modal: true }, action)) === action;
}
/** `propagateError` を指定すると通知せずに失敗をそのまま返す。通知は呼び出し先が行う。 */
export function registerCommand(
  context: vscode.ExtensionContext,
  name: string,
  callback: (...args: unknown[]) => unknown,
  options: { propagateError?: boolean } = {},
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(`vsreview.${name}`, (...args: unknown[]) =>
      Promise.resolve()
        .then(() => callback(...args))
        .catch(options.propagateError ? undefined : showError),
    ),
  );
}
