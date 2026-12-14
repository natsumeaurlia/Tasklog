import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { presentation } from './presentation.mjs';
import { wheelCorrelation, wheelEvent, wheelStages } from './wheel.mjs';

await test('wheel correlation requires the complete original-to-presentation chain', () => {
  const frame = { id: '3def007c007c0001', begin_frame_id: { source_id: 1, sequence_number: 42 } };
  const events = [
    {
      name: 'InputLatency::MouseWheel',
      ph: 'b',
      ts: 1000,
      args: {
        chrome_latency_info: {
          is_coalesced: false,
          component_info: ['ORIGINAL', 'RENDERER_MAIN', 'RENDERING_SCHEDULED_MAIN', 'FRAME_SWAP'].map((type, i) => ({
            component_type: 'COMPONENT_INPUT_EVENT_LATENCY_' + type,
            time_us: [1000, 2000, 2100, 4500][i],
          })),
        },
      },
    },
    {
      name: 'AnimationFrame',
      ph: 'b',
      ts: 1900,
      pid: 2,
      tid: 2,
      id2: { local: '0x1' },
      args: { id: frame.id, animation_frame_timing_info: frame },
    },
    { name: 'EventDispatch', ts: 2050, dur: 80, pid: 2, tid: 2, args: { data: { type: 'wheel' } } },
    { name: 'AnimationFrame', ph: 'e', ts: 2300, pid: 2, tid: 2, id2: { local: '0x1' } },
    { name: 'AnimationFrame::Presentation', ts: 5000, pid: 2, tid: 2, args: frame },
    { name: 'Display::FrameDisplayed', ts: 5000 },
  ];
  const complete = wheelCorrelation(events.toReversed(), new Map([[1000, 5000]]));
  assert.deepEqual(complete.samples, [4]);
  assert.equal(complete.agreed, 1);
  assert.equal(wheelCorrelation(events, new Map([[1000, 4999]])).disagreed, 1);
  for (let i = 0; i < events.length; i++) assert.equal(wheelCorrelation(events.toSpliced(i, 1)).samples.length, 0);
  assert.equal(wheelCorrelation([...events, events[2]]).samples.length, 0);
  assert.equal(wheelCorrelation(events.with(4, { ...events[4], args: { ...frame, id: '3def007c007c0002' } })).samples.length, 0);
  assert.equal(wheelCorrelation(events.with(5, { ...events[5], ts: 5001 })).samples.length, 0);
});

await test('wheel stages stay on the matched PID and track, reject missing or ambiguous processing', () => {
  const event = (name, ph, ts, pid = 1) => ({ name, ph, ts, pid, id2: { local: '0x1' } });
  const wheel = (ts) => ({
    ...event('EventLatency', 'b', ts),
    args: { event_latency: { event_type: 'MOUSE_WHEEL', display_trace_id: 'x' } },
  });
  const main = (ts, pid) => [event('RendererMainProcessing', 'b', ts, pid), event('RendererMainProcessing', 'e', ts + 100, pid)];
  const events = [
    wheel(1000),
    event('GenerationToBrowserMain', 'b', 1000),
    event('GenerationToBrowserMain', 'e', 17000),
    ...main(33000),
    ...main(31000, 2),
    event('EventLatency', 'e', 36000),
    { name: 'Display::FrameDisplayed', ts: 36000 },
    wheel(37000),
    ...main(38000),
    event('EventLatency', 'e', 40000),
    wheel(41000),
    event('EventLatency', 'e', 42000),
    { name: 'Display::FrameDisplayed', ts: 42000 },
  ].toReversed();
  const pairs = [];
  const result = presentation(events, 'MOUSE_WHEEL', (start, end, key) => pairs.push({ start, end, key }));
  assert.deepEqual(result, { samples: [35, 1], unmatched: 1 });
  const stages = wheelStages(events.filter(wheelEvent), pairs);
  assert.equal(stages.matched, 2);
  assert.equal(stages.missing, 1);
  assert.equal(stages.generationToBrowser.p95, 16);
  assert.equal(stages.generationToRendererMain.p95, 32);
  assert.equal(stages.rendererMainProcessing.p95, 0.1);
  assert.equal(stages.rendererMainEndToDisplay.p95, 2.9);
  assert.equal(wheelStages([...events, ...main(31000)], pairs).generationToRendererMain, null);
});
