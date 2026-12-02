/**
 * Minimal QR encoder (GW-10): byte mode, versions 1–8, ECC level L, fixed
 * mask 0 — supports up to 192 bytes (covering long pre-authorized URLs) with
 * single- and two-block RS interleaving plus v7–v8 version bits. Returns the
 * module matrix (true = dark) or null when the text exceeds v8 capacity.
 * Pure: the check script verifies it at decoder level (RS syndromes all-zero +
 * data recovery + format-info BCH).
 *
 * Standard QR constants only: sizes 21..49 (v1..v8), Galois field 0x11d,
 * format-info generator 0x537 XOR-mask 0x5412, version-info generator 0x1f25.
 */
export declare function qrMatrix(text: string): boolean[][] | null;
/**
 * Encodes a QR matrix as a crisp 1-bit grayscale PNG data URL (`data:image/png;base64,...`)
 * so UI surfaces render a real bitmap image rather than multi-rect SVGs or text blocks.
 */
export declare function qrPngDataUrl(text: string, options?: {
    scale?: number;
    margin?: number;
}): string | null;
//# sourceMappingURL=qr.d.ts.map