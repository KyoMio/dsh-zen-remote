import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';
import { type AssembleInviteErrorCode } from '../../peer/invite.ts';
import type { NS } from '../locales.ts';
export type PeerJoinMode = 'gateway' | 'invite' | 'advanced';
export type PeerJoinConfig = {
    mode: 'gateway';
} | {
    mode: 'invite';
    inviteUri: string;
} | {
    mode: 'advanced';
    gatewayAddress: string;
    networkId: string;
    joinKey: string;
};
export declare function emptyPeerJoin(mode: PeerJoinMode): PeerJoinConfig;
export declare function validatePeerJoin(config: PeerJoinConfig): AssembleInviteErrorCode | 'invalid-invite' | null;
/** Compact inline zr-net:// invite form for the fixed-height self-hosted split pane. */
export declare function PeerAdvancedJoin({ t, config, busy, error, onChange, onJoin, onOpenAdvanced, onSwitchToOfficialOAuth, officialOrigin, errorCopy }: PropsLocale<typeof NS> & {
    config: PeerJoinConfig;
    busy: boolean;
    error: string | null;
    onChange: (config: PeerJoinConfig) => void;
    onJoin: () => void;
    onOpenAdvanced: () => void;
    onSwitchToOfficialOAuth?: (() => void) | undefined;
    officialOrigin?: string | undefined;
    errorCopy: (error: string) => string;
}): import("react").JSX.Element;
/** Popup WizardCard for manual self-hosted fields and gateway account sign-in. */
export declare function PeerAdvancedModal({ t, config, hostName, gatewayUrl, gatewayEmail, gatewayPassword, selectionToken, candidateNetworks, selectedNetId, busy, error, onChange, onHostNameChange, onGatewayUrlChange, onGatewayEmailChange, onGatewayPasswordChange, onSelectedNetIdChange, onSubmit, onClose, onSwitchToOfficialOAuth, officialOrigin, errorCopy, }: PropsLocale<typeof NS> & {
    config: PeerJoinConfig;
    hostName: string;
    gatewayUrl: string;
    gatewayEmail: string;
    gatewayPassword: string;
    selectionToken: string;
    candidateNetworks: readonly {
        id: string;
        name: string;
    }[];
    selectedNetId: string;
    busy: boolean;
    error: string | null;
    onChange: (config: PeerJoinConfig) => void;
    onHostNameChange: (name: string) => void;
    onGatewayUrlChange: (value: string) => void;
    onGatewayEmailChange: (value: string) => void;
    onGatewayPasswordChange: (value: string) => void;
    onSelectedNetIdChange: (value: string) => void;
    onSubmit: () => void;
    onClose: () => void;
    onSwitchToOfficialOAuth?: (() => void) | undefined;
    officialOrigin?: string | undefined;
    errorCopy: (error: string) => string;
}): import("react").JSX.Element;
//# sourceMappingURL=PeerAdvancedJoin.d.ts.map