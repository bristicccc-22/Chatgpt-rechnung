import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type AppJobDto } from './api.ts';

export function useJobPoller(
  tokenOrGetter: string | (() => Promise<string | null>),
  siteId: number,
  onCompleted?: (job: AppJobDto) => void
) {
  const [activeJob, setActiveJob] = useState<AppJobDto | null>(null);
  const timerRef = useRef<number | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const pollEpochRef = useRef(0);
  const mountedRef = useRef(true);
  const completedCallbackRef = useRef(onCompleted);
  const tokenRef = useRef(tokenOrGetter);

  useEffect(() => {
    completedCallbackRef.current = onCompleted;
  }, [onCompleted]);

  useEffect(() => {
    tokenRef.current = tokenOrGetter;
  }, [tokenOrGetter]);

  const stopPolling = useCallback(() => {
    pollEpochRef.current += 1;
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  }, []);

  // Deterministically abort in-flight polling & clear timers on siteId switch or unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [stopPolling]);

  useEffect(() => {
    stopPolling();
    setActiveJob(null);
  }, [siteId, stopPolling]);

  const startPollingJob = useCallback(
    (initialJob: AppJobDto) => {
      stopPolling();
      const myEpoch = pollEpochRef.current;
      setActiveJob(initialJob);

      let inFlight = false;

      const pollOnce = async () => {
        if (!mountedRef.current || pollEpochRef.current !== myEpoch || inFlight) {
          return;
        }
        inFlight = true;
        const controller = new AbortController();
        abortControllerRef.current = controller;

        try {
          const tok =
            typeof tokenRef.current === 'function'
              ? await tokenRef.current()
              : tokenRef.current;
          if (!tok || !mountedRef.current || pollEpochRef.current !== myEpoch) {
            return;
          }
          const fresh = await api.getJob(tok, siteId, initialJob.id, controller.signal);
          if (!mountedRef.current || pollEpochRef.current !== myEpoch) {
            return;
          }
          setActiveJob(fresh);
          if (fresh.status === 'completed' || fresh.status === 'failed') {
            stopPolling();
            if (fresh.status === 'completed') {
              completedCallbackRef.current?.(fresh);
            }
          }
        } catch (err) {
          if (
            controller.signal.aborted ||
            (err instanceof DOMException && err.name === 'AbortError')
          ) {
            return;
          }
          console.error('Job poll error:', err);
        } finally {
          inFlight = false;
          if (abortControllerRef.current === controller) {
            abortControllerRef.current = null;
          }
        }
      };

      timerRef.current = window.setInterval(pollOnce, 1800);
    },
    [siteId, stopPolling]
  );

  const clearJob = useCallback(() => {
    stopPolling();
    setActiveJob(null);
  }, [stopPolling]);

  return { activeJob, startPollingJob, clearJob };
}
