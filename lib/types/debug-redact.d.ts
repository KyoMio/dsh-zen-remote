/**
 * CU-2: the debug report's redactor (SPEC 方案 C). Pure functions — no DSH
 * imports, no I/O — that turn free text and addresses into shapes an issue
 * report can carry: absolute paths lose everything but their leaf, home
 * paths fold to `~`, virtual session ids keep only the server id and the
 * first 8 characters of the session id, long secret-shaped runs become
 * `<token>`, and URL hostnames degrade to their address class. The report
 * assembler (debug-report.ts) runs every string it emits through
 * {@link redactText}; the check script pins the truth table, including the
 * "an injected path/hostname/token can never be recovered from the output"
 * assertion.
 *
 * The passes are ordered so they cannot un-do each other: URLs are lifted
 * out first (pass 0, a sentinel in their place) and restored last in
 * degraded form, so no text-wide pass can merge a URL's port and path into
 * a token run; then virtual ids (a ≥32-char id would otherwise die as a
 * token run), the home fold BEFORE the token pass (a long home path is
 * itself a ≥32 run), the token pass, and the path passes (UNC, drive
 * letter, Unix). Path leaves never contain whitespace, and Unix paths must
 * start at a boundary (string start, whitespace, `(`, `~`) so relative
 * paths and `a/b`-style words stay untouched.
 *
 * Deliberately ZERO relative imports: the check script imports this file
 * straight off src/ under Node's strip-only type stripping (the same seam
 * scripts/check-remote-drop.mjs uses for client-data/remote-drop.ts), and a
 * `.js` specifier cannot resolve there. The address-class predicate below
 * therefore restates the pairing normalizer's private-network ranges; the
 * two are pinned against each other by a lib-level test in
 * test/client-routes.test.cjs so they cannot drift apart silently.
 */
/** The address classes {@link serverUrlShape} reports. Deliberately coarse:
 * enough to triage "can the two machines even see each other", never the
 * hostname itself. */
export type ServerUrlClass = 'loopback' | 'lan-ip' | 'public-ip' | 'domain';
export declare function serverUrlShape(url: unknown): string;
export declare function bindHostShape(host: unknown): string;
export declare function redactText(text: string, context: {
    home?: string;
}): string;
export declare function redactValue(value: unknown, context: {
    home?: string;
}): unknown;
//# sourceMappingURL=debug-redact.d.ts.map