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
const VERSIONS = [
    { version: 1, size: 21, blocks: 1, dataPerBlock: 19, eccPerBlock: 7, alignment: null, capacity: 17 },
    { version: 2, size: 25, blocks: 1, dataPerBlock: 34, eccPerBlock: 10, alignment: [6, 18], capacity: 32 },
    { version: 3, size: 29, blocks: 1, dataPerBlock: 55, eccPerBlock: 15, alignment: [6, 22], capacity: 53 },
    { version: 4, size: 33, blocks: 1, dataPerBlock: 80, eccPerBlock: 20, alignment: [6, 26], capacity: 78 },
    { version: 5, size: 37, blocks: 1, dataPerBlock: 108, eccPerBlock: 26, alignment: [6, 30], capacity: 106 },
    { version: 6, size: 41, blocks: 2, dataPerBlock: 68, eccPerBlock: 18, alignment: [6, 34], capacity: 134 },
    { version: 7, size: 45, blocks: 2, dataPerBlock: 78, eccPerBlock: 20, alignment: [6, 22, 38], capacity: 154 },
    { version: 8, size: 49, blocks: 2, dataPerBlock: 97, eccPerBlock: 24, alignment: [6, 24, 42], capacity: 192 },
];
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
    let value = 1;
    for (let exponent = 0; exponent < 255; exponent++) {
        EXP[exponent] = value;
        LOG[value] = exponent;
        value <<= 1;
        if (value & 0x100)
            value ^= 0x11d;
    }
    for (let exponent = 255; exponent < 512; exponent++)
        EXP[exponent] = EXP[exponent - 255] ?? 0;
}
function gfMul(a, b) {
    if (a === 0 || b === 0)
        return 0;
    const la = LOG[a];
    const lb = LOG[b];
    if (la === undefined || lb === undefined)
        return 0;
    return EXP[la + lb] ?? 0;
}
function rsRemainder(data, eccLen) {
    let generator = [1];
    for (let i = 0; i < eccLen; i++) {
        const next = new Array(generator.length + 1).fill(0);
        for (let j = 0; j < generator.length; j++) {
            const coefficient = generator[j];
            if (coefficient === undefined)
                continue;
            const low = next[j] ?? 0;
            const high = next[j + 1] ?? 0;
            next[j] = low ^ coefficient;
            next[j + 1] = high ^ gfMul(coefficient, EXP[i] ?? 0);
        }
        generator = next;
    }
    const remainder = new Uint8Array(eccLen);
    for (const byte of data) {
        const factor = byte ^ (remainder[0] ?? 0);
        remainder.copyWithin(0, 1);
        remainder[eccLen - 1] = 0;
        if (factor !== 0) {
            for (let i = 0; i < eccLen; i++) {
                remainder[i] = (remainder[i] ?? 0) ^ gfMul(generator[i + 1] ?? 0, factor);
            }
        }
    }
    return remainder;
}
class BitBuffer {
    bits = [];
    push(value, length) {
        for (let shift = length - 1; shift >= 0; shift--)
            this.bits.push((value >>> shift) & 1);
    }
}
function buildCodewords(text, version) {
    const totalData = version.blocks * version.dataPerBlock;
    const buffer = new BitBuffer();
    buffer.push(0b0100, 4);
    buffer.push(text.length, 8);
    for (const byte of text)
        buffer.push(byte, 8);
    buffer.push(0, Math.min(4, totalData * 8 - buffer.bits.length));
    while (buffer.bits.length % 8 !== 0)
        buffer.push(0, 1);
    const bytes = [];
    for (let i = 0; i < buffer.bits.length; i += 8) {
        let byte = 0;
        for (let j = 0; j < 8; j++)
            byte = (byte << 1) | (buffer.bits[i + j] ?? 0);
        bytes.push(byte);
    }
    for (let pad = 0; bytes.length < totalData; pad++)
        bytes.push(pad % 2 === 0 ? 0xec : 0x11);
    const dataBlocks = [];
    const eccBlocks = [];
    for (let i = 0; i < version.blocks; i++) {
        const slice = Uint8Array.from(bytes.slice(i * version.dataPerBlock, (i + 1) * version.dataPerBlock));
        dataBlocks.push(slice);
        eccBlocks.push(rsRemainder(slice, version.eccPerBlock));
    }
    const interleaved = [];
    for (let col = 0; col < version.dataPerBlock; col++) {
        for (let b = 0; b < version.blocks; b++)
            interleaved.push(dataBlocks[b][col]);
    }
    for (let col = 0; col < version.eccPerBlock; col++) {
        for (let b = 0; b < version.blocks; b++)
            interleaved.push(eccBlocks[b][col]);
    }
    return Uint8Array.from(interleaved);
}
function blankGrid(size) {
    return Array.from({ length: size }, () => new Array(size).fill(null));
}
function placeFinder(grid, row, col) {
    const n = grid.length;
    for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
            const r = row + dr;
            const c = col + dc;
            if (r < 0 || r >= n || c < 0 || c >= n)
                continue;
            const inRing = dr >= 0 && dr <= 6 && (dc === 0 || dc === 6);
            const inRing2 = dc >= 0 && dc <= 6 && (dr === 0 || dr === 6);
            const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
            const target = grid[r];
            if (target !== undefined)
                target[c] = inRing || inRing2 || inCore;
        }
    }
}
function placeAlignment(grid, centers) {
    for (const row of centers) {
        for (const col of centers) {
            let overlapsFinder = false;
            for (const [fr, fc] of [[0, 0], [0, grid.length - 7], [grid.length - 7, 0]]) {
                if (row >= fr - 1 && row <= fr + 7 && col >= fc - 1 && col <= fc + 7)
                    overlapsFinder = true;
            }
            if (overlapsFinder)
                continue;
            for (let dr = -2; dr <= 2; dr++) {
                for (let dc = -2; dc <= 2; dc++) {
                    const target = grid[row + dr];
                    if (target !== undefined)
                        target[col + dc] = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
                }
            }
        }
    }
}
function placeVersionBits(grid, version) {
    if (version < 7)
        return;
    let rem = version << 12;
    for (let i = 5; i >= 0; i--) {
        if ((rem >>> (i + 12)) & 1)
            rem ^= 0x1f25 << i;
    }
    const bits = (version << 12) | rem;
    const n = grid.length;
    for (let i = 0; i < 18; i++) {
        const bit = ((bits >>> i) & 1) === 1;
        const row = Math.floor(i / 3);
        const col = (i % 3) + n - 11;
        const rTarget = grid[row];
        if (rTarget !== undefined)
            rTarget[col] = bit;
        const cTarget = grid[col];
        if (cTarget !== undefined)
            cTarget[row] = bit;
    }
}
function reserveFormatAreas(grid) {
    const n = grid.length;
    const put = (row, col, value) => {
        const target = grid[row];
        if (target !== undefined)
            target[col] = value;
    };
    for (let i = 0; i <= 8; i++) {
        if (i !== 6)
            put(8, i, false);
        if (i !== 6)
            put(i, 8, false);
    }
    for (let i = 0; i < 8; i++) {
        put(n - 1 - i, 8, false);
        put(8, n - 1 - i, false);
    }
    put(n - 8, 8, true);
}
function formatBits(mask) {
    const data = (0b01 << 3) | mask;
    let rem = data << 10;
    for (let i = 4; i >= 0; i--) {
        if ((rem >>> (i + 10)) & 1)
            rem ^= 0x537 << i;
    }
    return ((data << 10) | rem) ^ 0x5412;
}
function placeFormat(grid, mask) {
    const n = grid.length;
    const bits = formatBits(mask);
    // ISO/IEC 18004 Figure 25: bit 14 (MSB) sits at (8, 0) / (n - 1, 8) and
    // bit 0 (LSB) sits at (0, 8) / (8, n - 1). Placing LSB-first reverses the
    // 15-bit BCH codeword and makes every real scanner reject the symbol.
    const bit = (index) => ((bits >>> index) & 1) === 1;
    const put = (row, col, value) => {
        const target = grid[row];
        if (target !== undefined)
            target[col] = value;
    };
    for (let i = 0; i <= 5; i++)
        put(8, i, bit(14 - i));
    put(8, 7, bit(8));
    put(8, 8, bit(7));
    put(7, 8, bit(6));
    for (let i = 9; i <= 14; i++)
        put(14 - i, 8, bit(14 - i));
    for (let i = 0; i <= 6; i++)
        put(n - 1 - i, 8, bit(14 - i));
    for (let i = 7; i <= 14; i++)
        put(8, n - 15 + i, bit(14 - i));
}
function placeData(grid, codewords) {
    const n = grid.length;
    const maskFlips = (row, col) => (row + col) % 2 === 0;
    let bitIndex = 7;
    let byteIndex = 0;
    let increment = -1;
    let row = n - 1;
    for (let right = n - 1; right >= 0; right -= 2) {
        if (right === 6)
            right = 5;
        while (true) {
            const cells = grid[row];
            if (cells === undefined)
                break;
            for (let col = right; col >= right - 1; col--) {
                const current = cells[col];
                if (current !== true && current !== false) {
                    let dark = false;
                    const byte = codewords[byteIndex];
                    if (byte !== undefined && byteIndex < codewords.length)
                        dark = ((byte >>> bitIndex) & 1) === 1;
                    if (maskFlips(row, col))
                        dark = !dark;
                    cells[col] = dark;
                    bitIndex -= 1;
                    if (bitIndex === -1) {
                        byteIndex += 1;
                        bitIndex = 7;
                    }
                }
            }
            row += increment;
            if (row < 0 || row >= n) {
                row -= increment;
                increment = -increment;
                break;
            }
        }
    }
}
export function qrMatrix(text) {
    const bytes = new TextEncoder().encode(text);
    const version = VERSIONS.find((candidate) => candidate.capacity >= bytes.length);
    if (version === undefined)
        return null;
    const grid = blankGrid(version.size);
    placeFinder(grid, 0, 0);
    placeFinder(grid, 0, version.size - 7);
    placeFinder(grid, version.size - 7, 0);
    if (version.alignment !== null)
        placeAlignment(grid, version.alignment);
    for (let i = 8; i < version.size - 8; i++) {
        const timingRow = grid[6];
        const column = grid[i];
        if (timingRow !== undefined && timingRow[i] === null)
            timingRow[i] = i % 2 === 0;
        if (column !== undefined && column[6] === null)
            column[6] = i % 2 === 0;
    }
    placeVersionBits(grid, version.version);
    reserveFormatAreas(grid);
    const codewords = buildCodewords(bytes, version);
    placeData(grid, codewords);
    placeFormat(grid, 0);
    return grid.map((row) => row.map((cell) => cell === true));
}
const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++)
            c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[i] = c >>> 0;
    }
    return table;
})();
function crc32(bytes, start = 0, end = bytes.length) {
    let c = 0xffffffff;
    for (let i = start; i < end; i++)
        c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}
