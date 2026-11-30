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
export declare function PeerAdvancedJoin({ t, config, hostName, error, onSave, onClose, errorCopy }: PropsLocale<typeof NS> & {
    config: PeerJoinConfig;
    hostName: string;
    error: string | null;
    onSave: (config: PeerJoinConfig, hostName: string) => void;
    onClose: () => void;
    errorCopy: (error: string) => string;
}): import("react").JSX.Element;
//# sourceMappingURL=PeerAdvancedJoin.d.ts.map