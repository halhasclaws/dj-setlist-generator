// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { usePolledJson } from "./use-polled-json";

type Data = { active: boolean; token: number };

// Job data that changes on every poll, as during a long batch.
let token = 0;
const fetchMock = vi.fn(async () => ({
  ok: true,
  json: async () => ({ active: true, token: ++token }),
}));

const initialData: Data = { active: true, token: 0 };
let latest: ReturnType<typeof usePolledJson<Data>> | null = null;
function Probe() {
  latest = usePolledJson<Data>({
    initialData,
    url: "/api/jobs",
    shouldPoll: (data) => data.active,
    getActivityToken: (data) => String(data.token),
  });
  return null;
}

describe("jobs page polling", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockClear();
    token = 0;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<Probe />));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("stops polling after 5 minutes with nobody at the page, though job data keeps changing", async () => {
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(fetchMock).toHaveBeenCalledTimes(12);

    await act(async () => vi.advanceTimersByTimeAsync(5 * 60_000));
    const atPause = fetchMock.mock.calls.length;
    expect(latest?.isPollingPausedForIdleUser).toBe(true);
    expect(atPause).toBeLessThanOrEqual(60);

    await act(async () => vi.advanceTimersByTimeAsync(60 * 60_000));
    expect(fetchMock).toHaveBeenCalledTimes(atPause);
  });

  it("picks up again, with a refresh at once, when the person comes back", async () => {
    await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
    const paused = fetchMock.mock.calls.length;
    expect(latest?.isPollingPausedForIdleUser).toBe(true);

    await act(async () => {
      window.dispatchEvent(new Event("pointerdown"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(latest?.isPollingPausedForIdleUser).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(paused + 1);

    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchMock.mock.calls.length).toBeGreaterThan(paused + 1);
  });

  it("keeps polling while the person is using the page", async () => {
    for (let minute = 0; minute < 10; minute += 1) {
      await act(async () => {
        window.dispatchEvent(new Event("keydown"));
        await vi.advanceTimersByTimeAsync(60_000);
      });
    }
    expect(latest?.isPollingPausedForIdleUser).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(120);
  });
});
