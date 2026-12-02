export declare function buildEcdsaCsrPem(privateKeyPem: string, fqdn: string): string;
export declare function writeFileAtomic0600(filePath: string, content: string): void;
export interface HostedCertKeyMaterial {
    dir: string;
    keyPath: string;
    certPath: string;
    metaPath: string;
    keyPem: string;
    certPem: string | null;
    fqdn: string | null;
}
export declare function ensureHostedKeyMaterial(dshHome: string): HostedCertKeyMaterial;
//# sourceMappingURL=csr.d.ts.map