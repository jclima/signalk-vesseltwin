import type { Reading } from './contract';
import { uuidv7 } from './ids';
import { MAX_CHANNELS, MAX_READINGS_PER_CHANNEL_PER_DAY, type UploadOptions } from './config';
import { isPermittedPath, matchPath, type PathMatch, type Unit } from './mapping';
import { MAX_AGE_MS, type ReadingQueue } from './queue';

/**
 * Pure record policy for upload: decides which SignalK samples are kept. Nothing here subscribes,
 * schedules or uploads; the plugin feeds it deltas from the collector and gives it a queue sink.
 *
 * Readings are queued in SI, exactly as SignalK delivered them (seconds, volts, ratio, cubic
 * metres); the platform converts server-side. Owner units (hours, percent, litres) are used only
 * to compare against the owner-unit thresholds in the settings.
 */

/** A kept sample; the sink assigns the idempotency id. */
export type SampledReading = Omit<Reading, 'clientReadingId'>;

export interface ReadingSink {
  write(reading: SampledReading): Promise<void>;
}

/** Discards everything. */
export class NullSink implements ReadingSink {
  write(): Promise<void> {
    return Promise.resolve();
  }
}

/** Appends to a local queue file set. */
export class QueueSink implements ReadingSink {
  constructor(
    private readonly queue: ReadingQueue,
    private readonly now: () => number = Date.now,
  ) {}

  write(reading: SampledReading): Promise<void> {
    return this.queue.append({
      clientReadingId: uuidv7(this.now()),
      path: reading.path,
      value: reading.value,
      recordedAt: reading.recordedAt,
    });
  }
}

export interface DeltaValue {
  path?: unknown;
  value?: unknown;
}
export interface DeltaUpdate {
  timestamp?: unknown;
  values?: unknown;
  meta?: unknown;
}
export interface Delta {
  context?: unknown;
  updates?: unknown;
}

/** Persisted per-channel state of kept readings; see ReadingQueue.saveChannels. */
export type ChannelSnapshot = Record<
  string,
  {
    lastKeptMs: number;
    lastKeptValue: number;
    day: string;
    dayCount: number;
    lastFlushMs?: number;
    pending?: { recordedAtMs: number; value: number; converted: number };
  }
>;

export interface SamplerOptions {
  /** State from a previous run: a value not newer than the last kept one is skipped. */
  initial?: unknown;
  options: UploadOptions;
  sink: ReadingSink;
  now: () => number;
  onPendingChanged?: () => void;
}

export interface SamplerStats {
  kept: number;
  channels: number;
  /** Distinct channels refused because the channel limit was reached. */
  overflowChannels: number;
}

const DAY_MS = 24 * 3600_000;
const FUTURE_SLACK_MS = 5 * 60_000;
/** A timestamp this far behind the newest one seen means the source clock stepped back. */
const BACKWARDS_SLACK_MS = 6 * 3600_000;
/** Remembered refused channels beyond the limit; the count stops growing here. */
const MAX_OVERFLOW_TRACKED = 1000;

interface ChannelState {
  lastSeenMs: number;
  lastKeptMs: number | null;
  lastKeptValue: number;
  day: string;
  dayCount: number;
  lastFlushMs?: number;
  pending?: { recordedAtMs: number; value: number; converted: number };
}

type CategoryKey = 'engineHours' | 'batteries' | 'tanks';

/** Converts a raw SI value to the owner unit, for threshold comparison only. */
function convert(category: CategoryKey, unit: Unit, v: number): number | null {
  if (category === 'engineHours' && unit === 's') return v / 3600;
  if (category === 'batteries' && unit === 'V') return v;
  if (category === 'batteries' && unit === 'ratio') return v * 100;
  if (category === 'tanks' && unit === 'ratio') return v * 100;
  if (category === 'tanks' && unit === 'm3') return v * 1000;
  return null;
}

function thresholdFor(o: UploadOptions, category: CategoryKey, unit: Unit): number {
  if (category === 'engineHours') return o.engineHours.minChangeHours;
  if (category === 'batteries') {
    return unit === 'V' ? o.batteries.minChangeVolts : o.batteries.minChangePercent;
  }
  return unit === 'ratio' ? o.tanks.minChangePercent : o.tanks.minChangeLiters;
}

