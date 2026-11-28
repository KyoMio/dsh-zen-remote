import type { ClientContext } from '../compat/types.ts';
import type { SettingsSection } from './SettingsSection.tsx';
declare module '@deepseek-ai/dsh-client-ui-slots' {
    interface SlotMap {
        'plugins.row.config': {
            kind: 'keyed';
            scope: 'root';
            owner: {
                readonly view: 'summary' | 'page';
            };
        };
    }
}
declare module '@deepseek-ai/cordis' {
    interface Context {
        configForms: import('../../client-data/settings-form.ts').ConfigFormsLike;
    }
}
/** Settings entry (= profile entry id = bundle row id) this page edits. */
export declare const SETTINGS_ENTRY_ID = "dsh-zen-remote";
/** `plugins.row.config` key: <package name>#<row id> as the bundle patch declares the row. */
export declare const SETTINGS_ROW_KEY = "dsh-zen-remote#dsh-zen-remote";
/**
 * Register the dictionaries, the settings stylesheet, and (lazily, only where
 * the settings service exists) the plugin-row configuration block.
 * @param ctx - client root context.
 * @param section - the block component; a parameter so this module stays
 *   JSX-free and importable under Node's type stripping.
 */
export declare function registerSettingsPage(ctx: ClientContext, section: typeof SettingsSection): void;
//# sourceMappingURL=register-settings.d.ts.map