/* Demarsive Colour Match
   Everything runs in the visitor's browser. No uploads, no server.
   Method: colour transfer in CIE Lab, matched separately in shadows, midtones and highlights,
   with a smoothed lightness curve for contrast and optional skin-tone protection.
   The same transform is baked into a 33x33x33 .cube LUT, and the preview is drawn
   through that very LUT, so what you see is what the file does. */
(function (root) {
  'use strict';

  /* ---------- colour maths ---------- */
  function s2l(c) { return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
  function l2s(c) { c = c < 0 ? 0 : c > 1 ? 1 : c; return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055; }
  function f(t) { return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116; }
  function finv(t) { var t3 = t * t * t; return t3 > 0.008856 ? t3 : (t - 16 / 116) / 7.787; }

  function rgb2lab(r, g, b, out) {
    r = s2l(r); g = s2l(g); b = s2l(b);
    var fx = f((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
    var fy = f(0.2126729 * r + 0.7151522 * g + 0.0721750 * b);
    var fz = f((0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883);
    out[0] = 116 * fy - 16; out[1] = 500 * (fx - fy); out[2] = 200 * (fy - fz);
  }
  function lab2lin(L, a, b, out) {
    var fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
    var X = finv(fx) * 0.95047, Y = finv(fy), Z = finv(fz) * 1.08883;
    out[0] = 3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z;
    out[1] = -0.9692660 * X + 1.8760108 * Y + 0.0415560 * Z;
    out[2] = 0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z;
  }
  function lab2rgb(L, a, b, out) { lab2lin(L, a, b, out); out[0] = l2s(out[0]); out[1] = l2s(out[1]); out[2] = l2s(out[2]); }
  // like lab2rgb, but colours a screen cannot show lose saturation instead of being clipped (keeps their hue)
  var _g = [0, 0, 0];
  function inGamut(L, a, b) { lab2lin(L, a, b, _g); return _g[0] > -0.002 && _g[1] > -0.002 && _g[2] > -0.002 && _g[0] < 1.002 && _g[1] < 1.002 && _g[2] < 1.002; }
  // Largest chroma a screen can show at this lightness and hue (first edge going out from grey).
  function cmaxAt(L, h, limit) {
    var ca = Math.cos(h), sa = Math.sin(h), lo = 0, hi = 0, st = limit / 16;
    for (var i = 1; i <= 16; i++) { var c = i * st; if (inGamut(L, c * ca, c * sa)) lo = c; else { hi = c; break; } }
    if (!hi) return limit;
    for (var k = 0; k < 6; k++) { var m = (lo + hi) / 2; if (inGamut(L, m * ca, m * sa)) lo = m; else hi = m; }
    return lo;
  }
  // Colours a screen cannot show are eased back towards grey along their hue, with a soft knee.
  // The limit is averaged across nearby hues, which smooths over thin spikes of the gamut
  // (bright yellow), so neighbouring colours stay neighbours and the LUT has no jumps.
  function lab2rgbSafe(L, a, b, out) {
    var C = Math.sqrt(a * a + b * b);
    if (C > 0.5 && L > 0.5 && L < 99.5) {
      var h = Math.atan2(b, a), lim = C * 2.5, cmax = 0;
      for (var d = -4; d <= 4; d++) cmax += cmaxAt(L, h + d * 0.045, lim) / 9;
      var x = C / Math.max(cmax, 1e-6), knee = 0.9;
      var y = x <= knee ? x : knee + (1 - knee) * Math.tanh((x - knee) / (1 - knee));
      var sc = y * cmax / C; a *= sc; b *= sc;
    } else if (L <= 0.5 || L >= 99.5) { a = 0; b = 0; }
    lab2rgb(L, a, b, out);
  }

  /* ---------- helpers ---------- */
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function ss(e0, e1, x) { var t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); }
  // soft tonal zones from lightness: shadows, midtones, highlights (sum to 1)
  function zones(L, out) {
    var s = 1 - ss(12, 52, L), h = ss(48, 88, L), m = Math.max(0, 1 - s - h), t = s + m + h;
    out[0] = s / t; out[1] = m / t; out[2] = h / t; return out;
  }
  // how much a colour looks like skin, 0..1, for every skin tone from deep to light (smooth, so the LUT has no seams)
  function skinWeight(L, a, b) {
    var C = Math.sqrt(a * a + b * b); if (C < 3) return 0;
    var h = Math.atan2(b, a) * 57.29578, dh = (h - 52) / 20;
    return Math.exp(-dh * dh * 0.5) * ss(5, 11, C) * (1 - ss(46, 62, C)) * ss(3, 10, L) * (1 - ss(92, 99, L));
  }

  /* ---------- image statistics ---------- */
  var BINS = 256;
  // data: RGBA bytes (ImageData.data). Looks at up to ~40,000 pixels.
  // Colour statistics skip near-black and blown-out pixels, which carry no real colour.
  function stats(data) {
    var n = data.length / 4, step = Math.max(1, Math.floor(n / 40000));
    var sumL = 0, sqL = 0, cnt = 0, hist = new Float64Array(BINS), lab = [0, 0, 0], z = [0, 0, 0];
    var zw = [0, 0, 0], za = [0, 0, 0], zb = [0, 0, 0], ca = 0, cb = 0, ca2 = 0, cb2 = 0, cc = 0, skin = 0;
    var sample = [], sstep = Math.max(1, Math.floor(n / step / 2500)), k = 0;
    for (var i = 0; i < n; i += step) {
      var p = i * 4;
      if (data[p + 3] < 8) continue;
      rgb2lab(data[p] / 255, data[p + 1] / 255, data[p + 2] / 255, lab);
      var L = lab[0];
      sumL += L; sqL += L * L; cnt++;
      var bi = Math.round(L / 100 * (BINS - 1)); hist[bi < 0 ? 0 : bi > BINS - 1 ? BINS - 1 : bi]++;
      if ((k++ % sstep) === 0) sample.push(lab[0], lab[1], lab[2]);
      if (L < 4 || L > 97) continue;
      var sw = skinWeight(L, lab[1], lab[2]), nw = 1 - sw * 0.85;
      zones(L, z);
      for (var q = 0; q < 3; q++) { zw[q] += z[q] * nw; za[q] += z[q] * nw * lab[1]; zb[q] += z[q] * nw * lab[2]; }
      ca += lab[1]; cb += lab[2]; ca2 += lab[1] * lab[1]; cb2 += lab[2] * lab[2]; cc++;
      skin += sw;
    }
    if (!cnt) cnt = 1;
    var mL = sumL / cnt, mA = cc ? ca / cc : 0, mB = cc ? cb / cc : 0;
    var zone = [];
    for (var j = 0; j < 3; j++) zone.push(zw[j] > cc * 0.02 ? [za[j] / zw[j], zb[j] / zw[j]] : [mA, mB]);
    return {
      mean: [mL, mA, mB],
      sd: [Math.sqrt(Math.max(0, sqL / cnt - mL * mL)), cc ? Math.sqrt(Math.max(0, ca2 / cc - mA * mA)) : 0, cc ? Math.sqrt(Math.max(0, cb2 / cc - mB * mB)) : 0],
      zone: zone, hist: hist, count: cnt, skin: cc ? skin / cc : 0, sample: new Float32Array(sample)
    };
  }

  function cdf(hist) {
    var out = new Float64Array(BINS), s = 0, i;
    for (i = 0; i < BINS; i++) { s += hist[i]; out[i] = s; }
    if (s > 0) for (i = 0; i < BINS; i++) out[i] /= s;
    return out;
  }

  function quantile(c, q) { // lightness at which the cumulative share reaches q
    var i = 0; while (i < BINS - 1 && c[i] < q) i++;
    var lo = i ? c[i - 1] : 0, t = c[i] > lo ? (q - lo) / (c[i] - lo) : 0.5;
    return (i - 1 + clamp(t, 0, 1) + 0.5) / (BINS - 1) * 100;
  }
  // Lightness curve that turns the frame's tonal spread into the reference's, built from matching
  // percentiles. Smoothed and slope-limited so it never posterises or crushes detail.
  function lightnessCurve(src, ref) {
    var cs = cdf(src.hist), cr = cdf(ref.hist), xs = [], ys = [], i, q;
    for (q = 0.02; q < 0.985; q += 0.04) { xs.push(quantile(cs, q)); ys.push(quantile(cr, q)); }
    for (i = 1; i < xs.length; i++) { if (xs[i] < xs[i - 1] + 0.3) xs[i] = xs[i - 1] + 0.3; if (ys[i] < ys[i - 1]) ys[i] = ys[i - 1]; }
    var n = xs.length, s0 = (ys[1] - ys[0]) / (xs[1] - xs[0]), s1 = (ys[n - 1] - ys[n - 2]) / (xs[n - 1] - xs[n - 2]);
    var y0 = clamp(ys[0] - xs[0] * clamp(s0, 0.4, 2), 0, 22), y1 = clamp(ys[n - 1] + (100 - xs[n - 1]) * clamp(s1, 0.4, 2), 78, 100);
    xs.unshift(0); ys.unshift(y0); xs.push(100); ys.push(y1);
    var t = new Float64Array(BINS), dx = 100 / (BINS - 1), j = 0;
    for (i = 0; i < BINS; i++) {
      var L = i * dx; while (j < xs.length - 2 && xs[j + 1] < L) j++;
      var u = clamp((L - xs[j]) / Math.max(1e-6, xs[j + 1] - xs[j]), 0, 1);
      t[i] = ys[j] + (ys[j + 1] - ys[j]) * u;
    }
    var sm = new Float64Array(BINS), R = 6;
    for (i = 0; i < BINS; i++) {
      var sum = 0, c = 0;
      for (var d = -R; d <= R; d++) { var k = i + d; if (k >= 0 && k < BINS) { sum += t[k]; c++; } }
      sm[i] = sum / c;
    }
    sm[0] = t[0]; sm[BINS - 1] = t[BINS - 1];
    for (i = 1; i < BINS; i++) sm[i] = clamp(sm[i], sm[i - 1] + 0.35 * dx, sm[i - 1] + 2.2 * dx);
    return sm;
  }

  /* ---------- the transform ---------- */
  // p: { Lmap(L)->L, sub:[[a,b]x3], add:[[a,b]x3], kA, kB, protect 0..1 }
  function core(p) {
    var lab = [0, 0, 0], z = [0, 0, 0], pr = clamp(p.protect || 0, 0, 1), prot = 1 - (1 - pr) * (1 - pr);
    return function (r, g, b, out) {
      rgb2lab(r, g, b, lab);
      var L0 = lab[0], a0 = lab[1], b0 = lab[2];
      zones(L0, z);
      var sa = z[0] * p.sub[0][0] + z[1] * p.sub[1][0] + z[2] * p.sub[2][0];
      var sb = z[0] * p.sub[0][1] + z[1] * p.sub[1][1] + z[2] * p.sub[2][1];
      var ta = z[0] * p.add[0][0] + z[1] * p.add[1][0] + z[2] * p.add[2][0];
      var tb = z[0] * p.add[0][1] + z[1] * p.add[1][1] + z[2] * p.add[2][1];
      var L = p.Lmap(L0), a = (a0 - sa) * p.kA + ta, bb = (b0 - sb) * p.kB + tb;
      if (prot) {
        // skin keeps most of its own colour; it still takes the light and a hint of the look
        var w = skinWeight(L0, a0, b0) * prot;
        if (w > 0.001) {
          var ka = a0 + (a - a0) * 0.2, kb = b0 + (bb - b0) * 0.2;
          a += (ka - a) * w; bb += (kb - bb) * w;
          L += (L0 + (L - L0) * 0.25 - L) * w;
        }
      }
      L = clamp(L, 0, 100);
      // near pure black and white there is no room for colour: ease the shift out there
      var fade = ss(2, 20, Math.min(L, L0 + 8)) * (1 - ss(94, 100, L));
      a = a0 + (a - a0) * fade; bb = b0 + (bb - b0) * fade;
      lab2rgbSafe(L, a, bb, out);
    };
  }

  // Match a frame to a reference picture.
  // opts.contrast: match the lightness curve too (default true); opts.protect: skin protection 0..1
  function makeTransform(src, ref, opts) {
    opts = opts || {};
    var contrast = opts.contrast !== false;
    var kL = clamp(ref.sd[0] / Math.max(src.sd[0], 2), 0.5, 2);
    var kA = clamp(ref.sd[1] / Math.max(src.sd[1], 2), 0.55, 1.7);
    var kB = clamp(ref.sd[2] / Math.max(src.sd[2], 2), 0.55, 1.7);
    var curve = contrast ? lightnessCurve(src, ref) : null;
    var Lmap = curve ? function (L) {
      var x = clamp(L, 0, 100) / 100 * (BINS - 1), i0 = Math.floor(x), t = x - i0, i1 = Math.min(BINS - 1, i0 + 1);
      return curve[i0] * (1 - t) + curve[i1] * t;
    } : function (L) { return (L - src.mean[0]) * kL + ref.mean[0]; };
    return core({ Lmap: safeL(Lmap), sub: src.zone, add: ref.zone, kA: kA, kB: kB, protect: opts.protect });
  }
  // A grade changes mood, not exposure: brightness moves at most ~14 points (soft limit), and
  // brightening eases off towards white so highlights keep their detail instead of clipping.
  function safeL(Lmap) {
    return function (L) {
      var d = Lmap(L) - L;
      d = 14 * Math.tanh(d / 14);
      if (d > 0) d *= 1 - 0.75 * ss(70, 100, L);
      return L + d;
    };
  }

  /* ---------- starter looks (the studio's own) ---------- */
  // dL: brightness, kL: contrast, lift: raised blacks, sat: colour amount, neutral: how much of the
  // frame's own cast is removed first, tint: [shadows, mids, highlights] as Lab a/b.
  var LOOKS = [
    { id: 'dome-night', name: 'Dome Night', dL: -4, kL: 1.15, lift: 3, sat: 0.85, neutral: 0.7, tint: [[-7, -11], [-2, -4], [3, 12]] },
    { id: 'harmattan-gold', name: 'Harmattan Gold', dL: 3, kL: 0.85, lift: 7, sat: 0.95, neutral: 0.6, tint: [[4, 9], [5, 14], [3, 17]] },
    { id: 'accra-teal', name: 'Accra Teal', dL: 0, kL: 1.12, lift: 2, sat: 1.05, neutral: 0.8, tint: [[-10, -12], [1, 5], [5, 19]] },
    { id: 'kente-pop', name: 'Kente Pop', dL: 1, kL: 1.2, lift: 0, sat: 1.35, neutral: 0.5, tint: [[0, 0], [1, 2], [1, 3]] },
    { id: 'lagoon-cool', name: 'Lagoon Cool', dL: 2, kL: 0.95, lift: 4, sat: 0.9, neutral: 0.8, tint: [[-4, -12], [-3, -8], [-1, -4]] },
    { id: 'ash-mono', name: 'Ash Mono', dL: 0, kL: 1.2, lift: 4, sat: 0.06, neutral: 1, tint: [[0, -2], [2, 5], [2, 6]] }
  ];
  function makeLookTransform(src, look, opts) {
    opts = opts || {};
    var m = src.mean[0], n = look.neutral;
    var Lmap = function (L) {
      var v = (L - m) * look.kL + m + look.dL;
      v = look.lift + v * (100 - look.lift) / 100;
      return L + (v - L) * ss(0, 5, L);
    };
    var sub = src.zone.map(function (z) { return [clamp(z[0], -12, 12) * n, clamp(z[1], -12, 12) * n]; });
    return core({ Lmap: Lmap, sub: sub, add: look.tint, kA: look.sat, kB: look.sat, protect: opts.protect });
  }

  /* ---------- palette ---------- */
  // The k main colours of a picture (k-means in Lab on the stats sample), darkest first.
  function palette(st, k) {
    k = k || 5; var s = st.sample, n = s.length / 3; if (n < k) return [];
    var cen = [[s[0], s[1], s[2]]], i, j, c;
    while (cen.length < k) { // farthest-point start: picks distinct colours
      var best = -1, bi = 0;
      for (i = 0; i < n; i++) {
        var dmin = 1e9;
        for (c = 0; c < cen.length; c++) { var dl = s[i * 3] - cen[c][0], da = s[i * 3 + 1] - cen[c][1], db = s[i * 3 + 2] - cen[c][2], d = dl * dl * 0.5 + da * da + db * db; if (d < dmin) dmin = d; }
        if (dmin > best) { best = dmin; bi = i; }
      }
      cen.push([s[bi * 3], s[bi * 3 + 1], s[bi * 3 + 2]]);
    }
    var asg = new Int32Array(n), cnt;
    for (var it = 0; it < 12; it++) {
      var acc = cen.map(function () { return [0, 0, 0, 0]; });
      for (i = 0; i < n; i++) {
        var bd = 1e9, bc = 0;
        for (c = 0; c < k; c++) { var e0 = s[i * 3] - cen[c][0], e1 = s[i * 3 + 1] - cen[c][1], e2 = s[i * 3 + 2] - cen[c][2], dd = e0 * e0 * 0.5 + e1 * e1 + e2 * e2; if (dd < bd) { bd = dd; bc = c; } }
        asg[i] = bc; acc[bc][0] += s[i * 3]; acc[bc][1] += s[i * 3 + 1]; acc[bc][2] += s[i * 3 + 2]; acc[bc][3]++;
      }
      for (c = 0; c < k; c++) if (acc[c][3]) cen[c] = [acc[c][0] / acc[c][3], acc[c][1] / acc[c][3], acc[c][2] / acc[c][3]];
      cnt = acc.map(function (x) { return x[3]; });
    }
    var rgb = [0, 0, 0], out = [];
    for (c = 0; c < k; c++) {
      lab2rgb(cen[c][0], cen[c][1], cen[c][2], rgb);
      var hex = '#' + rgb.map(function (v) { return ('0' + Math.round(v * 255).toString(16)).slice(-2); }).join('').toUpperCase();
      out.push({ hex: hex, L: cen[c][0], share: cnt[c] / n });
    }
    return out.sort(function (x, y) { return x.L - y.L; });
  }

  /* ---------- the LUT ---------- */
  // Float32Array of N*N*N*3, red changing fastest (the .cube order).
  // strength 0..1 is baked in: 0 is a do-nothing LUT, 1 is the full match.
  function buildLUT(transform, strength, N) {
    N = N || 33; strength = strength == null ? 1 : strength;
    var lut = new Float32Array(N * N * N * 3), o = [0, 0, 0], m = N - 1, p = 0;
    for (var b = 0; b < N; b++) for (var g = 0; g < N; g++) for (var r = 0; r < N; r++) {
      var R = r / m, G = g / m, B = b / m;
      transform(R, G, B, o);
      lut[p++] = clamp(R + (o[0] - R) * strength, 0, 1);
      lut[p++] = clamp(G + (o[1] - G) * strength, 0, 1);
      lut[p++] = clamp(B + (o[2] - B) * strength, 0, 1);
    }
    return lut;
  }

  function toCube(lut, N, title) {
    N = N || 33;
    var lines = ['# Made with Demarsive Colour Match, demarsivemedia.com/color-match',
      'TITLE "' + String(title || 'Demarsive Colour Match').replace(/"/g, '') + '"',
      'LUT_3D_SIZE ' + N, 'DOMAIN_MIN 0.0 0.0 0.0', 'DOMAIN_MAX 1.0 1.0 1.0', ''];
    for (var i = 0; i < lut.length; i += 3) lines.push(lut[i].toFixed(6) + ' ' + lut[i + 1].toFixed(6) + ' ' + lut[i + 2].toFixed(6));
    return lines.join('\n') + '\n';
  }

  // Run RGBA bytes through a LUT (trilinear). dst may equal nothing; returns dst.
  function applyLUT(lut, N, src, dst) {
    var m = N - 1, N2 = N * N;
    for (var p = 0; p < src.length; p += 4) {
      var fr = src[p] / 255 * m, fg = src[p + 1] / 255 * m, fb = src[p + 2] / 255 * m;
      var r0 = fr | 0, g0 = fg | 0, b0 = fb | 0;
      var r1 = r0 < m ? r0 + 1 : r0, g1 = g0 < m ? g0 + 1 : g0, b1 = b0 < m ? b0 + 1 : b0;
      var tr = fr - r0, tg = fg - g0, tb = fb - b0;
      var i000 = (b0 * N2 + g0 * N + r0) * 3, i100 = (b0 * N2 + g0 * N + r1) * 3;
      var i010 = (b0 * N2 + g1 * N + r0) * 3, i110 = (b0 * N2 + g1 * N + r1) * 3;
      var i001 = (b1 * N2 + g0 * N + r0) * 3, i101 = (b1 * N2 + g0 * N + r1) * 3;
      var i011 = (b1 * N2 + g1 * N + r0) * 3, i111 = (b1 * N2 + g1 * N + r1) * 3;
      for (var c = 0; c < 3; c++) {
        var c00 = lut[i000 + c] * (1 - tr) + lut[i100 + c] * tr;
        var c10 = lut[i010 + c] * (1 - tr) + lut[i110 + c] * tr;
        var c01 = lut[i001 + c] * (1 - tr) + lut[i101 + c] * tr;
        var c11 = lut[i011 + c] * (1 - tr) + lut[i111 + c] * tr;
        var c0 = c00 * (1 - tg) + c10 * tg, c1 = c01 * (1 - tg) + c11 * tg;
        dst[p + c] = (c0 * (1 - tb) + c1 * tb) * 255 + 0.5;
      }
      dst[p + 3] = src[p + 3];
    }
    return dst;
  }

  // Mix the original with the full match: out = orig + s * (full - orig)
  function blend(orig, full, s, dst) {
    for (var p = 0; p < orig.length; p += 4) {
      dst[p] = orig[p] + (full[p] - orig[p]) * s;
      dst[p + 1] = orig[p + 1] + (full[p + 1] - orig[p + 1]) * s;
      dst[p + 2] = orig[p + 2] + (full[p + 2] - orig[p + 2]) * s;
      dst[p + 3] = orig[p + 3];
    }
    return dst;
  }

  var API = { stats: stats, makeTransform: makeTransform, makeLookTransform: makeLookTransform, LOOKS: LOOKS, palette: palette, skinWeight: skinWeight, buildLUT: buildLUT, toCube: toCube, applyLUT: applyLUT, blend: blend, rgb2lab: rgb2lab, lab2rgb: lab2rgb };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else root.ColorMatch = API;
})(typeof window !== 'undefined' ? window : this);
