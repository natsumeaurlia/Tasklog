import assert from 'node:assert/strict';

// One live document for all viewer → editor → viewer transitions. Counters
// deliberately retain no object/observer/user callbacks after release.
function observe() {
  const frames = new Set();
  const request = window.requestAnimationFrame.bind(window);
  const cancel = window.cancelAnimationFrame.bind(window);
  window.requestAnimationFrame = (fn) => {
    const id = request((t) => {
      frames.delete(id);
      fn(t);
    });
    frames.add(id);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    frames.delete(id);
    cancel(id);
  };
  let bitmaps = 0,
    closed = 0,
    sockets = 0,
    opened = 0,
    workers = 0;
  const create = window.createImageBitmap.bind(window);
  window.createImageBitmap = async (...args) => {
    const image = await create(...args);
    bitmaps++;
    const close = image.close.bind(image);
    image.close = () => {
      closed++;
      image.close = close;
      close();
    };
    return image;
  };
  window.WebSocket = new Proxy(window.WebSocket, {
    construct(target, args) {
      const socket = new target(...args);
      opened++;
      sockets++;
      socket.addEventListener('close', () => sockets--, { once: true });
      return socket;
    },
  });
  window.Worker = new Proxy(window.Worker, {
    construct(target, args) {
      const worker = new target(...args);
      workers++;
      const terminate = worker.terminate.bind(worker);
      worker.terminate = () => {
        workers--;
        worker.terminate = terminate;
        terminate();
      };
      return worker;
    },
  });
  window.snapshot = () => ({
    frames: frames.size,
    bitmaps,
    closed,
    sockets,
    opened,
    workers,
    canvases: document.querySelectorAll('canvas').length,
  });
}

function generatePNGs() {
  const tile = document.createElement('canvas');
  tile.width = 224;
  tile.height = 96;
  const ctx = tile.getContext('2d');
  return Array.from({ length: 100 }, (_, i) => {
    ctx.fillStyle = 'rgb(' + i + ',99,44)';
    ctx.fillRect(0, 0, 224, 96);
    return tile.toDataURL().split(',')[1];
  });
}

export async function retention(page, server, rounds) {
  const id = await server.seedImages(await page.evaluate(generatePNGs));
  await page.addInitScript(observe);
  const cdp = await page.context().newCDPSession(page);
  const measurements = [];
  const edit = page.locator('.diagrams-header a[data-nav$="/edit"]');
  async function sample(i) {
    await edit.waitFor();
    await page.waitForTimeout(180);
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('HeapProfiler.collectGarbage');
    const { usedSize } = await cdp.send('Runtime.getHeapUsage');
    const { jsEventListeners, nodes } = await cdp.send('Memory.getDOMCounters');
    const data = await page.evaluate(() => window.snapshot());
    measurements.push({ round: i, heapBytes: usedSize, jsEventListeners, nodes, ...data });
    assert.equal(data.frames, 0);
    assert.equal(data.bitmaps, data.closed);
    assert.equal(data.canvases, 0);
    assert.equal(data.sockets, 0);
    assert.equal(data.workers, 0);
  }
  await page.goto(server.origin + '/diagrams/' + id);
  await sample(0);
  for (let i = 1; i <= rounds; i++) {
    await edit.click();
    const stage = page.locator('.tld-stage');
    await stage.waitFor();
    await page.waitForFunction(() => {
      const state = window.snapshot();
      return state.bitmaps - state.closed === 100 && state.canvases === 3;
    });
    const box = await stage.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(18, 8);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -20);
    await page.keyboard.up('Control');
    await page.waitForTimeout(140);
    await page.getByRole('link', { name: '図の詳細', exact: true }).and(page.locator('.diagram-back')).click();
    await sample(i);
  }
  return measurements;
}
