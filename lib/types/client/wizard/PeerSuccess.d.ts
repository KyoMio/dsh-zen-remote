import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';
import type { PeerStatusView } from '../../client-data/settings-form.ts';
import type { NS } from '../locales.ts';
type RelayProbe = {
    relayId: string;
    rttMs: number | null;
};
export declare function RelayProbeChips({ t, values, recommended }: PropsLocale<typeof NS> & {
    values: readonly RelayProbe[];
    recommended?: string | undefined;
}): import("react").JSX.Element;
/** Displays active peer relay path, NAT classification, edge probes, and node details. */
export declare function PeerSuccess({ t, status, networkLabel, backLabel, onBack, onDone, onRetest, retestBusy, hideActions }: PropsLocale<typeof NS> & {
    status: PeerStatusView;
    networkLabel?: string | undefined;
    backLabel: string;
    onBack: () => void;
    onDone: () => void;
    onRetest?: (() => void) | undefined;
    retestBusy?: boolean | undefined;
    hideActions?: boolean | undefined;
}): import("react").JSX.Element;
export {};
//# sourceMappingURL=PeerSuccess.d.ts.map