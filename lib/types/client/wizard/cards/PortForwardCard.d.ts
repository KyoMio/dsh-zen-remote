import type { ReactNode } from 'react';
import type { WizardT } from './TokenCard.tsx';
export interface PortForwardCardProps {
    t: WizardT;
    port: number;
    onClose: () => void;
}
export declare function PortForwardCard({ t, port, onClose }: PortForwardCardProps): ReactNode;
//# sourceMappingURL=PortForwardCard.d.ts.map