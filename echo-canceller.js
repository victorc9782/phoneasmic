// Echo reduction for a phone mic that hears its own Bluetooth speaker. Signal processing only,
// with no browser calls, so the page, the audio worklet and the Node tests all use this file.
//
// Two signals matter: "mic" is what the phone hears, "reference" is what the page plays. The
// speaker's sound comes back in the mic late (the Bluetooth delay) and coloured by the room (the
// "path"). A test sound finds both, then the canceller predicts the echo and subtracts it.

const BLOCK = 512; // samples handled together, about 11 ms
const CALLS = 4; // audio calls of 128 samples that make up a block
const PARTITIONS = 12; // blocks of echo that are modelled, about 130 ms in all
const FFT_SIZE = 2 * BLOCK;
const BINS = BLOCK + 1;

const LEAD_SECONDS = 0.02; // the model starts this long before the strongest echo
const MAX_DELAY_SECONDS = 0.8;
const PATH_SAMPLES = BLOCK * PARTITIONS;

// `size` must be a power of two, and at least 4.
export class Fft {
  constructor(size) {
    this.size = size;
    // The twiddle factors for the stage with half-length h are stored at h .. 2h - 1.
    this.cos = new Float64Array(size);
    this.sin = new Float64Array(size);
    for (let half = 1; half < size; half *= 2) {
      for (let k = 0; k < half; k++) {
        this.cos[half + k] = Math.cos((Math.PI * k) / half);
        this.sin[half + k] = -Math.sin((Math.PI * k) / half);
      }
    }
    this.reversed = new Uint32Array(size);
    for (let i = 1; i < size; i++) {
      this.reversed[i] = (this.reversed[i >> 1] >> 1) | (i & 1 ? size >> 1 : 0);
    }
  }

  forward(re, im) {
    const { size, cos, sin, reversed } = this;
    for (let i = 0; i < size; i++) {
      const j = reversed[i];
      if (i >= j) continue;
      const r = re[i]; re[i] = re[j]; re[j] = r;
      const m = im[i]; im[i] = im[j]; im[j] = m;
    }
    // The first two stages need no multiplying, so they are done together, which is much faster.
    for (let i = 0; i < size; i += 4) {
      const sumRe = re[i] + re[i + 1];
      const sumIm = im[i] + im[i + 1];
      const gapRe = re[i] - re[i + 1];
      const gapIm = im[i] - im[i + 1];
      const nextRe = re[i + 2] + re[i + 3];
      const nextIm = im[i + 2] + im[i + 3];
      const turnRe = im[i + 2] - im[i + 3];
      const turnIm = re[i + 3] - re[i + 2];
      re[i] = sumRe + nextRe;
      im[i] = sumIm + nextIm;
      re[i + 1] = gapRe + turnRe;
      im[i + 1] = gapIm + turnIm;
      re[i + 2] = sumRe - nextRe;
      im[i + 2] = sumIm - nextIm;
      re[i + 3] = gapRe - turnRe;
      im[i + 3] = gapIm - turnIm;
    }
    for (let half = 4; half < size; half *= 2) {
      for (let start = 0; start < size; start += 2 * half) {
        for (let k = 0; k < half; k++) {
          const a = start + k;
          const b = a + half;
          const c = cos[half + k];
          const s = sin[half + k];
          const r = re[b] * c - im[b] * s;
          const m = re[b] * s + im[b] * c;
          re[b] = re[a] - r;
          im[b] = im[a] - m;
          re[a] += r;
          im[a] += m;
        }
      }
    }
  }

  inverse(re, im) {
    this.forward(im, re);
    for (let i = 0; i < this.size; i++) {
      re[i] /= this.size;
      im[i] /= this.size;
    }
  }
}

// Sound is real, so one complex transform can carry two signals at once: the first in the real
// part, the second in the imaginary part. These two split and join their spectra.
function splitSpectra(re, im, a, b) {
  const size = re.length;
  for (let k = 0; k <= size / 2; k++) {
    const j = (size - k) % size;
    a.re[k] = (re[k] + re[j]) / 2;
    a.im[k] = (im[k] - im[j]) / 2;
    b.re[k] = (im[k] + im[j]) / 2;
    b.im[k] = (re[j] - re[k]) / 2;
  }
}

