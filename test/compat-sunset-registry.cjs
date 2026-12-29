'use strict'
// Declarative registry of version-gated compatibility shims scheduled for
// removal when package.json#engines.dsh advances to removeAtDsh.
// Enforced by guardrail ㉒ in test/architecture-guardrails.test.cjs.
module.exports = [
  {
    id: 'dsh-022-upstream-token',
    removeAtDsh: '0.3.0',
    file: 'src/upstream-token.ts',
    marker: "typeof connection?.authenticatedUrl === 'function'",
  },
  {
    id: 'dsh-023-catalog-compat',
    removeAtDsh: '0.3.0',
    file: 'src/catalog-compat.ts',
    marker: "endpoint: 'session/modelCatalog'",
  },
  {
    id: 'dsh-023-remote-env-host-gate',
    removeAtDsh: '0.3.0',
    file: 'src/index.ts',
    marker: "export const REMOTE_ENVIRONMENTS_MIN_DSH_VERSION = '0.2.3-alpha.4'",
  },
  {
    id: 'dsh-023-remote-env-client-gate',
    removeAtDsh: '0.3.0',
    file: 'src/client-data/settings-form.ts',
    marker: "export const REMOTE_ENVIRONMENTS_MIN_DSH_VERSION = '0.2.3-alpha.4'",
  },
  {
    id: 'dsh-022-relay-access-legacy-rpcs',
    removeAtDsh: '0.3.0',
    file: 'src/relay-access.ts',
    marker: "'officeToPdf/render'",
  },
  {
    id: 'dsh-023-relay-access-env-option',
    removeAtDsh: '0.3.0',
    file: 'src/relay-access.ts',
    marker: "'environmentOption/state'",
  },
  {
    id: 'dsh-pre030-native-trigger-overlay',
    removeAtDsh: '0.3.0',
    file: 'src/client/effects/native-trigger-overlay.ts',
    marker: 'export function installNativeTriggerOverlay',
  },
  {
    id: 'dsh-040-alpha1-wire-style',
    removeAtDsh: '0.3.0',
    file: 'src/fetch-route-intercept.ts',
    marker: "if (major === 0 && minor === 4 && patch === 0 && prerelease === 'alpha.1') return 'path'",
  },
  {
    id: 'bs-pre034-surface-digests',
    removeAtDsh: '0.3.0',
    file: 'src/adapters/dsh-better-sidebar/index.ts',
    marker: "d383e5af5b95e456: 'the 0.25.0 generation'",
  },
  {
    id: 'bs-pre034-alpha4-surface-digest',
    removeAtDsh: '0.3.0',
    file: 'src/adapters/dsh-better-sidebar/index.ts',
    marker: "'3a32d16ca2975659':",
  },
  {
    id: 'bs-pre034-sidechat-ws-route',
    removeAtDsh: '0.3.0',
    file: 'src/adapters/dsh-better-sidebar/index.ts',
    marker: "path: '/sidebar/ws/sidechat'",
  },
  {
    id: 'compat-policy-legacy-wire-keys',
    removeAtDsh: '0.3.0',
    file: 'src/compat-policy.ts',
    marker: 'export function serializeCompatPolicyBundle(',
  },
  {
    id: 'dsh-pre041-agent-preset-label-block',
    removeAtDsh: '0.4.1-alpha.1',
    file: 'src/client/styles/layout.css.ts',
    marker: '[class$="_label"]:has(> svg):not(:has([class$="_name"]))',
  },
]