function isCategoryKey(c: string): c is CategoryKey {
  return c === 'engineHours' || c === 'batteries' || c === 'tanks';
}

export function createSampler(cfg: SamplerOptions) {
  const channels = new Map<string, ChannelState>();
  const overflow = new Set<string>();
  let kept = 0;

  function canRecordRuntime(match: PathMatch): boolean {
    const settings = cfg.options.engineHours;
    return (
      match.category === 'engineHours' &&
      cfg.options.uploadEnabled &&
      settings.active &&
      (settings.instanceMode !== 'selected' || settings.instanceIds.includes(match.instance))
    );
  }

  // Seed from a previous run. Untrusted file content: validate every field.
  if (typeof cfg.initial === 'object' && cfg.initial !== null) {
    for (const [p, v] of Object.entries(cfg.initial as Record<string, unknown>)) {
      if (channels.size >= MAX_CHANNELS) break;
      if (!isPermittedPath(p) || typeof v !== 'object' || v === null) continue;
      const o = v as Record<string, unknown>;
      const { lastKeptMs, lastKeptValue, day, dayCount } = o;
      if (
        typeof lastKeptMs !== 'number' ||
        !Number.isFinite(lastKeptMs) ||
        typeof lastKeptValue !== 'number' ||
        !Number.isFinite(lastKeptValue) ||
        typeof day !== 'string' ||
        typeof dayCount !== 'number' ||
        !Number.isFinite(dayCount)
      ) {
        continue;
      }
      if (lastKeptMs > cfg.now() + FUTURE_SLACK_MS) continue;
      const count = Math.min(Math.max(Math.trunc(dayCount), 0), MAX_READINGS_PER_CHANNEL_PER_DAY);
      const match = matchPath(p);
      const pending =
        o.pending && typeof o.pending === 'object' ? (o.pending as Record<string, unknown>) : null;
      const now = cfg.now();
      const pendingSample =
        match &&
        canRecordRuntime(match) &&
        pending &&
        typeof pending.recordedAtMs === 'number' &&
        pending.recordedAtMs > lastKeptMs &&
        pending.recordedAtMs <= now + FUTURE_SLACK_MS &&
        pending.recordedAtMs >= now - MAX_AGE_MS &&
        typeof pending.value === 'number' &&
        Number.isFinite(pending.value) &&
        pending.value >= 0
          ? {
              recordedAtMs: pending.recordedAtMs,
              value: pending.value,
              converted: pending.value / 3600,
            }
          : undefined;
      channels.set(p, {
        lastSeenMs: Math.max(lastKeptMs, pendingSample?.recordedAtMs ?? -Infinity),
        lastKeptMs,
        lastKeptValue,
        day,
        dayCount: count,
        ...(typeof o.lastFlushMs === 'number' &&
        Number.isFinite(o.lastFlushMs) &&
        o.lastFlushMs <= now + FUTURE_SLACK_MS
          ? { lastFlushMs: o.lastFlushMs }
          : {}),
        ...(pendingSample ? { pending: pendingSample } : {}),
      });
    }
  }

  /**
   * Returns the reading to write (with a way to take its state change back if the write fails), or
   * null. All state is updated synchronously.
   */
  function consider(
    path: string,
    m: PathMatch,
    value: number,
    recordedAtMs: number,
  ): { reading: SampledReading; undo: () => void } | null {
    if (!isCategoryKey(m.category)) return null;
    const cat = cfg.options[m.category];
    if (!cat.active) return null;
    if (cat.instanceMode === 'selected' && !cat.instanceIds.includes(m.instance)) return null;
    const converted = convert(m.category, m.unit, value);
    if (converted === null || !Number.isFinite(converted)) return null;

    let ch = channels.get(path);
    if (!ch) {
      if (channels.size >= MAX_CHANNELS) {
        if (overflow.size < MAX_OVERFLOW_TRACKED) overflow.add(path);
        return null;
      }
      ch = { lastSeenMs: -Infinity, lastKeptMs: null, lastKeptValue: 0, day: '', dayCount: 0 };
      channels.set(path, ch);
    }

    const before = { ...ch };
    const channel = ch;
    // A source clock that stepped back (well beyond jitter) starts the channel over, so it is not
    // silenced until real time catches up with the old high-water mark.
    if (recordedAtMs < ch.lastSeenMs - BACKWARDS_SLACK_MS) {
      ch.lastSeenMs = -Infinity;
      ch.lastKeptMs = null;
    }
    // The SignalK timestamp must have advanced since the last sample of this channel.
    if (recordedAtMs <= ch.lastSeenMs) return null;
    ch.lastSeenMs = recordedAtMs;

    if (ch.lastKeptMs !== null) {
      if (recordedAtMs <= ch.lastKeptMs) return null;
      const elapsed = recordedAtMs - ch.lastKeptMs;
      const now = cfg.now();
      const waitAfterFlush =
        ch.lastFlushMs !== undefined &&
        ch.lastFlushMs <= now + FUTURE_SLACK_MS &&
        now - ch.lastFlushMs < cat.recordIntervalMinutes * 60_000;
      const min = thresholdFor(cfg.options, m.category, m.unit);
      const changed = Math.abs(converted - ch.lastKeptValue) >= min;
      if (elapsed < cat.recordIntervalMinutes * 60_000 || waitAfterFlush) {
        // Runtime is a cumulative counter. Keep the latest meaningful value observed during a
        // short trip, then flush it once the ordinary interval is eligible even if no later delta
        // arrives. Other categories retain their historical drop-on-throttle behavior.
        if (canRecordRuntime(m) && (min === 0 || changed) && value !== ch.pending?.value) {
          ch.pending = { recordedAtMs, value, converted };
          cfg.onPendingChanged?.();
        }
        return null;
      }
      if (!(min === 0 || changed || elapsed >= DAY_MS)) return null;
    }

    // Defense in depth: nothing outside the closed allowlist is ever emitted.
    if (!isPermittedPath(path)) return null;
    // toISOString() is always UTC with a `Z`, whatever offset the delta timestamp used.
    const recordedAt = new Date(recordedAtMs).toISOString();
    const day = recordedAt.slice(0, 10);
    if (ch.day !== day) {
      ch.day = day;
      ch.dayCount = 0;
    }
    if (ch.dayCount >= MAX_READINGS_PER_CHANNEL_PER_DAY) return null;

    ch.dayCount += 1;
    const dayCountAfter = ch.dayCount;
    ch.lastKeptMs = recordedAtMs;
    ch.lastKeptValue = converted;
    delete ch.pending;
    kept += 1;
    // Emit the raw SI value; `converted` is only kept for change detection.
    return {
      reading: { path, value, recordedAt },
      undo: () => {
        // Only roll back while the channel still reflects this reading: a newer reading may have
        // been committed meanwhile (concurrent deltas), and its state must survive.
        if (channel.lastKeptMs === recordedAtMs && channel.dayCount === dayCountAfter) {
          Object.assign(channel, before);
        }
        kept -= 1;
      },
    };
  }

  async function handleDelta(delta: unknown): Promise<number> {
    if (typeof delta !== 'object' || delta === null) return 0;
    const d = delta as Delta;
    // No `context` check: the subscription is self-scoped (`vessels.self`), and SignalK delivers
    // deltas under the full self URN, not the literal `vessels.self`. The collector that subscribes
    // is the trust boundary; the path allowlist below is the privacy boundary.
    if (!Array.isArray(d.updates)) return 0;
    const out: { reading: SampledReading; undo: () => void }[] = [];
    for (const u of d.updates as unknown[]) {
      if (typeof u !== 'object' || u === null) continue;
      const upd = u as DeltaUpdate;
      if (typeof upd.timestamp !== 'string' || !Array.isArray(upd.values)) continue;
      const ts = Date.parse(upd.timestamp);
      if (!Number.isFinite(ts) || ts > cfg.now() + FUTURE_SLACK_MS) continue;
      for (const v of upd.values as unknown[]) {
        if (typeof v !== 'object' || v === null) continue;
        const { path, value } = v as DeltaValue;
        if (typeof path !== 'string' || typeof value !== 'number' || !Number.isFinite(value)) {
          continue;
        }
        const m = matchPath(path);
        if (!m) continue;
        const r = consider(path, m, value, ts);
        if (r) out.push(r);
      }
    }
    // Channel state is committed by consider(); a reading that could not be written must not
    // count as kept (it would suppress the next sample of the channel), so take it back.
    let written = 0;
    try {
      for (const o of out) {
        await cfg.sink.write(o.reading);
        written += 1;
      }
    } catch (err) {
      for (const o of out.slice(written).reverse()) o.undo();
      throw err;
    }
    return out.length;
  }

  /** Writes eligible pending engine runtime samples without requiring another Signal K delta. */
  async function flushEligible(at = cfg.now()): Promise<number> {
    const out: { reading: SampledReading; undo: () => void }[] = [];
    for (const [path, ch] of channels) {
      const pending = ch.pending;
      if (!pending || ch.lastKeptMs === null) continue;
      const m = matchPath(path);
      if (
        !m ||
        !canRecordRuntime(m) ||
        pending.recordedAtMs <= ch.lastKeptMs ||
        pending.recordedAtMs < at - MAX_AGE_MS
      ) {
        delete ch.pending;
        cfg.onPendingChanged?.();
        continue;
      }
      const cat = cfg.options.engineHours;
      // Eligibility follows the same wall-clock interval as the sampler's next accepted sample;
      // the queued reading still carries the source timestamp from the short trip.
      const lastQueueMs =
        ch.lastFlushMs !== undefined && ch.lastFlushMs <= at + FUTURE_SLACK_MS
          ? Math.max(ch.lastKeptMs, ch.lastFlushMs)
          : ch.lastKeptMs;
      if (at - lastQueueMs < cat.recordIntervalMinutes * 60_000) continue;
      if (pending.recordedAtMs > at + FUTURE_SLACK_MS) continue;
      const before = { ...ch };
      const day = new Date(pending.recordedAtMs).toISOString().slice(0, 10);
      if (ch.day !== day) {
        ch.day = day;
        ch.dayCount = 0;
      }
      if (ch.dayCount >= MAX_READINGS_PER_CHANNEL_PER_DAY) {
        delete ch.pending;
        cfg.onPendingChanged?.();
        continue;
      }
      ch.dayCount += 1;
      ch.lastKeptMs = pending.recordedAtMs;
      ch.lastFlushMs = at;
      ch.lastSeenMs = Math.max(ch.lastSeenMs, pending.recordedAtMs);
      ch.lastKeptValue = pending.converted;
      delete ch.pending;
      const dayCountAfter = ch.dayCount;
      out.push({
        reading: {
          path,
          value: pending.value,
          recordedAt: new Date(pending.recordedAtMs).toISOString(),
        },
        undo: () => {
          if (ch.lastKeptMs === pending.recordedAtMs && ch.dayCount === dayCountAfter) {
            const newer = ch.pending;
            delete ch.lastFlushMs;
            Object.assign(ch, before);
            if (newer) ch.pending = newer;
          }
        },
      });
    }
    let written = 0;
    try {
      for (const sample of out) {
        await cfg.sink.write(sample.reading);
        written += 1;
        kept += 1;
      }
    } catch (err) {
      for (const sample of out.slice(written).reverse()) sample.undo();
      throw err;
    }
    return written;
  }

  return {
    handleDelta,
    /** Only channels that have kept a reading. */
    snapshot: (): ChannelSnapshot => {
      const out: ChannelSnapshot = {};
      for (const [p, c] of channels) {
        if (c.lastKeptMs === null) continue;
        out[p] = {
          lastKeptMs: c.lastKeptMs,
          lastKeptValue: c.lastKeptValue,
          day: c.day,
          dayCount: c.dayCount,
          ...(c.lastFlushMs !== undefined ? { lastFlushMs: c.lastFlushMs } : {}),
          ...(c.pending ? { pending: { ...c.pending } } : {}),
        };
      }
      return out;
    },
    stats: (): SamplerStats => ({
      kept,
      channels: channels.size,
      overflowChannels: overflow.size,
    }),
    flushEligible,
  };
}
