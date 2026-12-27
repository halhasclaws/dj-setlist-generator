"use client";

import { startTransition, useCallback, useEffect, useRef, useState } from "react";

type UsePolledJsonOptions<T> = {
  initialData: T;
  url: string;
  shouldPoll: (data: T) => boolean;
  parseResponse?: (response: Response) => Promise<T>;
  intervalMs?: number;
  getActivityToken?: (data: T) => string | null;
  inactivityTimeoutMs?: number;
  userIdleTimeoutMs?: number;
};

// Input that shows someone is at the page. Polling pauses when there has been
// none for userIdleTimeoutMs and picks up again at the next one.
const USER_ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "focus"] as const;

const defaultParseResponse = async <T,>(response: Response) => (await response.json()) as T;

export const usePolledJson = <T,>({
  initialData,
  url,
  shouldPoll,
  parseResponse = defaultParseResponse<T>,
  intervalMs = 5_000,
  getActivityToken,
  inactivityTimeoutMs = 5 * 60_000,
  userIdleTimeoutMs = 5 * 60_000,
}: UsePolledJsonOptions<T>) => {
  const [data, setData] = useState(initialData);
  const dataRef = useRef(data);
  dataRef.current = data;
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState(() => new Date().toISOString());
  const [isPollingPausedForInactivity, setIsPollingPausedForInactivity] = useState(false);
  const urlRef = useRef(url);
  const parseResponseRef = useRef(parseResponse);
  const shouldPollRef = useRef(shouldPoll);
  const getActivityTokenRef = useRef(getActivityToken);
  const activityTokenRef = useRef<string | null>(getActivityToken?.(initialData) ?? null);
  const lastObservedActivityAtRef = useRef(Date.now());
  // Every poll reads Neon, and Neon's free plan counts every byte it sends. A
  // tab left open while a long batch ran kept polling for a whole weekend
  // (Dec 2026), because job data kept changing; so also stop when nobody is
  // at the page.
  const lastUserActivityAtRef = useRef(Date.now());
  const [isPollingPausedForIdleUser, setIsPollingPausedForIdleUser] = useState(false);
  const pausedForIdleUserRef = useRef(false);

  urlRef.current = url;
  parseResponseRef.current = parseResponse;
  shouldPollRef.current = shouldPoll;
  getActivityTokenRef.current = getActivityToken;

  useEffect(() => {
    setData(initialData);
    setRefreshError(null);
    setLastUpdatedAt(new Date().toISOString());
    setIsPollingPausedForInactivity(false);
    activityTokenRef.current = getActivityTokenRef.current?.(initialData) ?? null;
    lastObservedActivityAtRef.current = Date.now();
  }, [initialData, url]);

  useEffect(() => {
    const nextActivityToken = getActivityTokenRef.current?.(data) ?? null;
    if (nextActivityToken === activityTokenRef.current) {
      return;
    }

    activityTokenRef.current = nextActivityToken;
    lastObservedActivityAtRef.current = Date.now();
    setIsPollingPausedForInactivity(false);
  }, [data]);

  const refreshNow = useCallback(async () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      return;
    }

    setIsRefreshing(true);

    try {
      const response = await fetch(urlRef.current, {
        cache: "no-store",
        headers: {
          accept: "application/json",
        },
      });

      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error((body as { error?: string }).error ?? `HTTP ${response.status}`);
      }

      const next = await parseResponseRef.current(response);
      startTransition(() => {
        setData(next);
        setRefreshError(null);
        setLastUpdatedAt(new Date().toISOString());
      });
    } catch (error) {
      setRefreshError(error instanceof Error ? error.message : "Refresh failed");
    } finally {
      setIsRefreshing(false);
    }
  }, []);

  const pauseForInactivityIfNeeded = useCallback(() => {
    if (Date.now() - lastUserActivityAtRef.current >= userIdleTimeoutMs) {
      pausedForIdleUserRef.current = true;
      setIsPollingPausedForIdleUser(true);
      return true;
    }

    if (!getActivityTokenRef.current) {
      return false;
    }

    if (Date.now() - lastObservedActivityAtRef.current < inactivityTimeoutMs) {
      return false;
    }

    setIsPollingPausedForInactivity(true);
    return true;
  }, [inactivityTimeoutMs, userIdleTimeoutMs]);

  useEffect(() => {
    const handleUserActivity = () => {
      lastUserActivityAtRef.current = Date.now();
      if (!pausedForIdleUserRef.current) {
        return;
      }
      pausedForIdleUserRef.current = false;
      setIsPollingPausedForIdleUser(false);
      if (shouldPollRef.current(dataRef.current)) {
        void refreshNow();
      }
    };

    for (const eventName of USER_ACTIVITY_EVENTS) {
      window.addEventListener(eventName, handleUserActivity, { passive: true });
    }

    return () => {
      for (const eventName of USER_ACTIVITY_EVENTS) {
        window.removeEventListener(eventName, handleUserActivity);
      }
    };
  }, [refreshNow]);

  useEffect(() => {
    if (shouldPollRef.current(data)) {
      return;
    }

    setIsPollingPausedForInactivity(false);
  }, [data]);

  useEffect(() => {
    if (!shouldPoll(data) || isPollingPausedForInactivity || isPollingPausedForIdleUser) {
      return;
    }

    if (pauseForInactivityIfNeeded()) {
      return;
    }

    const handleVisibility = () => {
      if (document.visibilityState !== "visible") {
        return;
      }

      if (pauseForInactivityIfNeeded()) {
        return;
      }

      void refreshNow();
    };

    const intervalId = window.setInterval(() => {
      if (pauseForInactivityIfNeeded()) {
        return;
      }

      void refreshNow();
    }, intervalMs);

    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("focus", handleVisibility);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("focus", handleVisibility);
    };
  }, [
    data,
    intervalMs,
    isPollingPausedForIdleUser,
    isPollingPausedForInactivity,
    pauseForInactivityIfNeeded,
    refreshNow,
    shouldPoll,
  ]);

  const resumePolling = useCallback(async () => {
    lastObservedActivityAtRef.current = Date.now();
    lastUserActivityAtRef.current = Date.now();
    pausedForIdleUserRef.current = false;
    setIsPollingPausedForInactivity(false);
    setIsPollingPausedForIdleUser(false);
    await refreshNow();
  }, [refreshNow]);

  return {
    data,
    isRefreshing,
    refreshError,
    lastUpdatedAt,
    isPollingPausedForInactivity,
    isPollingPausedForIdleUser,
    refreshNow,
    resumePolling,
    setData,
  };
};
