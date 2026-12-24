/**
 * Payload shapes shared by more than one socket emitter (#401). Keep them here so
 * every emitter of an event builds the same object.
 */

/** Sent when a client may have missed events. Both emitters use this shape. */
export interface ResyncRequiredPayload {
  reason: 'STREAM_GAP';
  /** Ledger of the event that revealed the gap (bus-driven resyncs). */
  ledger?: number;
  /** Stream id of that event (bus-driven resyncs). */
  streamId?: string;
  /** Stream offset from the stream monitor (adapter-driven resyncs). */
  offset?: string | number;
}

export function resyncRequired(payload: Omit<ResyncRequiredPayload, 'reason'>): ResyncRequiredPayload {
  return { reason: 'STREAM_GAP', ...payload };
}
