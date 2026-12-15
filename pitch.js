// Worker: deteksi pitch (YIN) -> kurva midi per frame (0 = tidak bersuara)
self.onmessage = e => {
  const { x, sr } = e.data;
  const f = Math.max(1, Math.round(sr / 16000));
  const n = Math.floor(x.length / f), d = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < f; k++) s += x[i * f + k]; d[i] = s / f; }
  const fs = sr / f, W = Math.round(fs * 0.03), tmin = Math.floor(fs / 1000), tmax = Math.ceil(fs / 70);
  const hopS = Math.round(fs * 0.01);
  const frames = Math.max(0, Math.floor((n - W - tmax) / hopS));
  const raw = new Float32Array(frames), diff = new Float32Array(tmax + 2), cm = new Float32Array(tmax + 2);
  for (let fr = 0; fr < frames; fr++) {
    const o = fr * hopS;
    let en = 0; for (let j = 0; j < W; j++) en += d[o + j] * d[o + j];
    if (en / W < 1e-5) continue;
    for (let tau = 1; tau <= tmax; tau++) {
      let s = 0; for (let j = 0; j < W; j++) { const v = d[o + j] - d[o + j + tau]; s += v * v; }
      diff[tau] = s;
    }
    let run = 0; cm[0] = 1;
    for (let tau = 1; tau <= tmax; tau++) { run += diff[tau]; cm[tau] = run > 0 ? diff[tau] * tau / run : 1; }
    let t = -1;
    for (let tau = tmin; tau <= tmax; tau++) {
      if (cm[tau] < 0.15) { while (tau + 1 <= tmax && cm[tau + 1] < cm[tau]) tau++; t = tau; break; }
    }
    if (t < 0) continue;
    if (t > 1 && t < tmax) {
      const a = cm[t - 1], b = cm[t], c = cm[t + 1], den = a - 2 * b + c;
      if (den) t += 0.5 * (a - c) / den;
    }
    const f0 = fs / t;
    if (f0 >= 70 && f0 <= 1000) raw[fr] = 69 + 12 * Math.log2(f0 / 440);
  }
  // median 5: buang lonjakan sesaat
  const midi = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    if (raw[i] <= 0) continue;
    const w = [];
    for (let k = -2; k <= 2; k++) { const v = raw[i + k]; if (v > 0) w.push(v); }
    if (w.length < 3) continue;
    w.sort((p, q) => p - q); midi[i] = w[w.length >> 1];
  }
  self.postMessage({ midi, hop: hopS / fs, off: (W / 2) / fs }, [midi.buffer]);
};
