export const COMPAT_WINDOW_DEFAULTS = {
  dsh: {
    minSupported: '0.2.1-alpha.2',
    sunsetBefore: '0.3.0',
    nextMinSupported: '0.3.0',
    nextMinTrigger: '0.5.0-rc',
  },
  betterSidebar: {
    plugin: 'dsh-better-sidebar',
    minSupported: '0.25.0',
    sunsetBefore: '0.34.0',
    nextMinSupported: '0.34.0',
    nextMinTrigger: '0.5.0-rc',
  },
} as const
