import { describe, expect, it } from 'vitest';
import { assertScreenshotPng } from '../e2e/screenshotPng';
import { E2E_SCREEN_HEIGHT, E2E_SCREEN_WIDTH } from '../fixtures/e2eFixtures.mts';

const signature = Buffer.from('89504e470d0a1a0a', 'hex');

function chunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length);
  header.write(type, 4, 'ascii');
  return Buffer.concat([header, data, Buffer.alloc(4)]);
}

function png(
  width = E2E_SCREEN_WIDTH,
  height = E2E_SCREEN_HEIGHT,
  data = Buffer.of(1),
  ...additionalData: Buffer[]
): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  const imageChunks = [data, ...additionalData].map((bytes) => chunk('IDAT', bytes));
  return Buffer.concat([signature, chunk('IHDR', header), ...imageChunks, chunk('IEND', Buffer.alloc(0))]);
}

describe('撮影した PNG の検査', () => {
  it('撮影サイズと一致する画像を受理する', () => {
    expect(() => assertScreenshotPng(png())).not.toThrow();
  });

  it('複数の IDAT チャンクを持つ画像を受理する', () => {
    expect(() =>
      assertScreenshotPng(png(E2E_SCREEN_WIDTH, E2E_SCREEN_HEIGHT, Buffer.of(1), Buffer.of(2))),
    ).not.toThrow();
  });

  it.each([
    [E2E_SCREEN_WIDTH - 1, E2E_SCREEN_HEIGHT],
    [E2E_SCREEN_WIDTH + 1, E2E_SCREEN_HEIGHT],
    [E2E_SCREEN_WIDTH, E2E_SCREEN_HEIGHT - 1],
    [E2E_SCREEN_WIDTH, E2E_SCREEN_HEIGHT + 1],
    [E2E_SCREEN_WIDTH, E2E_SCREEN_HEIGHT - 20],
    [E2E_SCREEN_WIDTH, E2E_SCREEN_HEIGHT + 20],
  ])('%i × %i を拒否する', (width, height) => {
    expect(() => assertScreenshotPng(png(width, height))).toThrow('画像サイズが想定外です');
  });

  const wrongSignature = png();
  wrongSignature.writeUInt8(0);
  const wrongHeaderLength = png();
  wrongHeaderLength.writeUInt32BE(12, signature.length);
  const wrongHeaderType = png();
  wrongHeaderType.write('IDAT', signature.length + 4, 'ascii');

  it.each([
    ['空', Buffer.alloc(0)],
    ['別形式（署名が不一致）', wrongSignature],
    ['先頭チャンクの長さが不正', wrongHeaderLength],
    ['先頭チャンクが IHDR ではない', wrongHeaderType],
  ])('%s の入力をヘッダーのエラーで拒否する', (_name, input) => {
    expect(() => assertScreenshotPng(input)).toThrow('PNG のヘッダーがありません');
  });

  const end = chunk('IEND', Buffer.alloc(0));
  const imageDataOffset = signature.length + chunk('IHDR', Buffer.alloc(13)).length;
  const oversizedChunk = png();
  oversizedChunk.writeUInt32BE(oversizedChunk.length, imageDataOffset);

  it.each([
    ['画像データが空', png(E2E_SCREEN_WIDTH, E2E_SCREEN_HEIGHT, Buffer.alloc(0))],
    ['チャンクの途中で切れている', png().subarray(0, -1)],
    ['終端チャンクがない', png().subarray(0, -end.length)],
    ['チャンクの宣言長が残りを超える', oversizedChunk],
    ['終端の後ろに余分なバイトがある', Buffer.concat([png(), Buffer.of(0)])],
    ['終端チャンクの長さがゼロではない', Buffer.concat([png().subarray(0, -end.length), chunk('IEND', Buffer.of(1))])],
    ['IDAT チャンクがない', Buffer.concat([png().subarray(0, imageDataOffset), end])],
  ])('%s の入力を画像データまたは終端のエラーで拒否する', (_name, input) => {
    expect(() => assertScreenshotPng(input)).toThrow('PNG の画像データまたは終端がありません');
  });
});
