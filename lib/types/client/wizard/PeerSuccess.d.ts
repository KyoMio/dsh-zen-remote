import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';
import type { GatewayHostedStatus, HostedPwaPresentation, PeerStatusView } from '../../client-data/settings-form.ts';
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
export interface HostedSuccessTicket {
    loginUrl: string;
    qrDataUrl: string | null;
    expiresAt: number;
    networkId?: string | null | undefined;
    routeId?: string | null | undefined;
}
export declare function ticketMatchesReadyUrl(ticket: HostedSuccessTicket | null | undefined, readyUrl: string | null, expectedNetworkId?: string | null, expectedRouteId?: string | null): boolean;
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
export {};
//# sourceMappingURL=PeerSuccess.d.ts.map