import { qrMatrix as sharedQrMatrix, qrPngDataUrl as sharedQrPngDataUrl } from '../shared/qr.ts'

const MAX_PLUGIN_QR_VERSION = 8

export function qrMatrix(text: string): boolean[][] | null {
  return sharedQrMatrix(text, { maxVersion: MAX_PLUGIN_QR_VERSION })
}

export function qrPngDataUrl(
  text: string,
  options?: { scale?: number | undefined; margin?: number | undefined },
): string | null {
  return sharedQrPngDataUrl(text, { ...options, maxVersion: MAX_PLUGIN_QR_VERSION })
}
