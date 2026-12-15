// Tahap 3a+3b: deteksi pitch (YIN) + blok nada otomatis di atas piano roll
const $ = id => document.getElementById(id);
const bpmEl = $('bpm'), playBtn = $('play'), stopBtn = $('stop'), delBtn = $('del');
const wave = $('wave'), roll = $('roll'), playhead = $('playhead'), posEl = $('pos'), tl = $('tl');

const ROW = 22, WAVE_H = 70, MIN = 36, MAX = 84, SNAP = 0.25, MAXW = 8000;
const NAMES = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
const BLACK = [1,3,6,8,10];

let ctx = null, buffer = null, source = null;
let startedAt = 0, endT = 0, raf = 0, playing = false;
let pitch = null, lastBpm = 120, worker = null;
let ppb = 80, notes = [], sel = null, nextId = 1, drag = null;
let globalFlatMidi = null;
let correctedBuffer = null, renderVersion = 0;

const getBpm = () => Math.min(240, Math.max(40, Number(bpmEl.value) || 120));
const beatSec = () => 60 / getBpm();
const snap = b => Math.round(b / SNAP) * SNAP;

function ensureCtx() {
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state === 'suspended') ctx.resume();
}

function buildKeys() {
  const k = $('keys');
  k.innerHTML = '<div class="sp0" style="height:' + WAVE_H + 'px"></div>';
  for (let m = MAX; m >= MIN; m--) {
    const d = document.createElement('div');
    d.className = 'k' + (m % 12 === 0 ? ' c' : '');
    d.style.height = ROW + 'px';
    d.textContent = NAMES[m % 12] + (Math.floor(m / 12) - 1);
    k.appendChild(d);
  }
}

function totalWidth() {
  const beats = Math.max(8, Math.ceil(buffer.duration / beatSec()) + 2);
  return beats * ppb;
}

function layout() {
  if (!buffer) return;
  while (totalWidth() > MAXW && ppb > 30) ppb *= 0.9;
  const W = Math.round(totalWidth());
  wave.width = roll.width = W;
  wave.height = WAVE_H;
  roll.height = (MAX - MIN + 1) * ROW;
  drawWave(W);
  drawRoll(W);
}

function drawGrid(g, W, H) {
  const beats = W / ppb;
  for (let b = 0; b <= beats; b++) {
    const x = Math.round(b * ppb) + .5;
    g.strokeStyle = b % 4 === 0 ? '#46505e' : '#2a313a';
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
    if (ppb >= 60) {
      g.strokeStyle = '#22272e';
      for (let s = 1; s < 4; s++) {
        const xs = Math.round((b + s / 4) * ppb) + .5;
        g.beginPath(); g.moveTo(xs, 0); g.lineTo(xs, H); g.stroke();
      }
    }
  }
}

function drawWave(W) {
  const g = wave.getContext('2d');
  g.clearRect(0, 0, W, WAVE_H);
  drawGrid(g, W, WAVE_H);
  const d = buffer.getChannelData(0);
  const wavW = buffer.duration * ppb / beatSec();
  const spp = d.length / wavW;
  g.fillStyle = '#5ad1c4';
  for (let x = 0; x < wavW; x++) {
    let min = 1, max = -1;
    const i0 = Math.floor(x * spp), i1 = Math.min(d.length, Math.floor((x + 1) * spp));
    const stp = Math.max(1, Math.floor((i1 - i0) / 20));
    for (let i = i0; i < i1; i += stp) {
      const v = d[i]; if (v < min) min = v; if (v > max) max = v;
    }
    if (min > max) continue;
    g.fillRect(x, (1 + min) * WAVE_H / 2, 1, Math.max(1, (max - min) * WAVE_H / 2));
  }
}

function drawRoll(W) {
  W = W || roll.width;
  const H = roll.height, g = roll.getContext('2d');
  g.clearRect(0, 0, W, H);
  for (let m = MAX; m >= MIN; m--) {
    const y = (MAX - m) * ROW;
    g.fillStyle = BLACK.includes(m % 12) ? '#191c21' : '#20252b';
    g.fillRect(0, y, W, ROW);
    g.fillStyle = m % 12 === 0 ? '#3a4350' : '#14161a';
    g.fillRect(0, y + ROW - 1, W, 1);
  }
  drawGrid(g, W, H);
  for (const n of notes) {
    const x = n.start * ppb, y = (MAX - n.midi) * ROW, w = n.len * ppb;
    g.fillStyle = n.auto ? '#3f7ae0' : '#8b7cff';
    g.fillRect(x, y + 1, w - 1, ROW - 2);
    if (!n.auto) { g.fillStyle = '#b8afff'; g.fillRect(x + w - 5, y + 1, 4, ROW - 2); }
    if (n === sel) { g.strokeStyle = '#ffb454'; g.lineWidth = 2; g.strokeRect(x + 1, y + 2, w - 3, ROW - 4); g.lineWidth = 1; }
  }
  drawCurve(g);
}

