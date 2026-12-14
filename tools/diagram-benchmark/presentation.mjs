// Match Chrome's EventLatency slices to actual presentation notifications.
// One async track is reused across events. A wheel may also yield a second
// (non-presented) slice. Do not count an ACK as a displayed frame.
export function presentation(events, kind, onPair) {
  const frames = new Set(events.filter((e) => e.name === 'Display::FrameDisplayed').map((e) => e.ts));
  const active = new Map();
  const samples = [];
  let matched = 0;
  for (const event of events.filter((e) => e.name === 'EventLatency').sort((a, b) => a.ts - b.ts)) {
    const track = event.id2?.local;
    if (!track) continue;
    const key = event.pid + ':' + track;
    if (event.ph === 'b') active.set(key, event);
    if (event.ph !== 'e') continue;
    const start = active.get(key);
    active.delete(key);
    const data = start?.args.event_latency;
    if (data?.event_type !== kind || data.display_trace_id == null) continue;
    matched++;
    if (frames.has(event.ts)) {
      samples.push((event.ts - start.ts) / 1000);
      onPair?.(start.ts, event.ts, key);
    }
  }
  return { samples, unmatched: matched - samples.length };
}