function joinSpectra(a, b, re, im) {
  const size = re.length;
  for (let k = 0; k <= size / 2; k++) {
    const j = (size - k) % size;
    re[j] = a.re[k] + b.im[k];
    im[j] = b.re[k] - a.im[k];
    re[k] = a.re[k] - b.im[k];
    im[k] = a.im[k] + b.re[k];
  }
}

const spectrum = (bins) => ({ re: new Float64Array(bins), im: new Float64Array(bins) });

// ---- Finding the echo ----

const TEST_SWEEP_SECONDS = 0.75;
const TEST_GAP_SECONDS = 0.05;
const TEST_LEVEL = 0.2; // before the page's volume and limiter, which also apply

// A soft whistle that rises, then falls. The two halves find the delay separately, so that music
// or a cough can't be mistaken for the echo. `loudness` is 1 or less.
export function createTestSound(sampleRate, loudness = 1) {
  const sweep = Math.round(TEST_SWEEP_SECONDS * sampleRate);
  const gap = Math.round(TEST_GAP_SECONDS * sampleRate);
  const fade = 0.1 * sampleRate;
  const [low, high] = [100, 16000];
  const sound = new Float32Array(2 * sweep + gap);
  const growth = Math.log(high / low);
  for (let i = 0; i < sweep; i++) {
    const phase = (2 * Math.PI * low * TEST_SWEEP_SECONDS / growth) * Math.exp((growth * i) / sweep);
    const edge = Math.min(1, i / fade, (sweep - i) / fade);
    const value = loudness * TEST_LEVEL * Math.sin((Math.PI / 2) * edge) ** 2 * Math.sin(phase);
    sound[i] = value;
    sound[sound.length - 1 - i] = value;
  }
  return sound;
}

// How long to record, from the start of the test sound, to catch the latest echo.
export function recordingLength(sampleRate) {
  return Math.round((2 * TEST_SWEEP_SECONDS + TEST_GAP_SECONDS + MAX_DELAY_SECONDS) * sampleRate)
    + PATH_SAMPLES;
}

// Returns null if the test sound can't be heard in the mic, or, in samples:
//   delay  where the echo is strongest
//   path   the echo's shape from `start` on
//   noise  how much of each frequency in a block of `path` comes from other sounds, such as music
export function findEcho({ mic, reference, sampleRate }) {
  // In a muted mic, rounding errors would look like an echo.
  if (mic.every((v) => Math.abs(v) < 1e-6)) return null;

  let size = 1;
  while (size < mic.length) size *= 2;
  const fft = new Fft(size);
  const bins = size / 2 + 1;
  const half = Math.round((TEST_SWEEP_SECONDS + TEST_GAP_SECONDS / 2) * sampleRate);

  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const [heard, whole, rising, falling] = [0, 1, 2, 3].map(() => spectrum(bins));
  re.set(mic);
  im.set(reference);
  fft.forward(re, im);
  splitSpectra(re, im, heard, whole);
  re.fill(0).set(reference.subarray(0, half));
  im.fill(0).set(reference.subarray(half), half);
  fft.forward(re, im);
  splitSpectra(re, im, rising, falling);

  const responses = (a, b) => {
    joinSpectra(divide(heard, a), divide(heard, b), re, im);
    fft.inverse(re, im);
    return [re.slice(), im.slice()];
  };
  const [byRising, byFalling] = responses(rising, falling);
  const [response] = responses(whole, whole);

  const maxDelay = Math.round(MAX_DELAY_SECONDS * sampleRate);
  const delay = commonPeak(byRising, byFalling, maxDelay, sampleRate);
  if (delay === null) return null;

  // The canceller can't look ahead by less than a block, which limits the lead on short delays.
  const start = Math.max(BLOCK, delay - Math.round(LEAD_SECONDS * sampleRate));
  const path = Float32Array.from(response.subarray(start, start + PATH_SAMPLES));
  return { delay, start, path, noise: backgroundNoise(response, start, maxDelay, sampleRate) };
}

