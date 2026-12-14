// Alternate, opt-in wheel presentation evidence for Chromium builds where
// EventLatency lacks display markers. Never use the input ACK, a submit or a
// swap as the end time. Numeric 64-bit trace IDs are not safe to join in JS.
import { summary } from './fixture.mjs';

const stages = new Set(['GenerationToBrowserMain', 'RendererMainProcessing']);
const names = new Set(['InputLatency::MouseWheel', 'AnimationFrame', 'AnimationFrame::Presentation', 'EventDispatch', ...stages]);
export const wheelEvent = (e) => names.has(e.name) && (e.name !== 'EventDispatch' || e.args?.data?.type === 'wheel');

export function wheelCorrelation(events, primary = new Map()) {
  const active = new Map(),
    delivered = new Map(),
    dispatched = [],
    inputs = [],
    shown = new Set();
  const samples = [];
  let eventStarts = 0,
    withDisplay = 0,
    agreed = 0,
    disagreed = 0,
    inputsWithSwap = 0;
  for (const e of events.toSorted((a, b) => a.ts - b.ts)) {
    const key = e.pid + ':' + e.tid;
    if (e.name === 'Display::FrameDisplayed') shown.add(e.ts);
    if (e.name === 'EventLatency' && e.ph === 'b' && e.args?.event_latency?.event_type === 'MOUSE_WHEEL') {
      eventStarts++;
      if (e.args.event_latency.display_trace_id != null) withDisplay++;
    }
    if (e.name === 'InputLatency::MouseWheel' && e.ph === 'b') {
      const data = e.args?.chrome_latency_info;
      if (!data?.is_coalesced && data?.component_info) inputs.push(data.component_info);
    }
    if (e.name === 'AnimationFrame' && e.ph === 'b') active.set(key, { start: e });
    if (e.name === 'AnimationFrame' && e.ph === 'e') {
      const frame = active.get(key);
      if (frame && frame.start.id2?.local === e.id2?.local) frame.end = e.ts;
      active.delete(key);
    }
    if (e.name === 'EventDispatch' && e.args?.data?.type === 'wheel') dispatched.push({ key, frame: active.get(key), e });
    if (e.name === 'AnimationFrame::Presentation' && typeof e.args?.id === 'string') delivered.set(key + ':' + e.args.id, e);
  }
  for (const components of inputs) {
    const component = (name) => components.find((c) => c.component_type === 'COMPONENT_INPUT_EVENT_LATENCY_' + name)?.time_us;
    const start = component('ORIGINAL'),
      main = component('RENDERER_MAIN'),
      scheduled = component('RENDERING_SCHEDULED_MAIN'),
      swap = component('FRAME_SWAP');
    if (!(start <= main && main <= scheduled && scheduled <= swap)) continue;
    inputsWithSwap++;
    const candidates = dispatched.filter(({ e }) => main <= e.ts && e.ts <= scheduled && scheduled <= e.ts + e.dur);
    if (candidates.length !== 1) continue;
    const [{ frame, key, e }] = candidates;
    if (!frame || !(e.ts + e.dur <= frame.end && frame.end <= swap)) continue;
    const render = frame.start.args;
    const begin = render?.animation_frame_timing_info?.begin_frame_id;
    if (typeof render?.id !== 'string' || !begin?.sequence_number) continue;
    const presentation = delivered.get(key + ':' + render.id);
    const end = presentation?.args?.begin_frame_id;
    if (!end || end.source_id !== begin.source_id || end.sequence_number !== begin.sequence_number) continue;
    if (presentation.ts < swap || !shown.has(presentation.ts)) continue;
    samples.push((presentation.ts - start) / 1000);
    if (primary.has(start)) {
      if (primary.get(start) === presentation.ts) agreed++;
      else disagreed++;
    }
  }
  return { samples, eventStarts, withDisplay, dispatches: dispatched.length, inputsWithSwap, agreed, disagreed };
}

// Chromium records each breakdown on the same local async track as
// EventLatency. Never use a neighboring dispatch or a phase-ended wheel;
// the enclosing slice must already have passed presentation()'s Display join.
export function wheelStages(events, matched) {
  const tracks = new Map();
  for (const e of events) {
    if (!stages.has(e.name) || !e.id2?.local || (e.ph !== 'b' && e.ph !== 'e')) continue;
    const key = e.pid + ':' + e.id2.local;
    if (!tracks.has(key)) tracks.set(key, []);
    tracks.get(key).push(e);
  }
  const before = [],
    processing = [],
    after = [],
    browser = [];
  for (const { start, end, key } of matched) {
    const track = tracks.get(key) ?? [];
    const bounds = (name) => {
      const part = track.filter((e) => e.name === name && start <= e.ts && e.ts <= end);
      if (part.length !== 2) return;
      const begin = part.find((e) => e.ph === 'b'),
        finish = part.find((e) => e.ph === 'e');
      if (begin && finish && begin.ts <= finish.ts) return [begin.ts, finish.ts];
    };
    const main = bounds('RendererMainProcessing');
    if (!main) continue;
    before.push((main[0] - start) / 1000);
    processing.push((main[1] - main[0]) / 1000);
    after.push((end - main[1]) / 1000);
    const first = bounds('GenerationToBrowserMain');
    if (first && first[0] === start && first[1] <= main[0]) browser.push((first[1] - start) / 1000);
  }
  return {
    matched: matched.length,
    missing: matched.length - before.length,
    generationToBrowser: summary(browser),
    generationToRendererMain: summary(before),
    rendererMainProcessing: summary(processing),
    rendererMainEndToDisplay: summary(after),
  };
}
