/**
 * Monotonic generation + AbortController gate for async actions where only the
 * latest attempt may settle state and any re-entry, invalidation, or lifecycle
 * transition must abort prior work and drop late completions.
 */

interface AsyncGenerationAttempt {
  readonly signal: AbortSignal
  readonly token: number
  isCurrent(): boolean
}

export interface AsyncGenerationGate {
  begin(): AsyncGenerationAttempt
  invalidate(): void
  isCurrent(token: number): boolean
}

export function createAsyncGenerationGate(): AsyncGenerationGate {
  let generation = 0
  let controller: AbortController | null = null

  const abortCurrent = (): void => {
    const active = controller
    controller = null
    if (active !== null && !active.signal.aborted) {
      active.abort()
    }
  }

  const isCurrent = (token: number): boolean => token === generation

  return {
    begin(): AsyncGenerationAttempt {
      generation += 1
      const token = generation
      abortCurrent()
      const nextController = new AbortController()
      if (generation !== token) {
        nextController.abort()
      } else {
        controller = nextController
      }
      return {
        signal: nextController.signal,
        token,
        isCurrent: () => isCurrent(token),
      }
    },

    invalidate(): void {
      generation += 1
      abortCurrent()
    },

    isCurrent,
  }
}