// Other sounds spread evenly over the whole response, so they can be judged where no echo is:
// before the path, and once the room has gone quiet after it.
function backgroundNoise(response, start, maxDelay, sampleRate) {
  const quiet = start + PATH_SAMPLES + Math.round(0.2 * sampleRate);
  const fft = new Fft(FFT_SIZE);
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const noise = new Float64Array(BINS);
  let blocks = 0;
  for (let from = 0; from + BLOCK <= maxDelay; from += BLOCK) {
    if (from + BLOCK > start && from < quiet) continue;
    re.fill(0).set(response.subarray(from, from + BLOCK));
    im.fill(0);
    fft.forward(re, im);
    for (let k = 0; k < BINS; k++) noise[k] += re[k] ** 2 + im[k] ** 2;
    blocks++;
  }
  return noise.map((v) => v / Math.max(1, blocks));
}

// Spectrum of whatever turns `played` into `heard`. The floor keeps frequencies that were hardly
// played from filling the result with noise.
function divide(heard, played) {
  const bins = heard.re.length;
  const result = spectrum(bins);
  let mean = 0;
  for (let k = 0; k < bins; k++) mean += (played.re[k] ** 2 + played.im[k] ** 2) / bins;
  const floor = 0.005 * mean + 1e-12;
  for (let k = 0; k < bins; k++) {
    const power = played.re[k] ** 2 + played.im[k] ** 2 + floor;
    result.re[k] = (heard.re[k] * played.re[k] + heard.im[k] * played.im[k]) / power;
    result.im[k] = (heard.im[k] * played.re[k] - heard.re[k] * played.im[k]) / power;
  }
  return result;
}

const CLEAR_PEAK = 5; // times the background; music alone stays under 3 in the tests

// The delay at which both halves of the test sound show an echo, or null.
function commonPeak(first, second, maxDelay, sampleRate) {
  const width = Math.round(0.0005 * sampleRate);
  const a = loudness(first, maxDelay, width);
  const b = loudness(second, maxDelay, width);
  let best = 0;
  let clearest = 0;
  for (let i = 0; i < maxDelay; i++) {
    const clear = Math.min(a[i], b[i]);
    if (clear > clearest) [best, clearest] = [i, clear];
  }
  return clearest >= CLEAR_PEAK ? Math.max(0, best - Math.round(width / 2)) : null;
}

// Moving loudness of a response, as a multiple of its average.
function loudness(response, length, width) {
  const result = new Float64Array(length);
  let sum = 0;
  let total = 0;
  for (let i = 0; i < length; i++) {
    sum += response[i] ** 2 - (i >= width ? response[i - width] ** 2 : 0);
    result[i] = Math.sqrt(Math.max(0, sum));
    total += result[i];
  }
  return result.map((v) => (v * length) / (total + 1e-30));
}

// ---- Cancelling it ----

const FORGETTING = 0.997; // of its certainty, per block; lower follows a moving phone faster but is less exact
const START_UNCERTAINTY = 0.01; // of the measured path, added to its noise
const SPREAD = 0.01; // how ready each part of the path is to take over from another, if the delay jumps
const READING_SMOOTHING = 0.75; // per block, so the reading covers about 0.04 seconds
const READING_FADE = 0.005; // dB per block, or about 0.5 dB per second

// How much quieter the mic gets. While someone sings that says little, because the voice is kept, so
// this holds the best recent value, which comes from the gaps where only echo is heard. It is a
// separate object because its first real value makes the browser recompile whatever holds it.
class ReductionMeter {
  constructor() {
    this.before = 0;
    this.after = 0;
    this.dB = 0;
  }

  add(before, after) {
    this.before += before ** 2;
    this.after += after ** 2;
  }

  endBlock() {
    const latest = 10 * Math.log10((this.before + 1e-9) / (this.after + 1e-9));
    this.dB = Math.max(0, latest, this.dB - READING_FADE);
    this.before *= READING_SMOOTHING;
    this.after *= READING_SMOOTHING;
  }
}

