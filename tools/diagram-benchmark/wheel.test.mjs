import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { wheelCorrelation } from './wheel.mjs';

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
