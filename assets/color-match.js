/* Demarsive Colour Match
   Everything runs in the visitor's browser. No uploads, no server.
   Method: statistical colour transfer in CIE Lab (mean and spread per channel),
   with an optional lightness curve matched from the two histograms for contrast.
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
  function lab2rgb(L, a, b, out) {
    var fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
    var X = finv(fx) * 0.95047, Y = finv(fy), Z = finv(fz) * 1.08883;
    out[0] = l2s(3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z);
    out[1] = l2s(-0.9692660 * X + 1.8760108 * Y + 0.0415560 * Z);
    out[2] = l2s(0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z);
  }

  /* ---------- image statistics ---------- */
  var BINS = 256;
  // data: RGBA bytes (ImageData.data). Looks at up to ~40,000 pixels.
  function stats(data) {
    var n = data.length / 4, step = Math.max(1, Math.floor(n / 40000));
    var sum = [0, 0, 0], sq = [0, 0, 0], hist = new Float64Array(BINS), cnt = 0, lab = [0, 0, 0];
    for (var i = 0; i < n; i += step) {
      var p = i * 4;
      if (data[p + 3] < 8) continue;
      rgb2lab(data[p] / 255, data[p + 1] / 255, data[p + 2] / 255, lab);
      for (var c = 0; c < 3; c++) { sum[c] += lab[c]; sq[c] += lab[c] * lab[c]; }
      var bi = Math.round(lab[0] / 100 * (BINS - 1)); bi = bi < 0 ? 0 : bi > BINS - 1 ? BINS - 1 : bi;
      hist[bi]++; cnt++;
    }
    if (!cnt) cnt = 1;
    var mean = [], sd = [];
    for (var k = 0; k < 3; k++) { mean[k] = sum[k] / cnt; sd[k] = Math.sqrt(Math.max(0, sq[k] / cnt - mean[k] * mean[k])); }
    return { mean: mean, sd: sd, hist: hist, count: cnt };
  }

  function cdf(hist) {
    var out = new Float64Array(BINS), s = 0, i;
    for (i = 0; i < BINS; i++) { s += hist[i]; out[i] = s; }
    if (s > 0) for (i = 0; i < BINS; i++) out[i] /= s;
    return out;
  }

  // Lightness curve that turns the frame's tonal spread into the reference's.
  function lightnessCurve(src, ref) {
    var cs = cdf(src.hist), cr = cdf(ref.hist), t = new Float64Array(BINS), j = 0, i;
    for (i = 0; i < BINS; i++) {
      while (j < BINS - 1 && cr[j] < cs[i] - 1e-9) j++;
      t[i] = (j + 0.5) / BINS * 100;
    }
    // smooth the staircase, then keep it rising
    var sm = new Float64Array(BINS), R = 4;
    for (i = 0; i < BINS; i++) {
      var s = 0, c = 0;
      for (var d = -R; d <= R; d++) { var k = i + d; if (k >= 0 && k < BINS) { s += t[k]; c++; } }
      sm[i] = s / c;
    }
    for (i = 1; i < BINS; i++) if (sm[i] < sm[i - 1]) sm[i] = sm[i - 1];
    return sm;
  }

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

  /* ---------- the transform ---------- */
  // opts.contrast: also match the lightness curve (default true)
  function makeTransform(srcStats, refStats, opts) {
    var contrast = !opts || opts.contrast !== false;
    var kL = clamp(refStats.sd[0] / Math.max(srcStats.sd[0], 2), 0.4, 2.5);
    var kA = clamp(refStats.sd[1] / Math.max(srcStats.sd[1], 2), 0.4, 2.5);
    var kB = clamp(refStats.sd[2] / Math.max(srcStats.sd[2], 2), 0.4, 2.5);
    var curve = contrast ? lightnessCurve(srcStats, refStats) : null;
    var lab = [0, 0, 0];
    return function (r, g, b, out) {
      rgb2lab(r, g, b, lab);
      var L = lab[0];
      if (curve) {
        var x = clamp(L, 0, 100) / 100 * (BINS - 1), i0 = Math.floor(x), t = x - i0, i1 = Math.min(BINS - 1, i0 + 1);
        L = curve[i0] * (1 - t) + curve[i1] * t;
      } else {
        L = (L - srcStats.mean[0]) * kL + refStats.mean[0];
      }
      var a = (lab[1] - srcStats.mean[1]) * kA + refStats.mean[1];
      var bb = (lab[2] - srcStats.mean[2]) * kB + refStats.mean[2];
      lab2rgb(clamp(L, 0, 100), a, bb, out);
    };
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

  var API = { stats: stats, makeTransform: makeTransform, buildLUT: buildLUT, toCube: toCube, applyLUT: applyLUT, blend: blend, rgb2lab: rgb2lab, lab2rgb: lab2rgb };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else root.ColorMatch = API;
})(typeof window !== 'undefined' ? window : this);