// A frequency-domain Kalman filter split into blocks. It works in the background of a block: the
// echo of the next block is already known, because the speaker is at least one block late.
export class EchoCanceller {
  // Takes the result of `findEcho`. Without one, it starts knowing nothing.
  constructor({ start = BLOCK, path, noise } = {}) {
    this.start = start;
    this.adapting = true;
    this.fft = new Fft(FFT_SIZE);
    this.re = new Float64Array(FFT_SIZE);
    this.im = new Float64Array(FFT_SIZE);

    let size = 1;
    while (size < start + 4 * BLOCK) size *= 2;
    this.history = new Float64Array(size); // the reference, as a ring
    this.time = 0; // samples received
    this.callsDone = 0; // within the current block

    this.played = Array.from({ length: PARTITIONS + 1 }, () => spectrum(BINS)); // newest first
    this.weights = Array.from({ length: PARTITIONS }, () => spectrum(BINS));
    this.uncertainty = Array.from({ length: PARTITIONS }, () => new Float64Array(BINS).fill(1));
    this.errorPower = new Float64Array(BINS).fill(1e-6);
    this.gain = new Float64Array(BINS);
    this.pathPower = new Float64Array(BINS);
    this.error = spectrum(BINS);
    this.scratch = [spectrum(BINS), spectrum(BINS)];

    this.predicted = new Float64Array(BLOCK);
    this.remaining = new Float64Array(BLOCK);
    this.lastRemaining = new Float64Array(BLOCK);
    this.meter = new ReductionMeter();
    if (path) this.preset(path, noise);
  }

  preset(path, noise) {
    const { fft, re, im } = this;
    for (let p = 0; p < PARTITIONS; p += 2) {
      re.fill(0).set(path.subarray(p * BLOCK, (p + 1) * BLOCK));
      im.fill(0).set(path.subarray((p + 1) * BLOCK, (p + 2) * BLOCK));
      fft.forward(re, im);
      splitSpectra(re, im, this.weights[p], this.weights[p + 1]);
    }
    this.weights.forEach((w, p) => {
      for (let k = 0; k < BINS; k++) {
        const measured = w.re[k] ** 2 + w.im[k] ** 2;
        const trust = Math.max(0, 1 - noise[k] / (measured + 1e-12));
        w.re[k] *= trust;
        w.im[k] *= trust;
        this.uncertainty[p][k] = noise[k] + START_UNCERTAINTY * measured + 1e-9;
      }
    });
  }

  // Takes a quarter of a block at a time and writes the mic without its predicted echo.
  process(mic, reference, output) {
    const offset = this.callsDone * mic.length;
    const mask = this.history.length - 1;
    for (let i = 0; i < mic.length; i++) {
      const left = mic[i] - this.predicted[offset + i];
      this.history[(this.time + i) & mask] = reference[i];
      output[i] = this.remaining[offset + i] = left;
      this.meter.add(mic[i], left);
    }
    this.time += mic.length;
    this.work(this.callsDone);
    this.callsDone = (this.callsDone + 1) % CALLS;
  }

  // The work for one block, spread evenly so that no single call is slow. It learns from the
  // block before this one, then predicts the block after this one.
  work(call) {
    if (this.adapting) {
      if (call === 0) {
        this.measureError();
        this.learn(0);
      } else {
        for (let p = 4 * call - 2; p < Math.min(4 * call + 2, PARTITIONS); p += 2) this.learn(p);
      }
    }
    if (call === CALLS - 1) {
      this.meter.endBlock();
      this.predict();
      [this.remaining, this.lastRemaining] = [this.lastRemaining, this.remaining];
    }
  }

  measureError() {
    const { fft, re, im, error, errorPower, gain, pathPower } = this;
    re.fill(0).set(this.lastRemaining, BLOCK);
    im.fill(0);
    fft.forward(re, im);
    gain.fill(0);
    pathPower.fill(0);
    for (let p = 0; p < PARTITIONS; p++) {
      const x = this.played[p + 1];
      const w = this.weights[p];
      const uncertainty = this.uncertainty[p];
      for (let k = 0; k < BINS; k++) {
        gain[k] += (x.re[k] ** 2 + x.im[k] ** 2) * uncertainty[k];
        pathPower[k] += w.re[k] ** 2 + w.im[k] ** 2;
      }
    }
    for (let k = 0; k < BINS; k++) {
      error.re[k] = re[k];
      error.im[k] = im[k];
      errorPower[k] = 0.7 * errorPower[k] + 0.3 * (re[k] ** 2 + im[k] ** 2);
      gain[k] = 1 / (gain[k] + errorPower[k] + 1e-9);
    }
  }

