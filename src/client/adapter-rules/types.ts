/**
 * Author-facing types for client-side adapter rules. Core client modules
 * import these contracts from `../remote-fetch.ts` directly so nothing outside
 * `src/client/adapter-rules/` depends on this directory.
 */

export type {
  ClientAdapterRule,
  ClientAdapterUnbridgedNote,
  RemoteFetchBlockRule,
} from '../remote-fetch.ts'
