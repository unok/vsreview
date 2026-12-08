import * as assert from 'node:assert/strict';
import { E2E_TIMEOUT_MS, E2E_POLL_MS, CONTEXT_MENU_SETTLE_MS } from './timeouts';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { E2E_SCREEN_HEIGHT, E2E_SCREEN_WIDTH } from '../fixtures/e2eFixtures.mts';

type WorkbenchRequest = (
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
  deadline?: number,
) => Promise<Record<string, unknown>>;

async function withWorkbench<T>(action: (request: WorkbenchRequest) => Promise<T>): Promise<T> {
  const userData = process.env.VSREVIEW_E2E_USER_DATA;
  assert.ok(userData, 'E2E の user-data-dir が未指定です');
  const port = (await readFile(join(userData, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
  const targets = (await (
    await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(E2E_TIMEOUT_MS) })
  ).json()) as {
    type: string;
    webSocketDebuggerUrl: string;
  }[];
  const target = targets.find(({ type }) => type === 'page');
  assert.ok(target, 'VS Code の画面が見つかりません');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  const wait = <T>(
    start: (resolve: (value: T) => void, reject: (error: Error) => void) => void,
    timeout = E2E_TIMEOUT_MS,
  ): Promise<T> => {
    let timer: ReturnType<typeof setTimeout>;
    return new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('CDP の応答が期限内に届きませんでした')), timeout);
      socket.onclose = () => reject(new Error('CDP の接続が閉じられました'));
      socket.onerror = () => reject(new Error('CDP の接続に失敗しました'));
      start(resolve, reject);
    }).finally(() => {
      clearTimeout(timer);
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
    });
  };
  let id = 0;
  const request = (
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
    deadline = Date.now() + E2E_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> =>
    wait((resolve, reject) => {
      const current = ++id;
      socket.onmessage = (event: MessageEvent<string>) => {
        try {
          const reply = JSON.parse(event.data) as {
            id: number;
            error?: unknown;
            result: Record<string, unknown>;
          };
          if (reply.id === current) {
            if (reply.error) {
              reject(new Error(JSON.stringify(reply.error)));
            } else {
              resolve(reply.result);
            }
          }
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      };
      socket.send(JSON.stringify({ id: current, method, params, sessionId }));
    }, deadline - Date.now());
  try {
    await wait<void>((resolve) => {
      socket.onopen = () => resolve();
    });
    return await action(request);
  } finally {
    socket.close();
  }
}

function evaluate(request: WorkbenchRequest, expression: string, sessionId?: string): Promise<Record<string, unknown>> {
  return request('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
}

function evaluatedValue<T>(evaluated: Record<string, unknown>): T | undefined {
  if (evaluated.exceptionDetails) {
    throw new Error(JSON.stringify(evaluated.exceptionDetails));
  }
  return (evaluated.result as { value?: T }).value;
}

export async function evaluateWorkbench<T>(expression: string): Promise<T | undefined> {
  return withWorkbench(async (request) => evaluatedValue<T>(await evaluate(request, expression)));
}

async function attachWorkbenchWebview(
  request: WorkbenchRequest,
  webviewSelector: string,
): Promise<{ frameSession: string; offset: { x: number; y: number } }> {
  let offset = { x: 0, y: 0 };
  let frameSession: string | undefined;
  // 外側の Webview は別オリジンなので CDP で入り、同一オリジンの内側は contentDocument で参照する。
  const deadline = Date.now() + E2E_TIMEOUT_MS / 2;
  let attachError: Error | undefined;
  while (!frameSession && Date.now() < deadline) {
    const owner = await request(
      'Runtime.evaluate',
      {
        expression: `(() => {
          for (const frame of document.querySelectorAll(${JSON.stringify(webviewSelector)})) {
            const rect = frame.getBoundingClientRect();
            if (frame.src && rect.width && rect.height) return { src: frame.src, x: rect.x, y: rect.y };
          }
        })()`,
        returnByValue: true,
      },
      undefined,
      deadline,
    );
    const frame = (owner.result as { value?: { src: string; x: number; y: number } }).value;
    if (frame && Date.now() < deadline) {
      const { targetInfos } = (await request('Target.getTargets', {}, undefined, deadline)) as {
        targetInfos: { type: string; url: string; targetId: string }[];
      };
      const target = targetInfos.find(({ type, url }) => type === 'iframe' && url === frame.src);
      if (target && Date.now() < deadline) {
        try {
          const attached = await request(
            'Target.attachToTarget',
            { targetId: target.targetId, flatten: true },
            undefined,
            deadline,
          );
          frameSession = attached.sessionId as string;
          offset = frame;
        } catch (error) {
          // 遷移でターゲットが消えた場合は iframe の探索からやり直す。
          if (!(error instanceof Error) || !error.message.includes('No target with given id')) {
            throw error;
          }
          attachError = error;
        }
      }
    }
    if (!frameSession && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(E2E_POLL_MS, deadline - Date.now())));
    }
  }
  if (!frameSession) {
    throw new Error(`Webview フレームに接続できませんでした (${webviewSelector})`, { cause: attachError });
  }
  return { frameSession, offset };
}

