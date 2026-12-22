(function (global) {
  const MUSICAL_KEYS = [
    "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B",
    "Cm", "C#m", "Dm", "D#m", "Em", "Fm", "F#m", "Gm", "G#m", "Am", "A#m", "Bm"
  ];

  function pickRandomKey() {
    return MUSICAL_KEYS[Math.floor(Math.random() * MUSICAL_KEYS.length)];
  }

  async function detectBpmFromAudio(file, genre) {
    if (!file) throw new Error("Select a preview audio file first.");
    const AudioContextClass = global.AudioContext || global.webkitAudioContext;
    if (!AudioContextClass) throw new Error("Audio BPM detection is not supported by this browser.");

    const context = new AudioContextClass();
    try {
      const buffer = await file.arrayBuffer();
      const audioBuffer = await context.decodeAudioData(buffer.slice(0));
      const channel = audioBuffer.getChannelData(0);
      const sampleRate = audioBuffer.sampleRate;
      const hop = 1024;
      const windowSize = 2048;
      const energies = [];

      for (let start = 0; start + windowSize < channel.length; start += hop) {
        let energy = 0;
        for (let i = start; i < start + windowSize; i += 2) {
          energy += channel[i] * channel[i];
        }
        energies.push(energy);
      }
      if (energies.length < 20) throw new Error("Preview is too short for BPM detection.");

      const onset = [];
      let previous = energies[0];
      for (let i = 1; i < energies.length; i++) {
        onset.push(Math.max(0, energies[i] - previous * 0.86));
        previous = energies[i];
      }

      let bestTempo = 120;
      let bestScore = -1;
      const framesPerSecond = sampleRate / hop;
      for (let bpm = 60; bpm <= 180; bpm++) {
        const interval = framesPerSecond * 60 / bpm;
        let score = 0;
        for (let i = Math.round(interval); i < onset.length; i++) {
          score += onset[i] * 0.6 + onset[i - Math.round(interval)] * 0.4;
        }
        if (score > bestScore) {
          bestScore = score;
          bestTempo = bpm;
        }
      }

      if (/afrobeats|amapiano/i.test(String(genre || "")) && bestTempo < 90) bestTempo *= 2;
      if (bestTempo < 70) bestTempo *= 2;
      if (bestTempo > 180) bestTempo /= 2;
      return Math.round(bestTempo);
    } finally {
      await context.close();
    }
  }

  global.UploadStudioPro = { MUSICAL_KEYS, pickRandomKey, detectBpmFromAudio };
})(window);
