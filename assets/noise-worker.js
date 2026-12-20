// Demarsive noise removal worker: RNNoise (BSD-3) via @shiguredo/rnnoise-wasm (Apache-2.0).
// Input: 48 kHz Float32 channels in -1..1. Output: cleaned channels, same length, delay-compensated.
import { Rnnoise } from '/assets/rnnoise/rnnoise-2025.1.5.js';

const DELAY = 960; // RNNoise output lags its input by two 480-sample frames
let rnPromise = null;
const load = () => (rnPromise ||= Rnnoise.load());

self.onmessage = async (e) => {
  const { id, channels } = e.data;
  try {
    const rn = await load();
    const N = rn.frameSize;
    const out = [];
    const total = channels.reduce((s, c) => s + c.length, 0);
    let done = 0, lastPost = 0;
    for (const x of channels) {
      const st = rn.createDenoiseState();
      const L = x.length;
      const y = new Float32Array(L);
      const f = new Float32Array(N);
      const end = L + DELAY; // feed silence after the clip to flush the delay
      for (let o = 0; o < end; o += N) {
        for (let i = 0; i < N; i++) {
          const k = o + i;
          f[i] = k < L ? x[k] * 32768 : 0;
        }
        st.processFrame(f);
        for (let i = 0; i < N; i++) {
          const k = o + i - DELAY;
          if (k >= 0 && k < L) y[k] = f[i] / 32768;
        }
        done += N;
        if (done - lastPost > 48000 * 4) {
          lastPost = done;
          self.postMessage({ id, progress: Math.min(1, done / total) });
        }
      }
      st.destroy();
      out.push(y);
    }
    self.postMessage({ id, channels: out }, out.map((c) => c.buffer));
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
