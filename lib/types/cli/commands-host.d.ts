import type { CliExecutionContext } from './context.js';
export declare function writeConfigOrReport(ctx: CliExecutionContext, set: Record<string, unknown>): Promise<boolean>;
export declare function runHostDevicePairCommand(ctx: CliExecutionContext): Promise<number>;
export declare function runHostDeviceListCommand(ctx: CliExecutionContext): Promise<number>;
export declare function runHostDeviceRevokeCommand(ctx: CliExecutionContext): Promise<number>;
export declare function runHostIngressSnippetCommand(ctx: CliExecutionContext): Promise<number>;
export declare function runHostIngressStartCommand(ctx: CliExecutionContext): Promise<number>;
export declare function runHostIngressStopCommand(ctx: CliExecutionContext): Promise<number>;
export declare function runHostIngressVerifyCommand(ctx: CliExecutionContext): Promise<number>;
//# sourceMappingURL=commands-host.d.ts.map