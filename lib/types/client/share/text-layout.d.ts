/**
 * Pure text → segment fold for share-card text blocks (ticket 03).
 *
 * Deliberately NOT a markdown parser: the transcripts the share card renders
 * are *mostly* markdown, and the readability wins that matter on a phone-size
 * image are structures recognizable from line shape alone — fenced/indented
 * code, list items, pipe tables. Everything else stays one pre-wrapped
 * paragraph, which degrades gracefully (raw text still reads), instead of
 * half-parsing markup into broken pseudo-HTML.
 *
 * No React and no DOM in this file on purpose: the share-image check script
 * (ticket 04) imports it through Node type stripping, which rejects JSX, so
 * the fold must live in a JSX-free module.
 */
export type ShareTextSegment = {
    kind: 'para';
    text: string;
} | {
    kind: 'code';
    lines: string[];
} | {
    kind: 'list';
    items: Array<{
        marker: string;
        text: string;
    }>;
} | {
    kind: 'table';
    lines: string[];
};
export declare function segmentShareText(text: string): ShareTextSegment[];
//# sourceMappingURL=text-layout.d.ts.map