import type { ClientContext } from '../compat/types.ts';
export declare const REMOTE_EXPORT_ITEM_ATTR = "data-zen-remote-export-item";
export declare const REMOTE_EXPORT_ICON_SELECTOR = "[data-slot=\"contextMenu.icon\"][data-plugin=\"@deepseek-ai/dsh-session-log-export\"]";
export declare const VIA_GATEWAY_ATTR = "data-zr-via-gateway";
export declare const VIA_GATEWAY_HOST_ITEM_ATTR = "data-zr-via-gateway-host-item";
export declare const VIA_GATEWAY_OPEN_IN_APP_ICON_SELECTOR = "[data-slot=\"contextMenu.icon\"][data-plugin=\"@deepseek-ai/dsh-client-ui-open-in-app\"]";
/**
 * DSH 0.3.0-rc.3 moves the header export actions into the shared
 * context-menu portal (`[data-context-menu]`), where the two export rows
 * (copy Markdown + download log) carry the session-log-export icon slot and
 * no separatorBefore. The feedback row from the same package starts a new
 * group and must stay usable. Tag only the export rows so the CSS hides
 * them in remote sessions without touching workspace/local menus.
 */
export declare function syncRemoteExportMenuItems(doc?: Document): void;
/**
 * Through the gateway the browser sits on another device, so open-in-app's
 * disabled host rows (reveal, open with application) must be hidden even
 * though they are not part of a virtual session's remote-session chrome.
 * Enabled rows (sidebar, float, copy path, download) stay untouched.
 */
export declare function syncViaGatewayMenuItems(doc?: Document): void;
export declare function installRemoteSessionGuard(ctx: ClientContext): void;
//# sourceMappingURL=remote-session.d.ts.map