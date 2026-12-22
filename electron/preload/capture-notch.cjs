const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  const meters = Array.from(document.querySelectorAll('div'), container => {
    const bars = Array.from({ length: 13 }, () => container.appendChild(document.createElement('i')));
    const history = bars.map(() => 0);
    return sample => {
      history.shift();
      history.push(Number.isFinite(sample) ? Math.sqrt(Math.min(1, Math.max(0, sample))) : 0);
      bars.forEach((bar, i) => { bar.style.height = (2 + Math.round(history[i] * 16)) + 'px'; });
    };
  });
  let reset;
  ipcRenderer.on('capture:levels', (_, mic, system) => {
    meters[0](mic);
    meters[1](system);
    clearTimeout(reset);
    reset = setTimeout(() => {
      for (let i = 0; i < 13; i++) meters.forEach(meter => meter(0));
    }, 450);
  });
});
