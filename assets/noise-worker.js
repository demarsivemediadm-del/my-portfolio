// Demarsive noise removal worker: RNNoise (BSD-3) via @shiguredo/rnnoise-wasm (Apache-2.0).
// Messages:
//  {type:'whole', id, channels}         -> {id, channels}  cleaned Float32, same length, delay-compensated
//  {type:'start', id, nch, strength}    -> {id, ok}        begin a long streamed job
//  {type:'chunk', id, channels}         -> {id, pcm}       Int16 interleaved, mixed with the original by strength
//  {type:'end', id}                     -> {id, pcm}       flushes the last samples
import { Rnnoise } from '/assets/rnnoise/rnnoise-2025.1.5.js';

const DELAY = 960; // RNNoise output lags its input by two 480-sample frames
const RING = 2048;
let rnPromise = null;
const load = () => (rnPromise ||= Rnnoise.load());

async function whole(id, channels) {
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
    const end = L + DELAY;
    for (let o = 0; o < end; o += N) {
      for (let i = 0; i < N; i++) { const k = o + i; f[i] = k < L ? x[k] * 32768 : 0; }
      st.processFrame(f);
      for (let i = 0; i < N; i++) { const k = o + i - DELAY; if (k >= 0 && k < L) y[k] = f[i] / 32768; }
      done += N;
      if (done - lastPost > 48000 * 4) { lastPost = done; self.postMessage({ id, progress: Math.min(1, done / total) }); }
    }
    st.destroy();
    out.push(y);
  }
  self.postMessage({ id, channels: out }, out.map((c) => c.buffer));
}

// ---- streamed long job ----
let job = null;
async function start(nch, strength) {
  const rn = await load();
  const N = rn.frameSize;
  if (job) job.chans.forEach((c) => c.st.destroy());
  job = {
    N, s: strength, real: 0,
    chans: Array.from({ length: nch }, () => ({
      st: rn.createDenoiseState(), f: new Float32Array(N), fill: 0,
      ring: new Float32Array(RING), inCount: 0, outCount: 0, out: [],
    })),
  };
}
function feed(c, x, isPad) {
  const { N, s } = job;
  for (let j = 0; j < x.length; j++) {
    const v = isPad ? 0 : x[j];
    c.ring[c.inCount % RING] = v;
    c.f[c.fill++] = v * 32768;
    c.inCount++;
    if (c.fill === N) {
      c.st.processFrame(c.f);
      const base = c.inCount - N - DELAY;
      for (let i = 0; i < N; i++) {
        const p = base + i;
        if (p < 0 || p >= job.realLimit) continue;
        const m = (c.f[i] / 32768) * s + c.ring[p % RING] * (1 - s);
        c.out.push(m);
        c.outCount++;
      }
      c.fill = 0;
    }
  }
}
function collect() {
  const ch = job.chans, n = ch.length, L = ch[0].out.length;
  const pcm = new Int16Array(L * n);
  for (let c = 0; c < n; c++) {
    const o = ch[c].out;
    for (let i = 0; i < L; i++) {
      let v = o[i]; v = v > 1 ? 1 : v < -1 ? -1 : v;
      pcm[i * n + c] = v < 0 ? v * 32768 : v * 32767;
    }
    ch[c].out = [];
  }
  return pcm;
}

self.onmessage = async (e) => {
  const d = e.data;
  try {
    if (!d.type || d.type === 'whole') return await whole(d.id, d.channels);
    if (d.type === 'start') { await start(d.nch, d.strength); return self.postMessage({ id: d.id, ok: true }); }
    if (d.type === 'chunk') {
      job.real += d.channels[0].length;
      job.realLimit = job.real;
      job.chans.forEach((c, i) => feed(c, d.channels[i], false));
      // only release samples that are final (behind the delay)
      const pcm = collect();
      return self.postMessage({ id: d.id, pcm }, [pcm.buffer]);
    }
    if (d.type === 'end') {
      const pad = new Float32Array(DELAY + job.N);
      job.chans.forEach((c) => feed(c, pad, true));
      const pcm = collect();
      job.chans.forEach((c) => c.st.destroy());
      job = null;
      return self.postMessage({ id: d.id, pcm }, [pcm.buffer]);
    }
  } catch (err) {
    self.postMessage({ id: d.id, error: String((err && err.message) || err) });
  }
};
