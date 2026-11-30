import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';
import type { PeerStatusView } from '../../client-data/settings-form.ts';
import type { NS } from '../locales.ts';
type RelayProbe = {
    relayId: string;
    name?: string | undefined;
    rttMs: number | null;
};
export declare function RelayProbeChips({ t, values, recommended, selected, onSelect, busy }: PropsLocale<typeof NS> & {
    values: readonly RelayProbe[];
    recommended?: string | undefined;
    selected?: string | null | undefined;
    onSelect?: ((relayId: string | null) => void) | undefined;
    busy?: boolean | undefined;
}): import("react").JSX.Element;
/** Displays active peer relay path, NAT classification, edge probes, and node details. */
export declare function PeerSuccess({ t, status, networkLabel, backLabel, onBack, onDone, onRetest, onSelectRelay, retestBusy, hideActions, hideEdgeSelector }: PropsLocale<typeof NS> & {
    status: PeerStatusView;
    networkLabel?: string | undefined;
    backLabel: string;
    onBack: () => void;
    onDone: () => void;
    onRetest?: (() => void) | undefined;
    onSelectRelay?: ((relayId: string | null) => void) | undefined;
    retestBusy?: boolean | undefined;
    hideActions?: boolean | undefined;
    hideEdgeSelector?: boolean | undefined;
}): import("react").JSX.Element;
export {};
//# sourceMappingURL=PeerSuccess.d.ts.map