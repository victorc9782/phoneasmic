// Runs the echo canceller on the browser's audio thread. Inputs: 0 the mic, 1 what the page plays.

import { EchoCanceller, FrequencyShifter } from './echo-canceller.js';

const FADE_SECONDS = 0.03; // turning echo reduction on or off without a click
const REPORT_SECONDS = 0.5;
// After switching on, the canceller uses what it knows but learns nothing new until the speaker's
// last unshifted sound has faded. Held notes in that sound would teach it a wrong path.
const LEARN_AFTER_SECONDS = 1.5;
// Silence before the test sound: a Bluetooth speaker may need a moment to wake up, and anything
// still on its way to the speaker has to fade. The canceller also practises here, because its
// first calls are slow, until the browser has compiled it, and could make the sound crackle.
const SETTLE_SECONDS = 1;

class EchoProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.enabled = false;
    this.amount = 0; // 0 = the plain mic, 1 = echo reduced
    this.canceller = null;
    this.recording = null;
    this.waiting = false; // for the page to find the echo in a recording
    this.shifter = new FrequencyShifter(sampleRate);
    this.learnIn = 0; // samples
    this.sinceReport = 0;
    this.closed = false;
    this.port.onmessage = ({ data }) => this[data.type](data);
  }

  // Plays the test sound instead of the mic, and records both inputs for the page to compare.
  measure({ sound, length }) {
    this.canceller = new EchoCanceller();
    this.learnIn = 0;
    this.waiting = false;
    this.recording = {
      sound,
      mic: new Float32Array(length),
      reference: new Float32Array(length),
      settling: Math.round(SETTLE_SECONDS * sampleRate),
      done: 0,
    };
  }

  // Starts reducing the echo that was found, or plays the plain mic if there was none.
  cancel({ echo }) {
    this.canceller = echo && new EchoCanceller(echo);
    this.shifter = new FrequencyShifter(sampleRate);
    this.amount = 0;
    this.sinceReport = 0;
    this.waiting = false;
  }

  close() {
    this.closed = true;
  }

  enable({ enabled }) {
    this.enabled = enabled;
    this.learnIn = LEARN_AFTER_SECONDS * sampleRate;
  }

  process([[mic], [reference]], [[output]]) {
    if (this.closed) return false;
    // An input with nothing connected has no channels.
    this.silence ??= new Float32Array(output.length);
    mic ??= this.silence;
    reference ??= this.silence;

    if (this.recording) this.record(mic, reference, output);
    else if (this.waiting) return true;
    else if (this.canceller) this.reduce(mic, reference, output);
    else output.set(mic);
    return true;
  }

  // An output that isn't written stays silent.
  record(mic, reference, output) {
    if (this.recording.settling > 0) {
      this.recording.settling -= output.length;
      this.reduce(mic, reference, output);
      output.fill(0);
      return;
    }
    const { sound, done } = this.recording;
    const room = this.recording.mic.length - done;
    this.recording.mic.set(mic.subarray(0, room), done);
    this.recording.reference.set(reference.subarray(0, room), done);
    output.set(sound.subarray(done, done + output.length));
    this.recording.done += output.length;
    if (room > output.length) return;
    const { mic: heard, reference: played } = this.recording;
    this.port.postMessage({ mic: heard, reference: played }, [heard.buffer, played.buffer]);
    this.recording = null;
    this.waiting = true;
  }

  reduce(mic, reference, output) {
    this.learnIn -= output.length;
    this.canceller.adapting = this.enabled && this.learnIn <= 0;
    this.canceller.process(mic, reference, output);
    this.shifter.process(output);
    const target = this.enabled ? 1 : 0;
    const step = 1 / (FADE_SECONDS * sampleRate);
    for (let i = 0; i < output.length; i++) {
      this.amount += Math.max(-step, Math.min(step, target - this.amount));
      output[i] = this.amount * output[i] + (1 - this.amount) * mic[i];
    }
    if (this.recording) return;
    this.sinceReport += output.length;
    if (this.sinceReport < REPORT_SECONDS * sampleRate) return;
    this.sinceReport = 0;
    this.port.postMessage({ reduction: this.canceller.meter.dB });
  }
}

registerProcessor('echo-canceller', EchoProcessor);
