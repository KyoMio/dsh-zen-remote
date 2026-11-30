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
/** Inline form for joining a self-hosted gateway via zr-net:// invite link or manual fields. */
export declare function PeerAdvancedJoin({ t, config, hostName, busy, error, onChange, onHostNameChange, onSwitchGateway, errorCopy }: PropsLocale<typeof NS> & {
    config: PeerJoinConfig;
    hostName: string;
    busy: boolean;
    error: string | null;
    onChange: (config: PeerJoinConfig) => void;
    onHostNameChange: (name: string) => void;
    onSwitchGateway: () => void;
    errorCopy: (error: string) => string;
}): import("react").JSX.Element;
//# sourceMappingURL=PeerAdvancedJoin.d.ts.map