function drawCurve(g) {
  if (!pitch) return;
  const bs = beatSec(), m = pitch.correctedMidi || pitch.midi;
  g.strokeStyle = '#ffd166'; g.lineWidth = 1.5; g.beginPath();
  let pen = false;
  for (let i = 0; i < m.length; i++) {
    if (m[i] <= 0) { pen = false; continue; }
    const x = (pitch.off + i * pitch.hop) / bs * ppb, y = (MAX - m[i] + 0.5) * ROW;
    if (pen) g.lineTo(x, y); else g.moveTo(x, y);
    pen = true;
  }
  g.stroke(); g.lineWidth = 1;
}

// Pecah kurva pitch jadi blok nada (ala Newtone)
function segment(p) {
  const out = [], bs = beatSec(), m = p.midi;
  let cur = null, gap = 0;
  const close = c => {
    if (c.e - c.s + 1 < 6) return;
    const v = c.v.slice().sort((a, b) => a - b), det = v[v.length >> 1];
    const t0 = p.off + c.s * p.hop, t1 = p.off + (c.e + 1) * p.hop;
    out.push({ id: nextId++, auto: true, det, midi: Math.min(MAX, Math.max(MIN, Math.round(det))),
      start: t0 / bs, len: Math.max(SNAP, (t1 - t0) / bs) });
  };
  for (let i = 0; i < m.length; i++) {
    if (m[i] > 0) {
      if (cur) {
        const r = cur.v.slice(-8), ref = r.reduce((a, b) => a + b, 0) / r.length;
        if (Math.abs(m[i] - ref) > 0.8) { close(cur); cur = null; }
      }
      if (!cur) cur = { s: i, e: i, v: [m[i]] }; else { cur.e = i; cur.v.push(m[i]); }
      gap = 0;
    } else if (cur && ++gap > 3) { close(cur); cur = null; }
  }
  if (cur) close(cur);
  return out;
}

function analyze() {
  const info = $('fdur'), dur = buffer.duration.toFixed(1) + ' detik';
  if (worker) worker.terminate();
  const n = buffer.length, ch = buffer.numberOfChannels, x = new Float32Array(n);
  for (let c = 0; c < ch; c++) { const d = buffer.getChannelData(c); for (let i = 0; i < n; i++) x[i] += d[i] / ch; }
  info.textContent = dur + ' · analisis pitch...';
  worker = new Worker('pitch.js');
  worker.onmessage = e => {
    pitch = e.data;
    notes = notes.filter(n => !n.auto).concat(segment(pitch));
    correctedBuffer = null;
    $('exportBtn').disabled = true;
    info.textContent = dur + ' · ' + notes.filter(n => n.auto).length + ' nada';
    updateCorrectedCurve();
    drawRoll();
  };
  worker.onerror = () => { info.textContent = dur + ' · analisis gagal'; };
  worker.postMessage({ x, sr: buffer.sampleRate }, [x.buffer]);
}

function pt(e) {
  const r = roll.getBoundingClientRect();
  const x = e.clientX - r.left, y = e.clientY - r.top;
  return { x, beat: x / ppb, midi: Math.min(MAX, Math.max(MIN, MAX - Math.floor(y / ROW))) };
}

roll.addEventListener('pointerdown', e => {
  if (!buffer) return;
  const p = pt(e);
  const n = [...notes].reverse().find(n =>
    p.beat >= n.start && p.beat <= n.start + n.len && p.midi === n.midi
  );
  if (!n) return; // Hanya blok vokal terdeteksi yang bisa diedit; tidak membuat nada baru.
  const edge = p.x > (n.start + n.len) * ppb - Math.min(18, n.len * ppb / 2);
  drag = { n, type: edge ? 'resize' : 'move', dx: p.beat - n.start };
  // Setelah perataan global, blok sudah disamakan ke nada target.
  // Interaksi manual berikutnya kembali ke mode koreksi per-blok.
  if (globalFlatMidi !== null) globalFlatMidi = null;
  sel = n; delBtn.disabled = false;
  roll.setPointerCapture(e.pointerId);
  invalidateRender();
  drawRoll();
});

