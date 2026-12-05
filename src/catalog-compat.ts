/**
 * Dual-endpoint compatibility for DSH's model catalog RPC (`models/catalog` vs
 * legacy `session/modelCatalog`). DSH 0.2.3-alpha.4 moved the endpoint from
 * `session/modelCatalog` to `models/catalog` (`ModelController` in
 * `@deepseek-ai/dsh-api-settings-controller`) while keeping the payload
 * layout isomorphic (`{ default, routableProviders, groups, failures }`).
 *
 * Routing follows the peer relay's handshake `capabilities` declaration:
 * - If the peer relay does not advertise `models/catalog` (e.g. an older relay
 *   whose `capabilities` is `undefined`), call `session/modelCatalog` directly
 *   without probing `models/catalog` (which would hit `forbidden-method` 403).
 * - If the peer relay advertises `models/catalog`, call `models/catalog` first
 *   and fall back to `session/modelCatalog` only on explicit missing-endpoint
 *   codes (`invocation-unavailable` / `method-unavailable`).
 * - Permission refusals and provider/business errors always pass through on the
 *   first call without fallback.
 */

const ENDPOINT_MISSING_CODES: ReadonlySet<string> = new Set([
  'gateway/invocation-unavailable',
  'invocation-unavailable',
  'gateway/method-unavailable',
  'method-unavailable',
])

/** Whether `error` indicates a missing Remote endpoint (`RelayError` or DSH error `.code`). */
export function isEndpointMissingError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && ENDPOINT_MISSING_CODES.has(code)
}

type InvokeFn = (namespace: string, method: string, args: unknown, signal?: AbortSignal) => Promise<unknown>

/** Capability token advertised in relay handshakes when `models/catalog` is supported. */
export const CATALOG_V2_CAPABILITY = 'models/catalog'

/**
 * Capability-routed model catalog call.
 *
 * @param invoke - RPC invoker targeting the remote relay.
 * @param args - Arguments forwarded to the catalog endpoint.
 * @param signal - Optional abort signal.
 * @param capabilities - Peer handshake capabilities; `undefined` or lacking
 *   `models/catalog` routes directly to `session/modelCatalog`.
 * @returns The catalog value and the endpoint that answered.
 */
export async function invokeCatalogCompat(
  invoke: InvokeFn,
  args: unknown,
  signal?: AbortSignal,
  capabilities?: readonly string[],
): Promise<{ value: unknown; endpoint: 'models/catalog' | 'session/modelCatalog' }> {
  const speaksNew = capabilities?.includes(CATALOG_V2_CAPABILITY) === true
  if (!speaksNew) {
    const value = await invoke('session', 'modelCatalog', args, signal)
    return { value, endpoint: 'session/modelCatalog' }
  }
  try {
    const value = await invoke('models', 'catalog', args, signal)
    return { value, endpoint: 'models/catalog' }
  } catch (error) {
    if (!isEndpointMissingError(error)) throw error
  }
  const value = await invoke('session', 'modelCatalog', args, signal)
  return { value, endpoint: 'session/modelCatalog' }
}

/**
 * Minimal catalog structure consumed by `mergeModelCatalogs`.
 * `test/catalog-shape-pin.test.mjs` verifies at compile time that upstream
 * `@deepseek-ai/dsh-api-settings-controller/types` (`ModelCatalog`) remains
 * assignable to this interface.
 */
export interface CatalogShapePin {
  readonly default: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  readonly routableProviders: readonly string[]
  readonly groups: readonly {
    readonly id: string
    readonly name: string
    readonly models: readonly {
      readonly id: string
      readonly name: string
    }[]
  }[]
  readonly failures: readonly { readonly id: string; readonly name: string; readonly message: string }[]
}
