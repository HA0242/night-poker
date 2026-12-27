// 全部音效用 Web Audio 现场合成，不需要音频文件。
const Sound = (() => {
  let context = null;
  let master = null;
  let noiseBuffer = null;
  let enabled = localStorage.getItem("night-poker:sound") !== "off";

  // 手机浏览器切到后台会挂起音频，所以每次触摸都尝试恢复，而不是只在第一次。
  function unlock() {
    if (!enabled) return;
    if (!context) {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) return;
      context = new AudioContext();
      master = context.createDynamicsCompressor();
      master.connect(context.destination);
      noiseBuffer = context.createBuffer(1, context.sampleRate * 0.4, context.sampleRate);
      const data = noiseBuffer.getChannelData(0);
      for (let i = 0; i < data.length; i += 1) data[i] = Math.random() * 2 - 1;
    }
    if (context.state !== "running") context.resume();
  }

  function envelope(start, duration, volume, attack = 0.006) {
    const gain = context.createGain();
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(volume, start + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    gain.connect(master);
    return gain;
  }

  function tone(frequency, duration, delay = 0, volume = 0.12, type = "sine", slideTo = 0) {
    const start = context.currentTime + delay;
    const oscillator = context.createOscillator();
    oscillator.type = type;
    oscillator.frequency.setValueAtTime(frequency, start);
    if (slideTo) oscillator.frequency.exponentialRampToValueAtTime(slideTo, start + duration);
    oscillator.connect(envelope(start, duration, volume));
    oscillator.start(start);
    oscillator.stop(start + duration + 0.05);
  }

  function noise(duration, delay, volume, from, to = from, q = 1) {
    const start = context.currentTime + delay;
    const source = context.createBufferSource();
    source.buffer = noiseBuffer;
    const filter = context.createBiquadFilter();
    filter.type = "bandpass";
    filter.Q.value = q;
    filter.frequency.setValueAtTime(from, start);
    filter.frequency.exponentialRampToValueAtTime(to, start + duration);
    source.connect(filter);
    filter.connect(envelope(start, duration, volume, 0.012));
    source.start(start);
    source.stop(start + duration + 0.05);
  }

  const card = (delay = 0) => {
    noise(0.11, delay, 0.32, 1400, 4200, 0.8);
    tone(150, 0.05, delay + 0.07, 0.12, "sine", 90);
  };
  const chip = (delay = 0, pitch = 1) => {
    tone(2900 * pitch, 0.05, delay, 0.06, "triangle");
    tone(4350 * pitch, 0.035, delay + 0.004, 0.035);
    noise(0.025, delay, 0.12, 5200, 5200, 2);
  };

  const sounds = {
    hand: () => { [0, 0.13, 0.26, 0.39].forEach(card); },
    street: (count) => { for (let i = 0; i < (count === 3 ? 3 : 1); i += 1) card(i * 0.12); },
    check: () => { tone(170, 0.07, 0, 0.35, "sine", 95); tone(170, 0.07, 0.13, 0.3, "sine", 95); },
    call: () => { chip(0); chip(0.07, 1.08); },
    raise: () => { [1, 1.07, 0.96, 1.12].forEach((pitch, i) => chip(i * 0.06, pitch)); },
    allin: () => {
      for (let i = 0; i < 10; i += 1) chip(i * 0.042, 0.92 + (i % 4) * 0.07);
      tone(90, 0.5, 0.05, 0.3, "sine", 50);
    },
    fold: () => { noise(0.24, 0, 0.22, 2600, 500, 0.7); },
    rebuy: () => { [1, 1.05, 1.1].forEach((pitch, i) => chip(i * 0.08, pitch)); },
    extend: () => { tone(620, 0.09, 0, 0.08); tone(830, 0.12, 0.08, 0.08); },
    timeout: () => { tone(330, 0.16, 0, 0.1, "triangle"); tone(233, 0.3, 0.15, 0.1, "triangle"); },
    turn: () => { tone(660, 0.16, 0, 0.12); tone(990, 0.3, 0.1, 0.12); },
    tick: () => { tone(1150, 0.04, 0, 0.09, "square"); },
    win: () => {
      [523, 659, 784, 1047].forEach((note, i) => tone(note, 0.34, i * 0.09, 0.11, "triangle"));
      for (let i = 0; i < 6; i += 1) chip(0.38 + i * 0.05, 0.95 + (i % 3) * 0.08);
    },
    lose: () => { tone(392, 0.24, 0, 0.09, "triangle"); tone(311, 0.42, 0.18, 0.09, "triangle"); },
    tie: () => { tone(523, 0.22, 0, 0.09, "triangle"); tone(523, 0.3, 0.17, 0.09, "triangle"); },
  };

  return {
    unlock,
    play(name, value) {
      if (enabled && context?.state === "running") sounds[name]?.(value);
    },
    get enabled() { return enabled; },
    toggle() {
      enabled = !enabled;
      localStorage.setItem("night-poker:sound", enabled ? "on" : "off");
      if (enabled) unlock();
      return enabled;
    },
  };
})();
