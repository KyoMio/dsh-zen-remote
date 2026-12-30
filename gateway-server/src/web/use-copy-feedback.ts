import { useCallback, useEffect, useRef, useState } from 'react';
import { copyTextToClipboard } from './clipboard.js';

interface UseCopyFeedbackOptions {
  resetMs?: number;
  onCopied?: () => void;
  onCopyFailed?: () => void;
}

interface CopyFeedbackHandle {
  copied: boolean;
  failed: boolean;
  copy: (text: string) => Promise<boolean>;
  reset: () => void;
}

/**
 * Tracks clipboard copy feedback with mount safety, monotonic attempt
 * cancellation across rapid clicks, and single-timer cleanup on unmount/reset.
 */
export function useCopyFeedback(options?: UseCopyFeedbackOptions): CopyFeedbackHandle {
  const resetMs = options?.resetMs ?? 1800;
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const mountedRef = useRef(true);
  const attemptRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCopiedRef = useRef(options?.onCopied);
  onCopiedRef.current = options?.onCopied;
  const onCopyFailedRef = useRef(options?.onCopyFailed);
  onCopyFailedRef.current = options?.onCopyFailed;

  const clearTimer = (): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attemptRef.current += 1;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const reset = useCallback((): void => {
    attemptRef.current += 1;
    clearTimer();
    setCopied(false);
    setFailed(false);
  }, []);

  const copy = useCallback(async (text: string): Promise<boolean> => {
    if (!text) return false;
    const attempt = ++attemptRef.current;
    clearTimer();
    setCopied(false);
    setFailed(false);
    const isAttemptActive = (): boolean => mountedRef.current && attemptRef.current === attempt;
    const ok = await copyTextToClipboard(text, { shouldContinue: isAttemptActive });
    if (!isAttemptActive()) return false;
    if (ok) {
      setFailed(false);
      setCopied(true);
      onCopiedRef.current?.();
      clearTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (!mountedRef.current) return;
        setCopied(false);
      }, resetMs);
    } else {
      setCopied(false);
      setFailed(true);
      onCopyFailedRef.current?.();
    }
    return ok;
  }, [resetMs]);

  return { copied, failed, copy, reset };
}
