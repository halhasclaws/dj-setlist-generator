import "server-only";

/**
 * Neon's own meter of this month's public network transfer, read from the Neon
 * API (GET /projects/{id}, field data_transfer_bytes). The weekly refresh
 * pauses once it reaches DISCOVERY_REFRESH_TRANSFER_PAUSE_GB, so the database
 * isn't suspended at the Free plan's 5 GB (it was on Dec 28, 2026). The meter
 * covers Neon's own billing period, which a plan change can restart, so it is
 * read rather than estimated. It can lag the real use by a few hours, which the
 * gap between the pause and 5 GB has to cover.
 *
 * Needs NEON_API_KEY (a key limited to this project is enough) and
 * NEON_PROJECT_ID. Without them the pause is off and a warning is logged once
 * per instance. A reading that fails counts as unknown: the refresh then queues
 * nothing on that call. Readings are kept for 10 minutes per instance.
 */
export const DEFAULT_REFRESH_TRANSFER_PAUSE_GB = 4;
const GB = 1_000_000_000;
const CACHE_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 10_000;

export const refreshTransferPauseBytes = () => {
  const raw = process.env.DISCOVERY_REFRESH_TRANSFER_PAUSE_GB;
  const gb = Number(raw ?? DEFAULT_REFRESH_TRANSFER_PAUSE_GB);
  const valid = raw !== undefined && raw.trim() !== "" && Number.isFinite(gb) && gb >= 0;
  return Math.floor((valid ? gb : DEFAULT_REFRESH_TRANSFER_PAUSE_GB) * GB);
};

export type TransferReading =
  | { status: "ok"; bytes: number }
  | { status: "unconfigured" }
  | { status: "error"; reason: string };

let cached: { at: number; reading: TransferReading } | null = null;
let warnedUnconfigured = false;

export const resetTransferReadingCache = () => {
  cached = null;
  warnedUnconfigured = false;
};

export const readNeonTransfer = async (now = Date.now()): Promise<TransferReading> => {
  if (cached && now - cached.at < CACHE_MS) return cached.reading;
  const key = process.env.NEON_API_KEY?.trim();
  const projectId = process.env.NEON_PROJECT_ID?.trim();
  if (!key || !projectId) {
    if (!warnedUnconfigured) {
      console.warn("[weekly-refresh] NEON_API_KEY or NEON_PROJECT_ID unset: the transfer pause is off");
      warnedUnconfigured = true;
    }
    return { status: "unconfigured" };
  }
  let reading: TransferReading;
  try {
    const response = await fetch(`https://console.neon.tech/api/v2/projects/${encodeURIComponent(projectId)}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: "no-store",
    });
    if (!response.ok) {
      reading = { status: "error", reason: `HTTP ${response.status}` };
    } else {
      const body = (await response.json()) as { project?: { data_transfer_bytes?: unknown } };
      const bytes = Number(body.project?.data_transfer_bytes);
      reading = Number.isFinite(bytes) && bytes >= 0
        ? { status: "ok", bytes }
        : { status: "error", reason: "no data_transfer_bytes in the answer" };
    }
  } catch (error) {
    reading = { status: "error", reason: error instanceof Error ? error.name : "fetch failed" };
  }
  if (reading.status === "error") console.warn(`[weekly-refresh] Neon transfer reading failed (${reading.reason}): queueing nothing this time`);
  cached = { at: now, reading };
  return reading;
};

/** True when the refresh should queue nothing because of transfer. */
export const transferPauseActive = async (now = Date.now()) => {
  const limit = refreshTransferPauseBytes();
  if (limit <= 0) return false;
  const reading = await readNeonTransfer(now);
  if (reading.status === "unconfigured") return false;
  if (reading.status === "error") return true;
  if (reading.bytes >= limit) {
    console.warn(`[weekly-refresh] paused: Neon transfer ${(reading.bytes / GB).toFixed(2)} GB is at or over ${(limit / GB).toFixed(2)} GB`);
    return true;
  }
  return false;
};