export function paneExpression(title: string): string {
  return `[...document.querySelectorAll('.sidebar .pane')].find(pane =>
    pane.querySelector('.pane-header')?.textContent.trim() === ${JSON.stringify(title)})`;
}

export function paneRowExpression(title: string, selector: string): string {
  return `(${paneExpression(title)})?.querySelector(${JSON.stringify('.monaco-list-row' + selector)})`;
}

export async function evaluateWorkbenchWebview<T>(expression: string, webviewSelector: string): Promise<T | undefined> {
  return withWorkbench(async (request) => {
    const { frameSession } = await attachWorkbenchWebview(request, webviewSelector);
    return evaluatedValue<T>(await evaluate(request, expression, frameSession));
  });
}

export async function moveWorkbenchPointerAway(): Promise<void> {
  await withWorkbench(async (request) => {
    await request('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  });
}

export async function captureWorkbenchPng(): Promise<Buffer> {
  return withWorkbench(async (request) => {
    const { data } = await request('Page.captureScreenshot', {
      format: 'png',
      clip: { x: 0, y: 0, width: E2E_SCREEN_WIDTH, height: E2E_SCREEN_HEIGHT, scale: 1 },
    });
    assert.ok(typeof data === 'string', 'CDP が PNG を返しませんでした');
    return Buffer.from(data, 'base64');
  });
}

export async function submitWorkbenchInput(text: string): Promise<void> {
  await withWorkbench(async (request) => {
    await request('Input.insertText', { text });
    const enterKeyCode = 13;
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: enterKeyCode };
    await request('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...enter });
    await request('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
  });
}

/** ページ内で { x, y }（またはその Promise）を返す式を評価し、その座標をクリックする。 */
export async function clickWorkbenchElement(
  locateExpression: string,
  button: 'left' | 'right' = 'left',
  webviewSelector?: string,
  beforeClick?: () => Promise<void>,
): Promise<void> {
  await withWorkbench(async (request) => {
    const { frameSession, offset } = webviewSelector
      ? await attachWorkbenchWebview(request, webviewSelector)
      : { frameSession: undefined, offset: { x: 0, y: 0 } };
    const evaluated = await evaluate(request, locateExpression, frameSession);
    const result = evaluated.result as { value?: { x: number; y: number } };
    if (!result.value || !Number.isFinite(result.value.x) || !Number.isFinite(result.value.y)) {
      const diagnostic = await request(
        'Runtime.evaluate',
        {
          expression: frameSession
            ? `({ url: location.href, text: document.body?.innerText,
                frames: [...document.querySelectorAll('iframe')].map(frame => ({
                  src: frame.src, text: frame.contentDocument?.body?.innerText
                })) })`
            : `document.querySelector('.quick-input-widget')?.innerText`,
          returnByValue: true,
        },
        frameSession,
      );
      throw new Error(JSON.stringify({ evaluated, diagnostic }));
    }
    const { x, y } = result.value;
    const point = { x: x + offset.x, y: y + offset.y };
    await beforeClick?.();
    await request('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button, clickCount: 1 });
    await request('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      ...point,
      button,
      clickCount: 1,
    });
    if (button === 'right') {
      await new Promise((resolve) => setTimeout(resolve, CONTEXT_MENU_SETTLE_MS));
    }
  });
}

/**
 * 寸法のある要素の中央が、その要素または子孫に当たるまで期限付きで待つページ内の式を作る。
 * 当たり判定は要素が属する文書内の中央 1 点に限り、親フレーム側の遮蔽は判定しない。
 * requireHitTarget が false の場合は要素の寸法だけを待つ。
 * 式は、フレーム内の要素なら親フレームの位置を加えた中央座標を返す。
 */
export function visibleElementExpression(
  elementExpression: string,
  failureMessage: string,
  options: { requireHitTarget?: boolean } = {},
): string {
  return `(async () => {
    const deadline = Date.now() + ${E2E_TIMEOUT_MS / 2};
    const requireHitTarget = ${options.requireHitTarget ?? true};
    let lastState = '要素が見つかりません';
    while (Date.now() < deadline) {
      const element = ${elementExpression};
      const rect = element?.getBoundingClientRect();
      if (!rect) {
        lastState = '要素が見つかりません';
      } else if (rect.width > 0 && rect.height > 0) {
        const x = rect.x + rect.width / 2;
        const y = rect.y + rect.height / 2;
        const hit = requireHitTarget ? element.ownerDocument.elementFromPoint(x, y) : null;
        if (!requireHitTarget || (hit && element.contains(hit))) {
          const frameRect = element.ownerDocument?.defaultView?.frameElement?.getBoundingClientRect();
          return { x: (frameRect?.x ?? 0) + x, y: (frameRect?.y ?? 0) + y };
        }
        lastState = hit
          ? '中央が別の要素に覆われています (' + hit.tagName + ' class=' + JSON.stringify(hit.getAttribute('class')) + ')'
          : '中央に当たる要素がありません';
      } else {
        lastState = '要素の幅または高さが 0 です';
      }
      await new Promise(resolve => setTimeout(resolve, ${E2E_POLL_MS}));
    }
    throw new Error(${JSON.stringify(failureMessage)} + ': ' + lastState);
  })()`;
}
