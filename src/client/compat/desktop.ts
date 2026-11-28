export function isDesktopShell(host: typeof globalThis = globalThis): boolean {
  return 'dshDesktop' in host
}
