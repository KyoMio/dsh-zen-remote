/**
 * File-name, MIME-type, and RFC 6266 Content-Disposition helpers shared by
 * the host streaming download route and the browser save/share actions.
 * Pure and dependency-free so both bundles and tests can import it.
 */
const MIME_BY_EXTENSION = {
    // Documents and text
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    odt: 'application/vnd.oasis.opendocument.text',
    ods: 'application/vnd.oasis.opendocument.spreadsheet',
    odp: 'application/vnd.oasis.opendocument.presentation',
    rtf: 'application/rtf',
    csv: 'text/csv',
    md: 'text/markdown',
    markdown: 'text/markdown',
    txt: 'text/plain',
    text: 'text/plain',
    log: 'text/plain',
    json: 'application/json',
    xml: 'application/xml',
    html: 'text/html',
    htm: 'text/html',
    ehtml: 'text/html',
    shtm: 'text/html',
    shtml: 'text/html',
    css: 'text/css',
    js: 'text/javascript',
    mjs: 'text/javascript',
    cjs: 'text/javascript',
    ts: 'text/plain',
    tsx: 'text/plain',
    jsx: 'text/plain',
    yaml: 'application/yaml',
    yml: 'application/yaml',
    toml: 'application/toml',
    ini: 'text/plain',
    ics: 'text/calendar',
    // Images
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    jfif: 'image/jpeg',
    pjpeg: 'image/jpeg',
    pjp: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    svgz: 'image/svg+xml',
    ico: 'image/x-icon',
    bmp: 'image/bmp',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    avif: 'image/avif',
    heic: 'image/heic',
    heif: 'image/heif',
    xbm: 'image/x-xbitmap',
    // Audio
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    opus: 'audio/ogg',
    flac: 'audio/flac',
    weba: 'audio/webm',
    aac: 'audio/aac',
    // Video
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    mov: 'video/quicktime',
    webm: 'video/webm',
    ogv: 'video/ogg',
    ogm: 'video/ogg',
    mpeg: 'video/mpeg',
    mpg: 'video/mpeg',
    mkv: 'video/x-matroska',
    avi: 'video/x-msvideo',
    // Archives and packages
    zip: 'application/zip',
    gz: 'application/gzip',
    tar: 'application/x-tar',
    tgz: 'application/gzip',
    bz2: 'application/x-bzip2',
    xz: 'application/x-xz',
    '7z': 'application/x-7z-compressed',
    rar: 'application/vnd.rar',
    apk: 'application/vnd.android.package-archive',
    dmg: 'application/x-apple-diskimage',
    mobileconfig: 'application/x-apple-aspen-config',
    wasm: 'application/wasm',
    // Fonts
    woff: 'font/woff',
    woff2: 'font/woff2',
    ttf: 'font/ttf',
    otf: 'font/otf',
    eot: 'application/vnd.ms-fontobject',
};
/** Control, C1, and bidi formatting characters that must never reach a download name. */
const FILENAME_STRIP_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;
/**
 * Exact MIME type for a file name's extension, with a binary fallback for
 * unknown or extensionless names.
 * @param fileName - file name or path; only the final extension is read.
 * @returns the MIME type to send or stamp onto a Blob/File.
 */
export function mimeTypeForFileName(fileName) {
    const dot = fileName.lastIndexOf('.');
    if (dot < 0 || dot === fileName.length - 1)
        return 'application/octet-stream';
    const extension = fileName.slice(dot + 1).toLowerCase();
    return Object.prototype.hasOwnProperty.call(MIME_BY_EXTENSION, extension)
        ? MIME_BY_EXTENSION[extension]
        : 'application/octet-stream';
}
/**
 * MIME type used on the constructed `File` passed to Web Share. Android
 * Chromium's share service expects `.m4a` as `audio/x-m4a` and the HTML
 * extensions as `text/html`; regular HTTP downloads keep the registry above.
 * @param fileName - file name being shared.
 * @returns the MIME type for the Web Share File and canShare probe.
 */
export function shareMimeTypeForFileName(fileName) {
    const dot = fileName.lastIndexOf('.');
    const extension = dot < 0 || dot === fileName.length - 1 ? '' : fileName.slice(dot + 1).toLowerCase();
    if (extension === 'm4a')
        return 'audio/x-m4a';
    return mimeTypeForFileName(fileName);
}
/**
 * Strip bidi overrides/isolates, C0/C1 controls, path separators, and
 * leading/trailing dots or whitespace from a file name. Returns an empty
 * string when nothing safe remains; callers choose their fallback label.
 * @param raw - untrusted file name or path segment.
 * @returns the sanitized file name.
 */
export function sanitizeFileName(raw) {
    if (typeof raw !== 'string')
        return '';
    return raw
        .replace(FILENAME_STRIP_RE, '')
        .replace(/[\\/]+/gu, '')
        .replace(/^[.\s]+/u, '')
        .replace(/[.\s]+$/u, '');
}
function encodeRfc5987(value) {
    let wellFormed = '';
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code >= 0xD800 && code <= 0xDBFF) {
            const next = value.charCodeAt(index + 1);
            if (next >= 0xDC00 && next <= 0xDFFF) {
                wellFormed += value.slice(index, index + 2);
                index += 1;
            }
            else {
                wellFormed += '\uFFFD';
            }
        }
        else if (code >= 0xDC00 && code <= 0xDFFF) {
            wellFormed += '\uFFFD';
        }
        else {
            wellFormed += value[index];
        }
    }
    return encodeURIComponent(wellFormed).replace(/[!'()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}
/**
 * Build an RFC 6266 Content-Disposition value with an ASCII-safe filename
 * fallback and an RFC 5987 UTF-8 `filename*` parameter whenever the cleaned
 * name is not plain printable ASCII.
 * @param fileName - untrusted file name.
 * @param disposition - attachment (default) or inline.
 * @returns the header value.
 */
export function buildAttachmentDisposition(fileName, disposition = 'attachment') {
    const kind = disposition === 'inline' ? 'inline' : 'attachment';
    const cleaned = sanitizeFileName(fileName);
    const source = cleaned === '' ? 'download' : cleaned;
    const fallback = source.replace(/[^\x20-\x7E]/gu, '_').replace(/["\\]/gu, '_') || 'download';
    if (fallback === source)
        return `${kind}; filename="${fallback}"`;
    return `${kind}; filename="${fallback}"; filename*=UTF-8''${encodeRfc5987(source)}`;
}
//# sourceMappingURL=mime-types.js.map