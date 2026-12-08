import { E2E_SCREEN_HEIGHT, E2E_SCREEN_WIDTH } from '../fixtures/e2eFixtures.mts';

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const chunkOverhead = 12;
const headerLength = 13;

export function assertScreenshotPng(png: Buffer): void {
  const start = pngSignature.length;
  if (
    png.length < start + chunkOverhead + headerLength ||
    !png.subarray(0, start).equals(pngSignature) ||
    png.readUInt32BE(start) !== headerLength ||
    png.toString('ascii', start + 4, start + 8) !== 'IHDR'
  ) {
    throw new Error('PNG のヘッダーがありません');
  }

  const width = png.readUInt32BE(start + 8);
  const height = png.readUInt32BE(start + 12);
  if (width !== E2E_SCREEN_WIDTH || height !== E2E_SCREEN_HEIGHT) {
    throw new Error(`画像サイズが想定外です (${width} × ${height})`);
  }

  let hasImageData = false;
  for (let offset = start + chunkOverhead + headerLength; offset + chunkOverhead <= png.length;) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    offset += chunkOverhead + length;
    if (offset > png.length) {
      break;
    }
    if (type === 'IEND') {
      if (length === 0 && offset === png.length && hasImageData) {
        return;
      }
      break;
    }
    hasImageData ||= type === 'IDAT' && length > 0;
  }
  throw new Error('PNG の画像データまたは終端がありません');
}