  // Corrects partitions p and p + 1, trusting the error less where the voice is loud.
  learn(p) {
    const { fft, re, im, error, gain, pathPower, scratch } = this;
    for (let n = 0; n < 2; n++) {
      const x = this.played[p + n + 1];
      const w = this.weights[p + n];
      const uncertainty = this.uncertainty[p + n];
      const step = scratch[n];
      for (let k = 0; k < BINS; k++) {
        const rate = uncertainty[k] * gain[k];
        step.re[k] = rate * (x.re[k] * error.re[k] + x.im[k] * error.im[k]);
        step.im[k] = rate * (x.re[k] * error.im[k] - x.im[k] * error.re[k]);
        const learned = 0.5 * rate * (x.re[k] ** 2 + x.im[k] ** 2);
        uncertainty[k] = FORGETTING ** 2 * (1 - learned) * uncertainty[k]
          + (1 - FORGETTING ** 2) * (w.re[k] ** 2 + w.im[k] ** 2 + SPREAD * pathPower[k]) + 1e-9;
      }
    }
    // Each partition models one block, so the second half of its response must stay empty.
    joinSpectra(scratch[0], scratch[1], re, im);
    fft.inverse(re, im);
    re.fill(0, BLOCK);
    im.fill(0, BLOCK);
    fft.forward(re, im);
    splitSpectra(re, im, scratch[0], scratch[1]);
    for (let n = 0; n < 2; n++) {
      const w = this.weights[p + n];
      const step = scratch[n];
      for (let k = 0; k < BINS; k++) {
        w.re[k] += step.re[k];
        w.im[k] += step.im[k];
      }
    }
  }

  predict() {
    const { fft, re, im, history, played } = this;
    const newest = played.pop();
    played.unshift(newest);
    const first = this.time - BLOCK - this.start; // the next block, minus the block before it
    const mask = history.length - 1;
    // Before the start, this reads parts of the ring that are still empty.
    for (let i = 0; i < FFT_SIZE; i++) re[i] = history[(first + i) & mask];
    im.fill(0);
    fft.forward(re, im);
    newest.re.set(re.subarray(0, BINS));
    newest.im.set(im.subarray(0, BINS));

    const [echo, nothing] = this.scratch;
    echo.re.fill(0);
    echo.im.fill(0);
    nothing.re.fill(0);
    nothing.im.fill(0);
    for (let p = 0; p < PARTITIONS; p++) {
      const x = played[p];
      const w = this.weights[p];
      for (let k = 0; k < BINS; k++) {
        echo.re[k] += x.re[k] * w.re[k] - x.im[k] * w.im[k];
        echo.im[k] += x.re[k] * w.im[k] + x.im[k] * w.re[k];
      }
    }
    joinSpectra(echo, nothing, re, im);
    fft.inverse(re, im);
    this.predicted.set(re.subarray(BLOCK));
  }
}

// ---- Shifting the voice by 2 Hz ----

// The echo of a held note looks just like the note, and the canceller would remove both. A shift
// too small to hear as out of tune (16 cents at A3) lets it tell them apart. Two all-pass chains
// give a quarter-turn between them (coefficients by Olli Niemitalo).
const SHIFT_HZ = 2;
const CHAIN_A = [0.6923878, 0.9360654322959, 0.988229522686, 0.9987488452737];
const CHAIN_B = [0.4021921162426, 0.856171088242, 0.9722909545651, 0.9952884791278];

class AllPassChain {
  constructor(coefficients) {
    this.stages = coefficients.map((c) => ({ c: c * c, x1: 0, x2: 0, y1: 0, y2: 0 }));
  }

  next(x) {
    for (const s of this.stages) {
      const y = s.c * (x + s.y2) - s.x2;
      s.x2 = s.x1;
      s.x1 = x;
      s.y2 = s.y1;
      s.y1 = y;
      x = y;
    }
    return x;
  }
}

export class FrequencyShifter {
  constructor(sampleRate) {
    this.a = new AllPassChain(CHAIN_A);
    this.b = new AllPassChain(CHAIN_B);
    this.lastA = 0;
    this.phase = 0;
    this.step = (2 * Math.PI * SHIFT_HZ) / sampleRate;
  }

  process(samples) {
    for (let i = 0; i < samples.length; i++) {
      const a = this.lastA; // this chain needs one more sample of delay
      this.lastA = this.a.next(samples[i]);
      const b = this.b.next(samples[i]);
      samples[i] = a * Math.cos(this.phase) + b * Math.sin(this.phase);
      this.phase += this.step;
      if (this.phase > Math.PI) this.phase -= 2 * Math.PI;
    }
  }
}
