/* Improved vocal pitch engine: smoothed TD-PSOLA with natural micro-variation,
   voiced-region crossfades, and overlap normalization. */
window.VocalPitchEngine = (() => {
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const midiToHz = m => 440 * Math.pow(2, (m - 69) / 12);

  function median(values) {
    if (!values.length) return 0;
    const a = values.slice().sort((x, y) => x - y);
    return a[a.length >> 1];
  }

  function smoothPitch(values, radius = 2) {
    const out = new Float32Array(values.length);
    for (let i = 0; i < values.length; i++) {
      if (!(values[i] > 0)) continue;
      const near = [];
      for (let j = Math.max(0, i - radius); j <= Math.min(values.length - 1, i + radius); j++) {
        if (values[j] > 0) near.push(values[j]);
      }
      out[i] = near.length ? median(near) : values[i];
    }
    return out;
  }

  function interp(frames, index) {
    if (!frames.length || !Number.isFinite(index)) return 0;
    const i = clamp(Math.floor(index), 0, frames.length - 1);
    const j = Math.min(frames.length - 1, i + 1);
    const f = clamp(index - i, 0, 1);
    const a = frames[i] || 0, b = frames[j] || 0;
    if (a > 0 && b > 0) return a + (b - a) * f;
    return a > 0 ? a : b;
  }

  function makeTargetFrames(pitch, notes, bpm, strengthPct, flatPct, globalFlatMidi = null) {
    const input = pitch.midi;
    const out = new Float32Array(input.length);
    const strength = clamp(strengthPct / 100, 0, 1);
    const flat = clamp(flatPct / 100, 0, 1);
    const stable = smoothPitch(input, 4);
    const baselines = new Map();

    for (const n of notes) {
      if (Number.isFinite(n.det)) { baselines.set(n.id, n.det); continue; }
      const values = [];
      for (let i = 0; i < input.length; i++) {
        const beat = (pitch.off + i * pitch.hop) * bpm / 60;
        if (beat >= n.start && beat <= n.start + n.len && input[i] > 0) values.push(input[i]);
      }
      baselines.set(n.id, values.length ? median(values) : n.midi);
    }

    for (let i = 0; i < input.length; i++) {
      const original = input[i];
      if (!(original > 0)) continue;
      const localCenter = stable[i] > 0 ? stable[i] : original;
      const micro = clamp(original - localCenter, -0.22, 0.22);
      if (Number.isFinite(globalFlatMidi)) {
        // Flatten the sung note while retaining a small amount of natural vibrato.
        const natural = micro * (1 - flat * 0.35);
        const desired = globalFlatMidi + natural;
        out[i] = original + (desired - original) * strength;
        continue;
      }
      const beat = (pitch.off + i * pitch.hop) * bpm / 60;
      let chosen = null;
      for (const n of notes) {
        if (beat >= n.start && beat <= n.start + n.len) {
          if (!chosen || (!n.auto && chosen.auto)) chosen = n;
        }
      }
      const target = chosen ? chosen.midi : Math.round(original);
      const baseline = chosen ? (baselines.get(chosen.id) ?? target) : Math.round(original);
      const correctedCenter = baseline + strength * (target - baseline);
      const residual = original - baseline;
      out[i] = correctedCenter + residual * (1 - flat * 0.85);
    }

    // Remove frame-to-frame zippering without flattening expressive movement.
    const smoothed = new Float32Array(out.length);
    for (let i = 0; i < out.length; i++) {
      if (!(out[i] > 0)) continue;
      let sum = out[i], weight = 1;
      for (let d = 1; d <= 2; d++) {
        const w = d === 1 ? 0.22 : 0.10;
        if (i - d >= 0 && out[i - d] > 0) { sum += out[i - d] * w; weight += w; }
        if (i + d < out.length && out[i + d] > 0) { sum += out[i + d] * w; weight += w; }
      }
      smoothed[i] = sum / weight;
    }
    return smoothed;
  }

  function phaseMarks(freqFrames, hop, offset, sr, length) {
    const marks = [];
    let phase = 0, previous = 0;
    for (let i = 0; i < freqFrames.length; i++) {
      const f = freqFrames[i];
      if (!(f > 0)) { phase = 0; previous = 0; continue; }
      const cycles = (previous > 0 ? (previous + f) * 0.5 : f) * hop;
      const before = phase;
      phase += cycles;
      for (let k = Math.floor(before) + 1; k <= Math.floor(phase); k++) {
        const frac = cycles > 0 ? clamp((k - before) / cycles, 0, 1) : 0;
        const sample = Math.round((offset + (i + frac) * hop) * sr);
        if (sample >= 0 && sample < length) marks.push(sample);
      }
      phase -= Math.floor(phase);
      previous = f;
    }
    return marks;
  }

  function nearestMark(marks, value, cursor) {
    while (cursor + 1 < marks.length && marks[cursor + 1] < value) cursor++;
    if (cursor + 1 >= marks.length) return [marks[cursor] ?? value, cursor];
    const a = marks[cursor] ?? value, b = marks[cursor + 1];
    return Math.abs(value - a) <= Math.abs(b - value) ? [a, cursor] : [b, cursor + 1];
  }

  function render(buffer, pitch, notes, bpm, strengthPct, flatPct, globalFlatMidi = null) {
    if (!pitch || !pitch.midi?.length) throw new Error('Data pitch belum tersedia.');
    const sr = buffer.sampleRate, length = buffer.length, channelCount = buffer.numberOfChannels;
    const targetMidi = makeTargetFrames(pitch, notes, bpm, strengthPct, flatPct, globalFlatMidi);
    const sourceHz = new Float32Array(pitch.midi.length);
    const targetHz = new Float32Array(pitch.midi.length);
    for (let i = 0; i < sourceHz.length; i++) {
      if (pitch.midi[i] > 0) sourceHz[i] = midiToHz(pitch.midi[i]);
      if (targetMidi[i] > 0) targetHz[i] = midiToHz(targetMidi[i]);
    }

    const sourceMarks = phaseMarks(sourceHz, pitch.hop, pitch.off, sr, length);
    const targetMarks = phaseMarks(targetHz, pitch.hop, pitch.off, sr, length);
    const out = Array.from({ length: channelCount }, () => new Float32Array(length));
    const weight = new Float32Array(length);
    const dry = Array.from({ length: channelCount }, (_, ch) => buffer.getChannelData(ch));
    let cursor = 0;

    for (const outCenter of targetMarks) {
      const frame = (outCenter / sr - pitch.off) / pitch.hop;
      const f0 = interp(sourceHz, frame), ft = interp(targetHz, frame);
      if (!(f0 > 0 && ft > 0)) continue;
      const [srcCenter, nextCursor] = nearestMark(sourceMarks, outCenter, cursor);
      cursor = nextCursor;
      if (srcCenter < 0 || srcCenter >= length) continue;

      const sourcePeriod = sr / f0;
      const targetPeriod = sr / ft;
      // A longer adaptive grain prevents holes when the target pitch is lower.
      const half = clamp(Math.round(Math.max(sourcePeriod, targetPeriod) * 0.92), 32, 1800);
      const left = Math.max(-half, -srcCenter, -outCenter);
      const right = Math.min(half, length - 1 - srcCenter, length - 1 - outCenter);
      for (let d = left; d <= right; d++) {
        const src = srcCenter + d, dst = outCenter + d;
        const phase = (d + half) / (2 * half);
        // Smooth Hann-like window; overlap-add normalization avoids level pumping.
        const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * phase);
        if (w <= 0) continue;
        weight[dst] += w;
        for (let ch = 0; ch < channelCount; ch++) out[ch][dst] += dry[ch][src] * w;
      }
    }

    // Blend correction in voiced regions and retain original consonants/transients.
    const voiced = new Float32Array(sourceHz.length);
    for (let i = 0; i < voiced.length; i++) voiced[i] = sourceHz[i] > 0 && targetHz[i] > 0 ? 1 : 0;
    const gate = new Float32Array(voiced.length);
    for (let i = 0; i < voiced.length; i++) {
      let sum = 0, count = 0;
      for (let j = Math.max(0, i - 2); j <= Math.min(voiced.length - 1, i + 2); j++) { sum += voiced[j]; count++; }
      gate[i] = count ? sum / count : 0;
    }

    const fadeFrames = Math.max(1, Math.round(0.025 / pitch.hop));
    for (let i = 0; i < length; i++) {
      const frame = (i / sr - pitch.off) / pitch.hop;
      const fi = clamp(Math.round(frame), 0, gate.length - 1);
      let g = gate[fi] || 0;
      // Fade the processing around voiced/unvoiced boundaries to avoid clicks.
      if (g > 0 && g < 1) g *= 0.85;
      if (weight[i] > 1e-5) {
        for (let ch = 0; ch < channelCount; ch++) {
          const corrected = out[ch][i] / weight[i];
          out[ch][i] = dry[ch][i] + (corrected - dry[ch][i]) * g;
        }
      } else {
        for (let ch = 0; ch < channelCount; ch++) out[ch][i] = dry[ch][i];
      }
    }
    return out;
  }

  return { render, makeTargetFrames };
})();
