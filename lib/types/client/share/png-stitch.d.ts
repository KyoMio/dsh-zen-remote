/**
 * Streaming PNG long-image stitcher (ticket 07, PLAN §4.5).
 *
 * The rasterizer still paints slice-by-slice (each slice stays under the iOS
 * canvas budget), but the DELIVERABLE is one PNG: this module concatenates the
 * slices' scanlines into a single image — PNG signature + IHDR (whole-image
 * size, 8-bit RGBA) + IDAT (zlib stream, scanline filter 0) + IEND, CRC32
 * computed against a self-carried table, compression via the platform's
 * `CompressionStream('deflate')` whose output already IS the zlib-wrapped
 * deflate stream the PNG IDAT chunk requires.
 *
 * Streaming discipline (the whole point of a custom stitcher): slices are
 * decoded one at a time (createImageBitmap → offscreen canvas getImageData →
 * per-row writeRow → release) so the raw pixels of the WHOLE image are never
 * held; only the compressed output accumulates, as a Blob.
 *
 * Module contract (same one share-flow.ts honors): scripts/check-share-image.mjs
 * imports this file through Node type stripping, which EXECUTES module scope —
 * so everything here is pure math at module scope, and every browser global
 * (CompressionStream, createImageBitmap, document, Blob) is touched only
 * inside function/class bodies. The file is an import-free leaf.
 */
export declare function crc32(bytes: Uint8Array): number;
export declare const PNG_SIGNATURE: Uint8Array<ArrayBuffer>;
export declare function pngChunk(type: string, data: Uint8Array): Uint8Array<ArrayBuffer>;
/** IHDR payload: width/height big-endian, 8 bits/channel, RGBA (color type 6), deflate, filter 0, no interlace. */
export declare function ihdrData(width: number, height: number): Uint8Array<ArrayBuffer>;
/** The IEND chunk is a constant: empty payload, CRC 0xAE426082. */
export declare const IEND_CHUNK: Uint8Array<ArrayBuffer>;
export declare const MAX_IDAT_CHUNK_BYTES: number;
export declare function splitIdatBytes(data: Uint8Array<ArrayBuffer>, maxBytes: number): Uint8Array<ArrayBuffer>[];
export declare class PngStitchWriter {
    readonly width: number;
    readonly height: number;
    private rowsWritten;
    private closed;
    private readonly writer;
    private readonly drained;
    constructor(width: number, height: number);
    writeRow(rgba: Uint8Array<ArrayBuffer>): Promise<void>;
    finish(): Promise<Blob>;
}
/**
 * Feature probe for the stitch path (ticket 07): CompressionStream gates the
 * whole mechanism (Safari gained it in 16.4, alongside createImageBitmap and
 * Blob — the trio is checked anyway because each is independently load-bearing).
 * Unavailable → the caller falls back to the legacy multi-file delivery.
 */
export declare function supportsPngStitch(): boolean;
export interface StitchSlicePart {
    blob: Blob;
    height: number;
}
export declare function stitchSliceBlobs(parts: readonly StitchSlicePart[], width: number): Promise<Blob>;
//# sourceMappingURL=png-stitch.d.ts.map