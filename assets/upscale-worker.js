/* Demarsive Sharpen & Upscale: runs the AI model off the main thread so the page stays responsive. */
import * as ort from '/assets/ort-1.31.1/ort.wasm.min.mjs';
ort.env.wasm.wasmPaths = '/assets/ort-1.31.1/';
let sess = null;
self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      ort.env.wasm.numThreads = m.threads || 1;
      sess = await ort.InferenceSession.create('/assets/models/realesr-general-x4v3.onnx', { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
      self.postMessage({ type: 'ready', threads: ort.env.wasm.numThreads });
    } else if (m.type === 'run') {
      const r = await sess.run({ input: new ort.Tensor('float32', m.data, [1, 3, m.h, m.w]) });
      const o = r.output.data;
      self.postMessage({ type: 'out', id: m.id, data: o }, [o.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, msg: String(err && err.message || err) });
  }
};
