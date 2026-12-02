/**
 * Single source of truth for locating the composer's editing element across
 * legacy <textarea> hosts and DSH >= 0.1.5 Lexical [data-composer-input] hosts.
 */
export declare const COMPOSER_INPUT_SELECTOR = ":is(textarea, [data-composer-input])";
export declare function findComposerField(node: unknown, containerSelector?: string): HTMLElement | null;
export declare function findComposerInput(root?: ParentNode): HTMLElement | null;
//# sourceMappingURL=composer-input.d.ts.map