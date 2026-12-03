import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { clickWorkbenchElement, visibleElementExpression } from '../e2e/workbench';
import { E2E_POLL_MS, E2E_TIMEOUT_MS, CONTEXT_MENU_SETTLE_MS } from '../e2e/timeouts';
import { temporaryDirectory } from './fixtures';

describe('workbench', () => {
  const overlay = { tagName: 'DIV', getAttribute: () => 'overlay' };

  it('表示待ちは中央に別の要素が重なっている間は待ち、対象の子要素に届く座標を返す', async () => {
    vi.useFakeTimers();
    const child = {};
    let hit: object = overlay;
    const target = {
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 20, height: 10 }),
      ownerDocument: { elementFromPoint: (x: number, y: number) => (x === 10 && y === 5 ? hit : null) },
      contains: (node: unknown) => node === child,
    };
    let coordinates: unknown;
    const locating = runInNewContext(visibleElementExpression('target', '対象が表示されませんでした'), {
      target,
      Date,
      setTimeout,
    }) as Promise<{ x: number; y: number }>;
    const located = locating.then((point) => {
      coordinates = point;
    });
    await vi.advanceTimersByTimeAsync(E2E_POLL_MS);
    expect(coordinates).toBeUndefined();
    hit = child;
    await vi.advanceTimersByTimeAsync(E2E_POLL_MS);
    await located;
    expect(coordinates).toEqual({ x: 10, y: 5 });
  });

  it('表示待ちはフレーム内で対象自身に当たる点を、親フレームの位置を加えた座標で返す', async () => {
    const elementFromPoint = vi.fn((): unknown => target);
    const target = {
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 20, height: 10 }),
      ownerDocument: {
        elementFromPoint,
        defaultView: { frameElement: { getBoundingClientRect: () => ({ x: 100, y: 50 }) } },
      },
      contains: (node: unknown) => node === target,
    };
    const locating = runInNewContext(visibleElementExpression('target', '対象が表示されませんでした'), {
      target,
      Date,
      setTimeout,
    }) as Promise<unknown>;
    await expect(locating).resolves.toEqual({ x: 110, y: 55 });
    expect(elementFromPoint).toHaveBeenCalledWith(10, 5);
  });

  it('表示待ちは当たり判定を外すと、中央が覆われていても最初の評価で座標を返す', async () => {
    vi.useFakeTimers();
    const target = {
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 20, height: 10 }),
      ownerDocument: { elementFromPoint: () => overlay },
      contains: (node: unknown) => node === target,
    };
    const locating = runInNewContext(
      visibleElementExpression('target', '対象が表示されませんでした', { requireHitTarget: false }),
      { target, Date, setTimeout },
    ) as Promise<unknown>;
    let coordinates: unknown;
    const located = locating.then((point) => {
      coordinates = point;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinates).toEqual({ x: 10, y: 5 });
    await located;
  });

  it.each([
    ['要素なし', undefined, '要素が見つかりません'],
    ['幅が 0', { x: 0, y: 0, width: 0, height: 10 }, '要素の幅または高さが 0 です'],
    ['高さが 0', { x: 0, y: 0, width: 20, height: 0 }, '要素の幅または高さが 0 です'],
    ['中央が画面外', { x: -20, y: 0, width: 20, height: 10 }, '中央に当たる要素がありません'],
    [
      '中央が覆われたまま',
      { x: 0, y: 0, width: 20, height: 10 },
      '中央が別の要素に覆われています (DIV class="overlay")',
    ],
  ])('表示待ちは %s なら期限付きで失敗する', async (scenario, rect, detail) => {
    vi.useFakeTimers();
    const target = rect && {
      getBoundingClientRect: () => rect,
      ownerDocument: {
        elementFromPoint: (x: number): unknown => {
          if (x < 0) {
            return null;
          }
          return scenario === '中央が覆われたまま' ? overlay : target;
        },
      },
      contains: (node: unknown) => node === target,
    };
    let currentTarget: typeof target = undefined;
    const locating = runInNewContext(visibleElementExpression('findTarget()', '対象が表示されませんでした'), {
      findTarget: () => currentTarget,
      Date,
      setTimeout,
    }) as Promise<unknown>;
    const settled = vi.fn();
    void locating.then(settled, settled);
    currentTarget = target;
    await vi.advanceTimersByTimeAsync(E2E_TIMEOUT_MS / 2 - 1);
    expect(settled).not.toHaveBeenCalled();
    const rejected = expect(locating).rejects.toThrow(`対象が表示されませんでした: ${detail}`);
    await vi.advanceTimersByTimeAsync(E2E_POLL_MS);
    await rejected;
  });

  it.each(['user-data-dir未設定', '画面なし'])('CDP の接続先がなければ接続せずに拒否する: %s', async (missing) => {
    const directory = await temporaryDirectory();
    await writeFile(join(directory, 'DevToolsActivePort'), '1234\n');
    vi.stubEnv('VSREVIEW_E2E_USER_DATA', missing === 'user-data-dir未設定' ? undefined : directory);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: () => Promise.resolve([{ type: 'worker' }]) }));
    const socket = vi.fn();
    vi.stubGlobal('WebSocket', socket);
    await expect(clickWorkbenchElement('({ x: 10, y: 20 })')).rejects.toThrow(
      missing === 'user-data-dir未設定' ? 'user-data-dir' : '画面が見つかりません',
    );
    expect(socket).not.toHaveBeenCalled();
  });
  it.each([
    ['接続タイムアウト', '拒否'],
    ['接続切断', '拒否'],
    ['接続エラー', '拒否'],
    ['要求タイムアウト', '拒否'],
    ['要求中の切断', '拒否'],
    ['要求エラー', '拒否'],
    ['壊れた応答', '拒否'],
    ['CDP エラー', '拒否'],
    ['クリック', 'クリック'],
    ['右クリック', 'クリック'],
    ['異なるID', 'クリック'],
    ['座標なし', '拒否'],
  ])('CDP は %s で %s して接続を閉じる', async (scenario, expected) => {
    const coordinates = scenario === '異なるID' ? { x: 57, y: 93 } : { x: 10, y: 20 };
    const directory = await temporaryDirectory();
    await writeFile(join(directory, 'DevToolsActivePort'), '1234\n');
    vi.stubEnv('VSREVIEW_E2E_USER_DATA', directory);
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue({ json: () => Promise.resolve([{ type: 'page', webSocketDebuggerUrl: 'ws://localhost' }]) }),
    );
    let connected!: (socket: FakeSocket) => void;
    const created = new Promise<FakeSocket>((resolve) => {
      connected = resolve;
    });
    let requested!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
      requested = resolve;
    });
    class FakeSocket {
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      close = vi.fn();
      send = vi.fn((data: string) => {
        requested();
        const { id, method } = JSON.parse(data) as { id: number; method: string };
        if (scenario === '壊れた応答') {
          this.onmessage?.({ data: '{' } as MessageEvent<string>);
        } else if (scenario === 'CDP エラー') {
          this.onmessage?.({ data: JSON.stringify({ id, error: 'rejected' }) } as MessageEvent<string>);
        } else if (['クリック', '右クリック', '異なるID', '座標なし'].includes(scenario)) {
          if (scenario === '異なるID') {
            this.onmessage?.({ data: JSON.stringify({ id: id + 1, error: 'ignore' }) } as MessageEvent<string>);
          }
          const result =
            method === 'Runtime.evaluate' ? { result: scenario === '座標なし' ? {} : { value: coordinates } } : {};
          this.onmessage?.({ data: JSON.stringify({ id, result }) } as MessageEvent<string>);
        }
      });
      constructor() {
        connected(this);
      }
    }
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.useFakeTimers();
    const expression = `(${JSON.stringify(coordinates)})`;
    const button = scenario === '右クリック' ? 'right' : 'left';
    const pending = clickWorkbenchElement(expression, button);
    const failures: Record<string, string | typeof SyntaxError> = {
      接続タイムアウト: 'CDP の応答が期限内に届きませんでした',
      接続切断: 'CDP の接続が閉じられました',
      接続エラー: 'CDP の接続に失敗しました',
      要求タイムアウト: 'CDP の応答が期限内に届きませんでした',
      要求中の切断: 'CDP の接続が閉じられました',
      要求エラー: 'CDP の接続に失敗しました',
      壊れた応答: SyntaxError,
      'CDP エラー': 'rejected',
      座標なし: 'evaluated',
    };
    const result =
      expected === 'クリック'
        ? expect(pending).resolves.toBeUndefined()
        : expect(pending).rejects.toThrow(failures[scenario]);
    const socket = await created;
    if (!scenario.startsWith('接続')) {
      socket.onopen?.();
      await requestStarted;
    }
    if (scenario.endsWith('タイムアウト')) {
      await vi.advanceTimersByTimeAsync(E2E_TIMEOUT_MS);
    } else if (scenario.endsWith('切断')) {
      socket.onclose?.();
    } else if (scenario.endsWith('エラー') && scenario !== 'CDP エラー') {
      socket.onerror?.();
    }
    if (scenario === '右クリック') {
      let settled = false;
      // 失敗の判定は後続の await result に任せ、ここでは未処理 rejection にしない。
      void pending.then(
        () => {
          settled = true;
        },
        () => undefined,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      expect(socket.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(CONTEXT_MENU_SETTLE_MS);
      expect(settled).toBe(true);
    }
    await result;
    expect(socket.close).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    if (expected === 'クリック') {
      const requests = socket.send.mock.calls.map(
        ([data]) => JSON.parse(data) as { method: string; params: Record<string, unknown> },
      );
      expect(requests.map(({ method }) => method)).toEqual([
        'Runtime.evaluate',
        'Input.dispatchMouseEvent',
        'Input.dispatchMouseEvent',
      ]);
      expect(requests[0]?.params).toMatchObject({ expression });
      const mouse = { ...coordinates, button, clickCount: 1 };
      expect(requests.slice(1).map(({ params }) => params)).toEqual([
        { ...mouse, type: 'mousePressed' },
        { ...mouse, type: 'mouseReleased' },
      ]);
    }
  });
});
