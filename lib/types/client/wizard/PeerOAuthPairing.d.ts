import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';
import type { NS } from '../locales.ts';
export declare const OFFICIAL_GATEWAY: string;
export declare function PeerOAuthPairing({ t, active, prepare, onStep, onDone }: PropsLocale<typeof NS> & {
    active: boolean;
    prepare: () => Promise<void>;
    onStep: (step: number) => void;
    onDone: () => void;
}): import("react").JSX.Element;
//# sourceMappingURL=PeerOAuthPairing.d.ts.map