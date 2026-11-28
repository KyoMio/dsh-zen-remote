/**
 * Share-card pure template (ticket 03, PLAN §5.1): renders the share-export
 * transcript JSON as one self-styled card — header strip, user bubbles,
 * assistant prose, brand footer.
 *
 * Hard rule for this file: EVERY element carries only an inline `style`, no
 * `className`, no style-module imports. The ticket-04 rasterizer deep-clones
 * this tree into an SVG `<foreignObject>` and paints it as an image — an
 * image loads no stylesheets, so the card must be fully self-describing. The
 * same rule is why wide content (long code lines, pipe tables) renders at
 * natural width with `overflow` left visible: hiding or clipping it here
 * would silently drop it from the exported PNG (adaptive slice width is
 * ticket 04's job; this template just must never lie about content width).
 */
import type { ReactNode } from 'react';
export type ShareBlock = {
    kind: 'text';
    text: string;
} | {
    kind: 'image';
};
export interface ShareTurn {
    role: 'user' | 'assistant';
    seq: number;
    blocks: ShareBlock[];
}
export interface ShareTheme {
    text: string;
    textSecondary: string;
    textTertiary: string;
    cardBg: string;
    codeBg: string;
    bubbleBg: string;
    bubbleText: string;
    accent: string;
    border: string;
    fontFamily: string;
    monoFamily: string;
}
export declare const DEFAULT_SHARE_THEME: ShareTheme;
/**
 * Read the host theme once (per render call). A raw value that still contains
 * `var(` means the engine returned it un-substituted — treated as missing so
 * the default palette wins over a broken declaration.
 * @returns concrete theme values for this render.
 */
export declare function readShareTheme(): ShareTheme;
export interface ShareCardCopy {
    turnsLabel: (count: number) => string;
    generatedBy: string;
    image: string;
}
export interface ShareCardProps {
    title: string;
    subtitle?: string;
    createdAt?: number;
    turns: readonly ShareTurn[];
    width?: number;
    copy: ShareCardCopy;
}
/**
 * The share card. A pure template: no hooks, no effects, no context — the
 * same JSX must render identically inside the page (preview) and inside a
 * cloned `<foreignObject>` (rasterize).
 */
export declare function ShareCard({ title, subtitle, createdAt, turns, width, copy }: ShareCardProps): ReactNode;
//# sourceMappingURL=share-card.d.ts.map