import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import { NS } from './locales.ts';
import type { RemoteFileActions, SaveRemoteFile } from './remote-file-save.ts';
/**
 * Structural mirrors of the four host slot contracts. Only the fields these
 * entries read are declared; the document slots receive the resolved file
 * path from their owner, while the card/review slots resolve it from the
 * host-rendered DOM contract on click.
 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
    interface SlotMap {
        'deliverables.file.actions': {
            kind: 'list';
            scope: 'session';
            owner: {
                actionUrl: string;
                available: boolean;
                pending: boolean;
                onAction: (action: string, application?: string) => unknown;
            };
        };
        'deliverables.review.file.actions': {
            kind: 'list';
            scope: 'session';
            owner: {
                actionUrl: string;
                available: boolean;
                pending: boolean;
                onAction: (action: string, application?: string) => unknown;
            };
        };
        'sidebar.right.tab.document.actions': {
            kind: 'list';
            scope: 'session';
            owner: {
                absolutePath: string;
            };
        };
        'sidebar.right.tab.document.unpreviewable': {
            kind: 'list';
            scope: 'session';
            owner: {
                absolutePath: string;
            };
        };
    }
}
interface FileActionInjected {
    fileActions?: RemoteFileActions | undefined;
    saveFile?: SaveRemoteFile | undefined;
}
export interface DeliverableDownloadProps extends PropsRuntime<'deliverables.file.actions'>, PropsLocale<typeof NS>, FileActionInjected {
}
/** Compact smart action on a produced-file card. */
export declare function DeliverableDownload({ sessionId, t, fileActions, saveFile, actionUrl }: DeliverableDownloadProps): import("react").JSX.Element | null;
export interface ReviewFileDownloadProps extends PropsRuntime<'deliverables.review.file.actions'>, PropsLocale<typeof NS>, FileActionInjected {
}
/** Compact smart action in the changed-file review tab. */
export declare function ReviewFileDownload({ sessionId, t, fileActions, saveFile, actionUrl }: ReviewFileDownloadProps): import("react").JSX.Element | null;
export interface DocumentDownloadProps extends PropsRuntime<'sidebar.right.tab.document.actions'>, PropsLocale<typeof NS>, FileActionInjected {
}
/** Share + Download (or Download alone) on the document preview header. */
export declare function DocumentDownload({ sessionId, t, fileActions, saveFile, absolutePath }: DocumentDownloadProps): import("react").JSX.Element | null;
export interface DocumentUnpreviewableDownloadProps extends PropsRuntime<'sidebar.right.tab.document.unpreviewable'>, PropsLocale<typeof NS>, FileActionInjected {
}
/** Share + Download (or Download alone) in the unpreviewable document empty state. */
export declare function DocumentUnpreviewableDownload({ sessionId, t, fileActions, saveFile, absolutePath }: DocumentUnpreviewableDownloadProps): import("react").JSX.Element | null;
export {};
//# sourceMappingURL=RemoteFileDownload.d.ts.map