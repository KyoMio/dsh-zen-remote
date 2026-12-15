import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';
import { type GatewayHostedStatus, type HostedPwaPresentation } from '../../client-data/settings-form.ts';
import type { NS } from '../locales.ts';
import { type HostedSuccessTicket } from './PeerSuccess.tsx';
export declare const OFFICIAL_GATEWAY: string;
export type PeerOAuthStage = 'input' | 'authorize' | 'select' | 'joining' | 'online';
export type PeerOAuthFooterState = {
    stage: PeerOAuthStage;
    busy: boolean;
    canJoin: boolean;
    selectedName: string;
};
export type PeerOAuthActions = {
    cancel: () => void;
    join: () => void;
    backToSelect: () => void;
    backToStart: () => void;
};
/** Multi-step OAuth pairing flow for connecting a peer node via the official gateway. */
export declare function PeerOAuthPairing({ t, active, selectedRole, resumeToSelect, initialNetworkId, initialPreferredRelayId, onSelectRole, prepare, onStep, onDone, onRetestLive, onSelectRelay, actionsRef, onStateChange, hostedStatus, hostedStatusNetworkId, hostedPresentation, hostedTicket, hostedTicketBusy, onMintHostedTicket, onNetworkContextChange, disabled, }: PropsLocale<typeof NS> & {
    active: boolean;
    selectedRole?: boolean | undefined;
    resumeToSelect?: boolean | undefined;
    initialNetworkId?: string | undefined;
    initialPreferredRelayId?: string | null | undefined;
    onSelectRole?: (() => void) | undefined;
    prepare: () => Promise<void>;
    onStep: (step: number) => void;
    onDone: () => void;
    onRetestLive?: (() => Promise<void>) | undefined;
    onSelectRelay?: ((relayId: string | null) => Promise<void>) | undefined;
    actionsRef?: {
        current: PeerOAuthActions | null;
    } | undefined;
    onStateChange?: ((state: PeerOAuthFooterState) => void) | undefined;
    hostedStatus?: GatewayHostedStatus | null | undefined;
    hostedStatusNetworkId?: string | null | undefined;
    hostedPresentation?: HostedPwaPresentation | undefined;
    hostedTicket?: HostedSuccessTicket | null | undefined;
    hostedTicketBusy?: boolean | undefined;
    onMintHostedTicket?: (() => void) | undefined;
    onNetworkContextChange?: ((networkId: string | null) => void) | undefined;
    disabled?: boolean | undefined;
}): import("react").JSX.Element;
//# sourceMappingURL=PeerOAuthPairing.d.ts.map