import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { readNeonTransfer, refreshTransferPauseBytes, resetTransferReadingCache, transferPauseActive } from "./neon-transfer";

const answer = (bytes: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => ({ project: { data_transfer_bytes: bytes } }) }) as Response;

describe("Neon transfer pause for the weekly refresh", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    resetTransferReadingCache();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NEON_API_KEY", "test-key");
    vi.stubEnv("NEON_PROJECT_ID", "late-haze-65748644");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("defaults to 4 GB, takes a setting, and 0 turns it off", () => {
    expect(refreshTransferPauseBytes()).toBe(4_000_000_000);
    vi.stubEnv("DISCOVERY_REFRESH_TRANSFER_PAUSE_GB", "3.5");
    expect(refreshTransferPauseBytes()).toBe(3_500_000_000);
    vi.stubEnv("DISCOVERY_REFRESH_TRANSFER_PAUSE_GB", "nope");
    expect(refreshTransferPauseBytes()).toBe(4_000_000_000);
    vi.stubEnv("DISCOVERY_REFRESH_TRANSFER_PAUSE_GB", "0");
    expect(refreshTransferPauseBytes()).toBe(0);
  });

  it("pauses at or over the level and not under it", async () => {
    fetchMock.mockResolvedValueOnce(answer(3_999_999_999));
    expect(await transferPauseActive(0)).toBe(false);
    resetTransferReadingCache();
    fetchMock.mockResolvedValueOnce(answer(4_000_000_000));
    expect(await transferPauseActive(0)).toBe(true);
    resetTransferReadingCache();
    fetchMock.mockResolvedValueOnce(answer(5_505_203_901));
    expect(await transferPauseActive(0)).toBe(true);
  });

  it("reads this project's meter with the key and keeps the reading for 10 minutes", async () => {
    fetchMock.mockResolvedValue(answer(1_000));
    expect(await readNeonTransfer(0)).toEqual({ status: "ok", bytes: 1_000 });
    await readNeonTransfer(9 * 60 * 1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await readNeonTransfer(11 * 60 * 1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://console.neon.tech/api/v2/projects/late-haze-65748644");
    expect(init.headers.Authorization).toBe("Bearer test-key");
  });

  it("queues nothing when the reading fails", async () => {
    fetchMock.mockResolvedValueOnce(answer(undefined, false, 500));
    expect(await transferPauseActive(0)).toBe(true);
    resetTransferReadingCache();
    fetchMock.mockRejectedValueOnce(new Error("network"));
    expect(await transferPauseActive(0)).toBe(true);
    resetTransferReadingCache();
    fetchMock.mockResolvedValueOnce(answer("lots"));
    expect(await transferPauseActive(0)).toBe(true);
  });

  it("is off without a key or project, and when set to 0", async () => {
    vi.stubEnv("NEON_API_KEY", "");
    expect(await transferPauseActive(0)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.stubEnv("NEON_API_KEY", "test-key");
    vi.stubEnv("DISCOVERY_REFRESH_TRANSFER_PAUSE_GB", "0");
    resetTransferReadingCache();
    expect(await transferPauseActive(0)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
