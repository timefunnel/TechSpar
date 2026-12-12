/* global AudioWorkletProcessor, registerProcessor */
// Level calculation adapted from Meetily audio/level_monitor.rs (MIT).
// Copyright (c) 2024 Zackriya Solutions. See docs/third-party/meetily.md.
class CopilotPcmProcessor extends AudioWorkletProcessor {
  constructor({ processorOptions } = {}) {
    super();
    // The interview shares a native-rate context with playback. Integrate
    // each output sample across input frames, retaining fractional boundaries.
    this.ratio = processorOptions ? processorOptions.inputRate / processorOptions.outputRate : 1;
    if (!Number.isFinite(this.ratio) || this.ratio < 1) throw new Error('无效的音频采样率');
    this.remaining = this.ratio;
    this.sum = 0;
    this.samples = new Float32Array(1600); // 100 ms of 16 kHz output.
    this.offset = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels?.length) return true;
    for (let i = 0; i < channels[0].length; i++) {
      let sample = 0;
      for (const channel of channels) sample += channel[i] || 0;
      sample /= channels.length;
      if (this.remaining > 1) {
        this.sum += sample;
        this.remaining--;
        continue;
      }
      this.samples[this.offset++] = (this.sum + sample * this.remaining) / this.ratio;
      this.sum = sample * (1 - this.remaining);
      this.remaining += this.ratio - 1;
      if (this.offset !== this.samples.length) continue;
      const pcm = new ArrayBuffer(this.samples.length * 2);
      const view = new DataView(pcm);
      let sum = 0;
      let peak = 0;
      for (let j = 0; j < this.samples.length; j++) {
        const value = Math.max(-1, Math.min(1, this.samples[j]));
        sum += value * value;
        peak = Math.max(peak, Math.abs(value));
        view.setInt16(j * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
      }
      const rms = Math.sqrt(sum / this.samples.length);
      this.port.postMessage({ pcm, rms, peak, active: rms > 0.001 }, [pcm]);
      this.offset = 0;
    }
    return true;
  }
}

registerProcessor('copilot-pcm', CopilotPcmProcessor);
