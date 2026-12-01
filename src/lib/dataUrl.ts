import type { ImageBlob } from '../providers/types.js';

const ALLOWED_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);

function matchesMagicBytes(mime: string, data: Buffer): boolean {
  if (mime === 'image/png') {
    return (
      data.length >= 8 &&
      data[0] === 0x89 &&
      data[1] === 0x50 &&
      data[2] === 0x4e &&
      data[3] === 0x47 &&
      data[4] === 0x0d &&
      data[5] === 0x0a &&
      data[6] === 0x1a &&
      data[7] === 0x0a
    );
  }
  if (mime === 'image/jpeg') {
    return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }
  if (mime === 'image/webp') {
    return (
      data.length >= 12 &&
      data.subarray(0, 4).toString('ascii') === 'RIFF' &&
      data.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

/** data URL → 이미지 바이트. 허용 형식(png/jpeg/webp)과 실제 시그니처가 맞지 않으면 null. */
export function parseImageDataUrl(value: unknown): ImageBlob | null {
  if (typeof value !== 'string') return null;
  const m = /^data:([^;,]+);base64,(.+)$/s.exec(value);
  if (!m || !ALLOWED_MIME.has(m[1]!)) return null;
  const data = Buffer.from(m[2]!, 'base64');
  if (!data.length || !matchesMagicBytes(m[1]!, data)) return null;
  return { mimeType: m[1]!, data };
}

export function toDataUrl(image: ImageBlob): string {
  return `data:${image.mimeType};base64,${image.data.toString('base64')}`;
}
