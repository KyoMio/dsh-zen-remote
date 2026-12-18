import type { ClientContext } from '../compat/types.ts';
export declare const REMOTE_EXPORT_ITEM_ATTR = "data-zen-remote-export-item";
export declare const REMOTE_EXPORT_ICON_SELECTOR = "[data-slot=\"contextMenu.icon\"][data-plugin=\"@deepseek-ai/dsh-session-log-export\"]";
/**
 * DSH 0.3.0-rc.3 moves the header export actions into the shared
 * context-menu portal (`[data-context-menu]`), where the two export rows
 * (copy Markdown + download log) carry the session-log-export icon slot and
 * no separatorBefore. The feedback row from the same package starts a new
 * group and must stay usable. Tag only the export rows so the CSS hides
 * them in remote sessions without touching workspace/local menus.
 */
export declare function syncRemoteExportMenuItems(doc?: Document): void;
export declare function installRemoteSessionGuard(ctx: ClientContext): void;
//# sourceMappingURL=remote-session.d.ts.map