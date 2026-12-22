const { ipcRenderer } = require('electron');

// Compact NotchContour, with the AppKit y-axis flipped for SVG.
function contour(w, h) {
  const lip = Math.min(5, w / 4, h / 4);
  const r = Math.min(13, (w - 2 * lip) / 2, h - lip);
  const right = w - lip;
  const k = 0.55228475;
  const corner = r * (1 - k);
  return [
    `M0 0 H${w}`,
    `C${w - k * lip} 0 ${right} ${lip * (1 - k)} ${right} ${lip}`,
    `V${h - r} C${right} ${h - corner} ${right - corner} ${h} ${right - r} ${h}`,
    `H${lip + r} C${lip + corner} ${h} ${lip} ${h - corner} ${lip} ${h - r}`,
    `V${lip} C${lip} ${lip * (1 - k)} ${k * lip} 0 0 0 Z`,
  ].join(' ');
}

// WaveformMotion uses a linear noise floor and a perceptual speech envelope.
// The compact view draws slots 2 through 6 of its nine-slot waveform.
class WaveformMotion {
  ambient = [];
  history = [];
  noiseFloor = 0;
  level = 0;
  displayed = Array(9).fill(0);

  accept(peak, time) {
    const amplitude = peak ** (1 / 0.7);
    const elapsed = time - (this.sampleTime ?? time);
    if (elapsed > 0.5) this.ambient.length = 0;
    this.sampleTime = time;
    this.ambient.push({ time, amplitude });
    while (time - this.ambient[0].time > 2) this.ambient.shift();
    const sorted = this.ambient.map(s => s.amplitude).sort((a, b) => a - b);
    const low = sorted[Math.floor((sorted.length - 1) / 5)];
    const high = sorted[Math.floor((sorted.length - 1) * 4 / 5)];
    const dt = Math.min(elapsed, 0.25);
    if (low < this.noiseFloor) {
      this.noiseFloor += (low - this.noiseFloor) * (1 - Math.exp(-dt / 0.12));
    } else if (time - this.ambient[0].time >= 1.2 &&
        (high - low <= Math.max(0.015, low * 0.25) || (low < 0.2 && high - low <= low * 0.8))) {
      this.noiseFloor += (low - this.noiseFloor) * (1 - Math.exp(-dt / 0.35));
    }
    const residual = (Math.max(0, amplitude - this.noiseFloor * 1.37) / Math.max(0.05, 1 - this.noiseFloor)) ** 0.7;
    this.gate = residual >= (this.gate ? 0.08 : 0.12);
    this.level = this.gate ? Math.min(1, (Math.max(0, residual - 0.04) / 0.96) ** 0.65 * 1.1) : 0;
  }

  levelAt(time) {
    if (time < this.history[0].time) return 0;
    for (let i = 1; i < this.history.length; i++) {
      const right = this.history[i];
      if (right.time < time) continue;
      const left = this.history[i - 1];
      const mix = right.time > left.time ? (time - left.time) / (right.time - left.time) : 1;
      return left.level + (right.level - left.level) * mix;
    }
    return this.level;
  }

  advance(now, reduced) {
    if (now - this.sampleTime >= 0.25) {
      this.level = 0;
      this.gate = false;
    }
    const elapsed = Math.max(0, Math.min(64, (now - (this.lastFrame ?? now - 0.016)) * 1000));
    this.lastFrame = now;
    if (reduced) this.history.length = 0;
    else this.history.push({ time: now, level: this.level });
    while (this.history.length > 2 && this.history[1].time < now - 0.324) this.history.shift();
    for (let i = 2; i <= 6; i++) {
      const position = i / 4 - 1;
      const shape = 0.42 + 0.58 * Math.sqrt(1 - position * position);
      if (reduced) {
        this.displayed[i] = this.level * shape;
        continue;
      }
      const time = now - i * 0.260 / 8;
      const envelope = Math.max(this.level, this.levelAt(time));
      const variation = 0.5 + 0.35 * Math.sin(time * 12 - i * 0.85) + 0.15 * Math.sin(time * 19 - i * 1.7);
      const target = envelope * (0.08 + 0.92 * Math.max(0, variation) ** 1.7) * shape;
      const previous = this.displayed[i];
      this.displayed[i] = target > previous ? target : previous + (target - previous) * (1 - Math.exp(-elapsed / 80));
      if (!target && this.displayed[i] < 0.01) this.displayed[i] = 0;
    }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  const motion = new WaveformMotion();
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const group = document.querySelector('g');
  const bars = [2, 3, 4, 5, 6].map(index => {
    const bar = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    bar.setAttribute('x', 11 + index * 5);
    bar.setAttribute('width', 3);
    bar.setAttribute('rx', 1.5);
    group.appendChild(bar);
    return bar;
  });
  const lastHeights = [];
  function draw() {
    const h = window.innerHeight;
    bars.forEach((bar, i) => {
      const raw = 3 + motion.displayed[i + 2] * (Math.min(24, h - 2) - 3);
      const height = Math.round(raw * 2) / 2;
      if (lastHeights[i] === height) return;
      lastHeights[i] = height;
      bar.setAttribute('height', height);
      bar.setAttribute('y', (h - height) / 2);
    });
  }
  function resize() {
    lastHeights.length = 0;
    document.querySelector('path').setAttribute('d', contour(window.innerWidth, window.innerHeight));
    draw();
  }
  window.addEventListener('resize', resize);
  resize();

  // The recorder supplies 25 samples/s. Avoid repainting at ProMotion's
  // refresh rate and stop all frame work when the meter settles.
  let scheduled = false;
  let lastDraw = -Infinity;
  function frame(now) {
    if (now - lastDraw < 38) {
      requestAnimationFrame(frame);
      return;
    }
    lastDraw = now;
    motion.advance(now / 1000, reduced.matches);
    draw();
    scheduled = motion.level > 0 || motion.displayed.some(Boolean);
    if (scheduled) setTimeout(() => requestAnimationFrame(frame), 30);
  }
  const normalized = value => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
  ipcRenderer.on('capture:levels', (_, mic, system) => {
    motion.accept(Math.max(normalized(mic), normalized(system)), performance.now() / 1000);
    if (!scheduled && motion.level) {
      scheduled = true;
      requestAnimationFrame(frame);
    }
  });
});
