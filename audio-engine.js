/* Vocal Pitch offline PSOLA-style correction engine.
   This first implementation is intended for monophonic, voiced vocal material. */
window.VocalPitchEngine = (() => {
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const midiToHz = m => 440 * Math.pow(2, (m - 69) / 12);

  function interp(frames, index) {
    if (!frames.length) return 0;
    const i = clamp(Math.floor(index), 0, frames.length - 1);
    const j = Math.min(frames.length - 1, i + 1);
    const f = clamp(index - i, 0, 1);
    const a = frames[i] || 0, b = frames[j] || a;
    return a > 0 && b > 0 ? a + (b - a) * f : (a || b);
  }

  function nearestNote(t, notes, bpm, detected) {
    const beat = t * bpm / 60;
    let chosen = null;
    for (const n of notes) {
      if (beat >= n.start && beat <= n.start + n.len) {
        if (!chosen || (!n.auto && chosen.auto)) chosen = n;
      }
    }
    return chosen ? chosen.midi : Math.round(detected);
  }

  function makeTargetFrames(pitch, notes, bpm, strength, flat, globalFlatMidi = null) {
    const out = new Float32Array(pitch.midi.length);
    const baselines = new Map();
    for (const n of notes) {
      if (Number.isFinite(n.det)) { baselines.set(n.id, n.det); continue; }
      const values = [];
      for (let i = 0; i < pitch.midi.length; i++) {
        const t = pitch.off + i * pitch.hop, beat = t * bpm / 60;
        if (beat >= n.start && beat <= n.start + n.len && pitch.midi[i] > 0) values.push(pitch.midi[i]);
      }
      values.sort((a, b) => a - b);
      baselines.set(n.id, values.length ? values[values.length >> 1] : n.midi);
    }
    for (let i = 0; i < out.length; i++) {
      const original = pitch.midi[i];
      if (!(original > 0)) continue;
      if (Number.isFinite(globalFlatMidi)) {
        out[i] = globalFlatMidi;
        continue;
      }
      const t = pitch.off + i * pitch.hop;
      const beat = t * bpm / 60;
      let chosen = null;
      for (const n of notes) {
        if (beat >= n.start && beat <= n.start + n.len) {
          if (!chosen || (!n.auto && chosen.auto)) chosen = n;
        }
      }
      const target = chosen ? chosen.midi : Math.round(original);
      const baseline = chosen ? (baselines.get(chosen.id) ?? target) : Math.round(original);
      // Strength moves the note's center; Flat independently suppresses movement around that center.
      out[i] = baseline + strength * (target - baseline) + (1 - flat) * (original - baseline);
    }
    return out;
  }

  function phaseMarks(freqFrames, hop, offset, sr, duration) {
    const marks = [];
    let phase = 0;
    const frameCount = freqFrames.length;
    const step = Math.max(1, Math.round(hop * sr));
    let previous = 0;
    for (let i = 0; i < frameCount; i++) {
      const f = freqFrames[i];
      if (!(f > 0)) { phase = 0; previous = 0; continue; }
      const cycles = (previous > 0 ? (previous + f) * 0.5 : f) * hop;
      const before = phase;
      phase += cycles;
      let k0 = Math.floor(before) + 1;
      const k1 = Math.floor(phase);
      for (let k = k0; k <= k1; k++) {
        const frac = cycles > 0 ? (k - before) / cycles : 0;
        const sec = offset + (i + frac) * hop;
        const sample = Math.round(sec * sr);
        if (sample >= 0 && sample < duration * sr) marks.push(sample);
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
    const sr = buffer.sampleRate, length = buffer.length;
    const strength = clamp(strengthPct / 100, 0, 1);
    const flat = clamp(flatPct / 100, 0, 1);
    const targetMidi = makeTargetFrames(pitch, notes, bpm, strength, flat, globalFlatMidi);
    const sourceHz = new Float32Array(pitch.midi.length);
    const targetHz = new Float32Array(pitch.midi.length);
    for (let i = 0; i < sourceHz.length; i++) {
      if (pitch.midi[i] > 0) sourceHz[i] = midiToHz(pitch.midi[i]);
      if (targetMidi[i] > 0) targetHz[i] = midiToHz(targetMidi[i]);
    }
    const sourceMarks = phaseMarks(sourceHz, pitch.hop, pitch.off, sr, buffer.duration);
    const targetMarks = phaseMarks(targetHz, pitch.hop, pitch.off, sr, buffer.duration);
    const out = Array.from({length: buffer.numberOfChannels}, () => new Float32Array(length));
    const weight = new Float32Array(length);
    let cursor = 0;
    for (const outCenter of targetMarks) {
      const frame = (outCenter / sr - pitch.off) / pitch.hop;
      const f0 = interp(sourceHz, frame), ft = interp(targetHz, frame);
      if (!(f0 > 0 && ft > 0)) continue;
      const [srcCenter, nextCursor] = nearestMark(sourceMarks, outCenter, cursor);
      cursor = nextCursor;
      const half = clamp(Math.round(sr / f0), 24, 1024);
      const start = Math.max(0, -Math.min(srcCenter - half, outCenter - half));
      const end = Math.min(half, length - 1 - outCenter, length - 1 - srcCenter);
      for (let d = -half + start; d <= end; d++) {
        const src = srcCenter + d, dst = outCenter + d;
        if (src < 0 || src >= length || dst < 0 || dst >= length) continue;
        const w = 0.5 + 0.5 * Math.cos(Math.PI * d / (half + 1));
        weight[dst] += w;
        for (let ch = 0; ch < out.length; ch++) out[ch][dst] += buffer.getChannelData(ch)[src] * w;
      }
    }
    // Preserve unvoiced consonants and normalize overlap-add regions.
    for (let i = 0; i < length; i++) {
      const frame = (i / sr - pitch.off) / pitch.hop;
      const voiced = interp(sourceHz, frame) > 0 && interp(targetHz, frame) > 0;
      if (weight[i] > 1e-5) {
        for (let ch = 0; ch < out.length; ch++) out[ch][i] /= weight[i];
      } else if (voiced) {
        for (let ch = 0; ch < out.length; ch++) out[ch][i] = buffer.getChannelData(ch)[i];
      } else {
        for (let ch = 0; ch < out.length; ch++) out[ch][i] = buffer.getChannelData(ch)[i];
      }
    }
    return out;
  }

  return { render, makeTargetFrames };
})();
