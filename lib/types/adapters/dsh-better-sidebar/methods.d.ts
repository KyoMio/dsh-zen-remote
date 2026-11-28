export interface SidebarRewriteContext {
    virtualize(id: string): string;
    isVirtual(value: unknown): boolean;
}
export interface SidebarMethodSpec {
    sessionField?: 'sessionId' | 'rootSessionId' | 'childId';
    kind: 'read' | 'write';
    local?: true;
    rewrite?: (body: unknown, ctx: SidebarRewriteContext) => unknown;
}
export declare const SIDEBAR_METHODS: Readonly<Record<string, SidebarMethodSpec>>;
export declare const SIDEBAR_API_PREFIX = "/sidebar/api/";
/** 从请求 pathname 取出 API 方法名（`/sidebar/api/fs.tree` → `fs.tree`）。 */
export declare function sidebarMethodNameOf(pathname: string): string | undefined;
//# sourceMappingURL=methods.d.ts.map