roll.addEventListener('pointermove', e => {
  if (!drag) return;
  const p = pt(e), n = drag.n;
  if (drag.type === 'move') {
    n.start = Math.max(0, snap(p.beat - drag.dx));
    if (p.midi !== n.midi) n.midi = p.midi;
  } else {
    n.len = Math.max(SNAP, snap(p.beat - n.start));
  }
  invalidateRender();
  drawRoll();
});

const endDrag = () => { drag = null; };
roll.addEventListener('pointerup', endDrag);
roll.addEventListener('pointercancel', endDrag);

delBtn.addEventListener('click', () => {
  if (!sel) return;
  notes = notes.filter(n => n !== sel);
  sel = null; delBtn.disabled = true;
  invalidateRender(); drawRoll();
});

$('zi').addEventListener('click', () => { ppb = Math.min(200, ppb * 1.25); layout(); });
$('zo').addEventListener('click', () => { ppb = Math.max(30, ppb / 1.25); layout(); });

async function loadFile(file) {
  if (!file) return;
  stop();
  ensureCtx();
  try {
    buffer = await ctx.decodeAudioData(await file.arrayBuffer());
  } catch (e) {
    alert('File tidak bisa dibaca. Coba export ulang sebagai WAV dari FL Studio.');
    return;
  }
  notes = []; sel = null; globalFlatMidi = null; delBtn.disabled = true; pitch = null; correctedBuffer = null; renderVersion++; $('exportBtn').disabled = true; $('renderStatus').textContent = ''; lastBpm = getBpm();
  $('empty').hidden = true;
  $('stage').hidden = false;
  $('fname').textContent = file.name;
  $('fdur').textContent = buffer.duration.toFixed(1) + ' detik';
  playBtn.disabled = false;
  buildKeys();
  layout();
  tl.scrollTop = (MAX - 72) * ROW;
  analyze();
  showPos(0);
}

function showPos(t) {
  const bs = beatSec(), total = Math.floor(t / bs);
  posEl.textContent = (Math.floor(total / 4) + 1) + ' . ' + (total % 4 + 1);
  const x = t / bs * ppb;
  playhead.style.left = x + 'px';
  return x;
}

function tick() {
  if (!playing) return;
  const t = ctx.currentTime - startedAt;
  if (t > endT) { stop(); return; }
  const x = showPos(t);
  const keysW = 44;
  if (x > tl.scrollLeft + tl.clientWidth - keysW - 20 || x < tl.scrollLeft) tl.scrollLeft = x - 20;
  raf = requestAnimationFrame(tick);
}

function play() {
  if (!buffer) return;
  ensureCtx(); stop();
  const audio = correctedBuffer || buffer;
  startedAt = ctx.currentTime + 0.05;
  source = ctx.createBufferSource();
  source.buffer = audio;
  source.connect(ctx.destination);
  source.start(startedAt);
  endT = audio.duration;
  playing = true;
  stopBtn.disabled = false;
  tick();
}

function stop() {
  playing = false;
  cancelAnimationFrame(raf);
  if (source) { try { source.stop(); } catch (e) {} source = null; }
  stopBtn.disabled = true;
  showPos(0);
  tl.scrollLeft = 0;
}

function updateCorrectedCurve() {
  if (!pitch) return;
  const strength = Number($('amt').value) / 100;
  const flat = Number($('flat').value) / 100;
  const target = VocalPitchEngine.makeTargetFrames(pitch, notes, getBpm(), strength, flat, globalFlatMidi);
  pitch.correctedMidi = target;
  drawRoll();
}

