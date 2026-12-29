/**
 * React hook wrapper around `createAsyncGenerationGate()` that automatically
 * aborts and invalidates any in-flight async action on unmount and whenever
 * any dependency in `resetDeps` (such as modal open state, networkId, or role)
 * changes.
 */

import { useEffect, useRef } from 'react'
import { createAsyncGenerationGate, type AsyncGenerationGate } from '../async-gate.ts'

export function useLatestAsyncAction(resetDeps: readonly unknown[] = []): AsyncGenerationGate {
  const gateRef = useRef<AsyncGenerationGate | null>(null)
  if (gateRef.current === null) {
    gateRef.current = createAsyncGenerationGate()
  }
  const gate = gateRef.current

  useEffect(() => () => {
    gate.invalidate()
  }, resetDeps)

  return gate
}
