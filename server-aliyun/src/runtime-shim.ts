import { timingSafeEqual } from 'node:crypto';

/**
 * Cloudflare Workers extends WebCrypto SubtleCrypto with `timingSafeEqual`.
 * Node.js provides `node:crypto.timingSafeEqual` instead. Install a compliant
 * shim once at startup so Worker code (e.g. worker-debug) runs unmodified.
 */
export function installRuntimeShims(): void {
  const subtle = (globalThis as unknown as { crypto?: { subtle?: Record<string, unknown> } }).crypto?.subtle;
  if (subtle && typeof subtle.timingSafeEqual !== 'function') {
    subtle.timingSafeEqual = (a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer): boolean => {
      const viewA = ArrayBuffer.isView(a)
        ? new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
        : new Uint8Array(a);
      const viewB = ArrayBuffer.isView(b)
        ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
        : new Uint8Array(b);
      if (viewA.byteLength !== viewB.byteLength) {
        throw new TypeError('Input buffers must have the same byte length');
      }
      return timingSafeEqual(viewA, viewB);
    };
  }
}