function adler32(bytes) {
    let a = 1;
    let b = 0;
    for (let i = 0; i < bytes.length; i++) {
        a = (a + bytes[i]) % 65521;
        b = (b + a) % 65521;
    }
    return ((b << 16) | a) >>> 0;
}
function writeU32BE(buf, offset, val) {
    buf[offset] = (val >>> 24) & 0xff;
    buf[offset + 1] = (val >>> 16) & 0xff;
    buf[offset + 2] = (val >>> 8) & 0xff;
    buf[offset + 3] = val & 0xff;
}
function makePngChunk(type, data) {
    const chunk = new Uint8Array(12 + data.length);
    writeU32BE(chunk, 0, data.length);
    for (let i = 0; i < 4; i++)
        chunk[4 + i] = type.charCodeAt(i);
    chunk.set(data, 8);
    writeU32BE(chunk, 8 + data.length, crc32(chunk, 4, 8 + data.length));
    return chunk;
}
function zlibStored(raw) {
    const MAX_BLOCK = 65535;
    const blocks = Math.max(1, Math.ceil(raw.length / MAX_BLOCK));
    const out = new Uint8Array(2 + raw.length + blocks * 5 + 4);
    out[0] = 0x78;
    out[1] = 0x01;
    let srcOff = 0;
    let dstOff = 2;
    for (let i = 0; i < blocks; i++) {
        const len = Math.min(MAX_BLOCK, raw.length - srcOff);
        const last = i === blocks - 1 ? 1 : 0;
        out[dstOff++] = last;
        out[dstOff++] = len & 0xff;
        out[dstOff++] = (len >>> 8) & 0xff;
        const nlen = ~len & 0xffff;
        out[dstOff++] = nlen & 0xff;
        out[dstOff++] = (nlen >>> 8) & 0xff;
        if (len > 0) {
            out.set(raw.subarray(srcOff, srcOff + len), dstOff);
            srcOff += len;
            dstOff += len;
        }
    }
    writeU32BE(out, dstOff, adler32(raw));
    return out;
}
function encodeBytesBase64(bytes) {
    let bin = '';
    const STEP = 0x4000;
    for (let i = 0; i < bytes.length; i += STEP) {
        bin += String.fromCharCode(...bytes.subarray(i, i + STEP));
    }
    return btoa(bin);
}
/**
 * Encodes a QR matrix as a crisp 1-bit grayscale PNG data URL (`data:image/png;base64,...`)
 * so UI surfaces render a real bitmap image rather than multi-rect SVGs or text blocks.
 */
