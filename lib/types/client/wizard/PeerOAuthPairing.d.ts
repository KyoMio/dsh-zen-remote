import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots';
import type { NS } from '../locales.ts';
export declare function PeerOAuthPairing({ t, prepare, onStep, onDone }: PropsLocale<typeof NS> & {
    prepare: () => Promise<void>;
    onStep: (step: number) => void;
    onDone: () => void;
}): import("react").JSX.Element;
//# sourceMappingURL=PeerOAuthPairing.d.ts.map