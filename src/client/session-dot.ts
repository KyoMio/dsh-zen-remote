import type { MobileSessionRow } from './compat/types.ts'
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'

export function dotState(row: MobileSessionRow, pending?: boolean): StateDotState | undefined {
  if (pending === true) return 'warning'
  if (row.running) return 'ongoing'
  if (row.completed === true) return 'done'
  return undefined
}