export function qrPngDataUrl(text, options) {
    const matrix = qrMatrix(text);
    if (matrix === null)
        return null;
    const scale = Math.max(1, Math.min(16, Math.floor(options?.scale ?? 6)));
    const margin = Math.max(0, Math.min(16, Math.floor(options?.margin ?? 4)));
    const modules = matrix.length;
    const size = (modules + margin * 2) * scale;
    const rowBytes = Math.ceil(size / 8);
    const stride = 1 + rowBytes;
    const raw = new Uint8Array(stride * size);
    raw.fill(0xff);
    for (let py = 0; py < size; py++) {
        const rowOff = py * stride;
        raw[rowOff] = 0x00;
        const modRow = Math.floor(py / scale) - margin;
        if (modRow < 0 || modRow >= modules)
            continue;
        const cells = matrix[modRow];
        if (cells === undefined)
            continue;
        for (let modCol = 0; modCol < modules; modCol++) {
            if (!cells[modCol])
                continue;
            const xStart = (modCol + margin) * scale;
            for (let sx = 0; sx < scale; sx++) {
                const px = xStart + sx;
                raw[rowOff + 1 + (px >>> 3)] &= ~(0x80 >>> (px & 7));
            }
        }
    }
    const ihdr = new Uint8Array(13);
    writeU32BE(ihdr, 0, size);
    writeU32BE(ihdr, 4, size);
    ihdr[8] = 1; // 1-bit depth
    ihdr[9] = 0; // grayscale: 0=black, 1=white
    const ihdrChunk = makePngChunk('IHDR', ihdr);
    const idatChunk = makePngChunk('IDAT', zlibStored(raw));
    const iendChunk = makePngChunk('IEND', new Uint8Array(0));
    const png = new Uint8Array(PNG_SIG.length + ihdrChunk.length + idatChunk.length + iendChunk.length);
    let off = 0;
    png.set(PNG_SIG, off);
    off += PNG_SIG.length;
    png.set(ihdrChunk, off);
    off += ihdrChunk.length;
    png.set(idatChunk, off);
    off += idatChunk.length;
    png.set(iendChunk, off);
    return `data:image/png;base64,${encodeBytesBase64(png)}`;
}
//# sourceMappingURL=qr.js.map