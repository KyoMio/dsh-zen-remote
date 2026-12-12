import type { ClientContext } from '../compat/types.ts'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { DEVICE_TOKEN_FIELD, ZenRemoteSettingsForm } from '../../client-data/settings-form.ts'
import { getSharesStore } from '../../client-data/shares.ts'
import { NS, en, zh } from '../locales.ts'
import { isDesktopShell } from '../compat/desktop.ts'
import { isPwaGatewayContext } from '../pwa-install-guide.ts'
import { PWA_REMOTE_CONNECTION_CSS, SETTINGS_CSS } from './settings-css.ts'
import type { SettingsSection } from './SettingsSection.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'plugins.row.config': {
      kind: 'keyed'
      scope: 'root'
      owner: { readonly view: 'summary' | 'page' }
    }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    configForms: import('../../client-data/settings-form.ts').ConfigFormsLike
  }
}

/** Settings entry (= profile entry id = bundle row id) this page edits. */
export const SETTINGS_ENTRY_ID = 'dsh-zen-remote'

/** `plugins.row.config` key: <package name>#<row id> as the bundle patch declares the row. */
export const SETTINGS_ROW_KEY = 'dsh-zen-remote#dsh-zen-remote'

/**
 * Register the dictionaries, the settings stylesheet, and (lazily, only where
 * the settings service exists) the plugin-row configuration block.
 * @param ctx - client root context.
 * @param section - the block component; a parameter so this module stays
 *   JSX-free and importable under Node's type stripping.
 */
export function registerSettingsPage(ctx: ClientContext, section: typeof SettingsSection): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-mobile-nav: dictionaries')

  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-zen-remote-settings'
    const pwa = !isDesktopShell() && typeof window !== 'undefined' && isPwaGatewayContext(window)
    tag.textContent = pwa ? SETTINGS_CSS + PWA_REMOTE_CONNECTION_CSS : SETTINGS_CSS
    document.head.appendChild(tag)
    return () => { tag.remove() }
  }, 'dsh-zen-remote: settings styles')

  ctx.inject(['configForms'], (formsCtx) => {
    const scope = formsCtx.configForms.get(SETTINGS_ENTRY_ID)
    const describe = formsCtx.configForms.describe()
    const secretConfigured = (): boolean => {
      const namespaces = describe.getSnapshot().view?.namespaces ?? []
      const row = namespaces.find((candidate) => candidate.ns === SETTINGS_ENTRY_ID)
      return (row?.secrets ?? []).some(
        (secret) => secret.path.length === 1 && secret.path[0] === DEVICE_TOKEN_FIELD && secret.set,
      )
    }
    const config = new ZenRemoteSettingsForm(scope, secretConfigured)
    const offDescribe = describe.subscribe(() => { config.refresh() })
    formsCtx.effect(() => () => { offDescribe(); config.dispose() }, 'dsh-zen-remote: settings form')
    formsCtx.effect(() => formsCtx.configForms.whileServed([SETTINGS_ENTRY_ID], () =>
      formsCtx.slots.inject('plugins.row.config', () => formsCtx.slots.register({
        name: 'plugins.row.config',
        key: SETTINGS_ROW_KEY,
        locale: NS,
        inject: () => ({ config, shares: getSharesStore() }),
      }, section)),
    ), 'dsh-zen-remote: row config page')
  })
}
