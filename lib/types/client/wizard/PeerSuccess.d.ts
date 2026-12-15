import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';
import { ticketMatchesReadyUrl, type GatewayHostedStatus, type HostedPwaPresentation, type HostedSuccessTicket, type PeerStatusView } from '../../client-data/settings-form.ts';
export { ticketMatchesReadyUrl, type HostedSuccessTicket };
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
/** Displays active peer Hosted PWA handoff QR hero, issuing status, and collapsed node diagnostics. */
export declare function PeerSuccess({ t, status, networkLabel, backLabel, onBack, onDone, onRetest, onSelectRelay, retestBusy, hideActions, hideEdgeSelector, hostedStatus, hostedStatusNetworkId, hostedPresentation, hostedTicket, hostedTicketBusy, onMintHostedTicket, disabled, }: PropsLocale<typeof NS> & {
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
    hostedStatus?: GatewayHostedStatus | null | undefined;
    hostedStatusNetworkId?: string | null | undefined;
    hostedPresentation?: HostedPwaPresentation | undefined;
    hostedTicket?: HostedSuccessTicket | null | undefined;
    hostedTicketBusy?: boolean | undefined;
    onMintHostedTicket?: (() => void) | undefined;
    disabled?: boolean | undefined;
}): import("react").JSX.Element;
//# sourceMappingURL=PeerSuccess.d.ts.map