function renderCorrection() {
  if (!buffer || !pitch) return;
  stop();
  const version = ++renderVersion;
  const status = $('renderStatus');
  status.textContent = 'Memproses audio...';
  $('renderBtn').disabled = true;
  // Yield once so the interface can display the processing state before CPU work begins.
  requestAnimationFrame(() => {
    try {
      const channels = VocalPitchEngine.render(buffer, pitch, notes, getBpm(), Number($('amt').value), Number($('flat').value), globalFlatMidi);
      if (version !== renderVersion) return;
      correctedBuffer = ctx.createBuffer(buffer.numberOfChannels, buffer.length, buffer.sampleRate);
      channels.forEach((data, i) => correctedBuffer.copyToChannel(data, i));
      updateCorrectedCurve();
      $('exportBtn').disabled = false;
      status.textContent = 'Koreksi siap diputar dan diekspor.';
    } catch (err) {
      console.error(err);
      status.textContent = 'Render gagal: ' + err.message;
    } finally {
      $('renderBtn').disabled = false;
    }
  });
}

function exportWav() {
  if (!correctedBuffer) return;
  const b = correctedBuffer, channels = b.numberOfChannels, frames = b.length;
  const bytes = 44 + frames * channels * 2;
  const ab = new ArrayBuffer(bytes), view = new DataView(ab);
  const write = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
  write(0, 'RIFF'); view.setUint32(4, bytes - 8, true); write(8, 'WAVE'); write(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, channels, true);
  view.setUint32(24, b.sampleRate, true); view.setUint32(28, b.sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true); view.setUint16(34, 16, true); write(36, 'data'); view.setUint32(40, bytes - 44, true);
  let offset = 44;
  for (let i = 0; i < frames; i++) for (let ch = 0; ch < channels; ch++) {
    const s = Math.max(-1, Math.min(1, b.getChannelData(ch)[i]));
    view.setInt16(offset, s < 0 ? s * 32768 : s * 32767, true); offset += 2;
  }
  const url = URL.createObjectURL(new Blob([ab], {type:'audio/wav'}));
  const a = document.createElement('a'); a.href = url; a.download = 'vocal-pitch-corrected.wav'; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function invalidateRender() {
  correctedBuffer = null;
  $('exportBtn').disabled = true;
  $('renderStatus').textContent = 'Perubahan belum di-render.';
  if (pitch) updateCorrectedCurve();
}

$('renderBtn').addEventListener('click', renderCorrection);
$('exportBtn').addEventListener('click', exportWav);
$('amt').addEventListener('input', invalidateRender);
$('flat').addEventListener('input', invalidateRender);
$('snapBtn').addEventListener('click', () => {
  const root = Number($('root').value), scale = $('scale').value;
  const intervals = scale === 'maj' ? [0,2,4,5,7,9,11] : scale === 'min' ? [0,2,3,5,7,8,10] : [0,1,2,3,4,5,6,7,8,9,10,11];
  for (const n of notes) {
    const candidates = [];
    for (let m = MIN; m <= MAX; m++) if (intervals.includes((m - root + 12) % 12)) candidates.push(m);
    n.midi = candidates.reduce((best, m) => Math.abs(m - n.midi) < Math.abs(best - n.midi) ? m : best, candidates[0]);
  }
  invalidateRender(); drawRoll();
});
$('resetBtn').addEventListener('click', () => {
  if (!pitch) return;
  notes = segment(pitch);
  globalFlatMidi = null;
  $('amt').value = 100; $('flat').value = 0;
  invalidateRender(); drawRoll();
});

$('file').addEventListener('change', e => loadFile(e.target.files[0]));
$('file2').addEventListener('change', e => loadFile(e.target.files[0]));
playBtn.addEventListener('click', play);
stopBtn.addEventListener('click', stop);
bpmEl.addEventListener('change', () => {
  bpmEl.value = getBpm(); stop();
  const r = getBpm() / lastBpm; lastBpm = getBpm();
  for (const n of notes) if (n.auto) { n.start *= r; n.len *= r; }
  layout();
  invalidateRender();
});

function midiName(m) {
  return NAMES[m % 12] + (Math.floor(m / 12) - 1);
}
const flatTargetEl = $('flatTarget');
for (let m = MIN; m <= MAX; m++) {
  const option = document.createElement('option');
  option.value = String(m);
  option.textContent = midiName(m);
  if (m === 48) option.selected = true; // C3
  flatTargetEl.appendChild(option);
}
$('flattenAllBtn').addEventListener('click', () => {
  if (!pitch) return;
  globalFlatMidi = Number(flatTargetEl.value);
  for (const n of notes) n.midi = globalFlatMidi;
  invalidateRender();
  $('renderStatus').textContent = 'Seluruh vokal diarahkan ke ' + midiName(globalFlatMidi) + '. Tekan Render koreksi untuk menerapkan audio.';
  drawRoll();
});
