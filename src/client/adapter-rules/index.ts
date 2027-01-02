/**
 * The client adapter-rules registry — the ONE door between
 * `src/client/adapter-rules/` and the rest of the client codebase, mirroring
 * `src/adapters/index.ts`. Only `src/client/index.tsx` may import from this
 * file, and no file outside `src/client/adapter-rules/` may import any
 * submodule here (enforced by `test/adapters-pluggable.test.cjs`).
 */

import { assertValidClientAdapterRules } from '../client-rule-registry.ts'
import type { ClientAdapterRule } from './types.ts'
import { DSH_BETTER_SIDEBAR_RULE } from './dsh-better-sidebar.ts'

export { assertValidClientAdapterRules }

export const CLIENT_ADAPTER_RULES: readonly ClientAdapterRule[] = [DSH_BETTER_SIDEBAR_RULE]

assertValidClientAdapterRules(CLIENT_ADAPTER_RULES)
