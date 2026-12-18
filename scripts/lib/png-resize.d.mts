export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export function crc32(bytes: Uint8Array): number;
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null;
export function decodePng(bytes: Uint8Array): RgbaImage | null;
export function encodePng(image: RgbaImage): Buffer;
export function resizeRgba(image: RgbaImage, maxSide: number): RgbaImage;
