// Demarsive noise removal worker.
// Engines: 'ai'    = DeepFilterNet3 (MIT/Apache-2.0) via @lofcz/deepfilternet-web
//          'light' = RNNoise (BSD-3) via @shiguredo/rnnoise-wasm (Apache-2.0)
// Messages:
//  {type:'load', id, engine}                    -> {id, ok}
//  {type:'whole', id, engine, channels}         -> {id, channels}  cleaned Float32, same length, delay-compensated
//  {type:'start', id, engine, nch, strength, gain} -> {id, ok}     begin a long streamed job
//  {type:'chunk', id, channels}                 -> {id, pcm}       Int16 interleaved, mixed with the original
//  {type:'end', id}                             -> {id, pcm}       flushes the last samples
const RING = 4096;
const engines = {};

async function loadEngine(name) {
  if (engines[name]) return engines[name];
  if (name === 'light') {
    engines[name] = (async () => {
      const { Rnnoise } = await import('/assets/rnnoise/rnnoise-2025.1.5.js');
      const rn = await Rnnoise.load();
      const N = rn.frameSize;
      return {
        N, delay: 960,
        make() {
          const st = rn.createDenoiseState(), f = new Float32Array(N);
          return {
            process(x) { for (let i = 0; i < N; i++) f[i] = x[i] * 32768; st.processFrame(f); for (let i = 0; i < N; i++) f[i] /= 32768; return f; },
            destroy() { st.destroy(); },
          };
        },
      };
    })();
  } else {
    engines[name] = (async () => {
      const { DeepFilter } = await import('/assets/df3/df3-0.1.0.js');
      const res = await fetch('/assets/df3/df_bg-0.1.0.wasm.bin');
      if (!res.ok) throw new Error('Could not download the AI model (' + res.status + ').');
      let bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
        const ds = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        bytes = new Uint8Array(await new Response(ds).arrayBuffer());
      }
      const wasmUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/wasm' }));
      const first = await DeepFilter.create({ wasmUrl });
      const N = first.frameLength;
      let spare = first;
      return {
        N, delay: 1440,
        make() {
          // DeepFilter.create is async; keep one ready instance and create the rest on demand
          const df = spare; spare = null;
          return df;
        },
        async makeAsync() {
          if (spare) { const d = spare; spare = null; return d; }
          return DeepFilter.create({ wasmUrl });
        },
      };
    })();
  }
  try { return await engines[name]; } catch (e) { delete engines[name]; throw e; }
}

async function newState(eng) {
  if (eng.makeAsync) {
    const df = await eng.makeAsync();
    return { process: (x) => df.process(x), destroy: () => df.destroy() };
  }
  return eng.make();
}

async function whole(id, engine, channels) {
  const eng = await loadEngine(engine);
  const { N, delay } = eng;
  const out = [];
  const total = channels.reduce((s, c) => s + c.length, 0);
  let done = 0, lastPost = 0;
  const f = new Float32Array(N);
  for (const x of channels) {
    const st = await newState(eng);
    const L = x.length, y = new Float32Array(L), end = L + delay;
    for (let o = 0; o < end; o += N) {
      for (let i = 0; i < N; i++) { const k = o + i; f[i] = k < L ? x[k] : 0; }
      const r = st.process(f);
      for (let i = 0; i < N; i++) { const k = o + i - delay; if (k >= 0 && k < L) y[k] = r[i]; }
      done += N;
      if (done - lastPost > 48000 * 2) { lastPost = done; self.postMessage({ id, progress: Math.min(1, done / total) }); }
    }
    st.destroy();
    out.push(y);
  }
  self.postMessage({ id, channels: out }, out.map((c) => c.buffer));
}

// ---- streamed long job ----
let job = null;
async function start(engine, nch, strength, gain) {
  const eng = await loadEngine(engine);
  if (job) job.chans.forEach((c) => c.st.destroy());
  const chans = [];
  for (let i = 0; i < nch; i++) {
    chans.push({ st: await newState(eng), f: new Float32Array(eng.N), fill: 0, ring: new Float32Array(RING), inCount: 0, out: [] });
  }
  job = { N: eng.N, delay: eng.delay, s: strength, g: gain || 1, real: 0, realLimit: 0, chans };
}
function feed(c, x, isPad) {
  const { N, s, g, delay } = job;
  for (let j = 0; j < x.length; j++) {
    const v = isPad ? 0 : x[j];
    c.ring[c.inCount % RING] = v;
    c.f[c.fill++] = v;
    c.inCount++;
    if (c.fill === N) {
      const r = c.st.process(c.f);
      const base = c.inCount - N - delay;
      for (let i = 0; i < N; i++) {
        const p = base + i;
        if (p < 0 || p >= job.realLimit) continue;
        c.out.push(r[i] * g * s + c.ring[p % RING] * (1 - s));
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
    if (d.type === 'load') { await loadEngine(d.engine); return self.postMessage({ id: d.id, ok: true }); }
    if (!d.type || d.type === 'whole') return await whole(d.id, d.engine || 'ai', d.channels);
    if (d.type === 'start') { await start(d.engine || 'ai', d.nch, d.strength, d.gain); return self.postMessage({ id: d.id, ok: true }); }
    if (d.type === 'chunk') {
      job.real += d.channels[0].length;
      job.realLimit = job.real;
      job.chans.forEach((c, i) => feed(c, d.channels[i], false));
      const pcm = collect();
      return self.postMessage({ id: d.id, pcm }, [pcm.buffer]);
    }
    if (d.type === 'end') {
      const pad = new Float32Array(job.delay + job.N);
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
