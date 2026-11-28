export interface BetterSidebarSurface {
    routes: string[];
    methods: string[];
}
export declare const MIN_SURFACE_METHODS = 45;
export declare function extractBetterSidebarSurface(source: string): BetterSidebarSurface;
export declare function surfaceLooksHealthy(surface: BetterSidebarSurface): boolean;
export declare function betterSidebarSurfaceDigest(surface: BetterSidebarSurface): string;
//# sourceMappingURL=surface.d.ts.map