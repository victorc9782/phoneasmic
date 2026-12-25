// Mic capture and the audio graph. No page elements in here, so it can be tested in Node.

import { createTestSound, findEcho, recordingLength } from './echo-canceller.js';

// Any voice processing left on puts Android Chrome in call mode, which moves sound off the
// speaker's music connection. All three are therefore always stated, never left to a default.
// Echo is reduced in the page instead, by echo-canceller.js.
export function micConstraints(deviceId) {
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  if (deviceId) audio.deviceId = { exact: deviceId };
  return { audio, video: false };
}

// Best match first. "Speakerphone" and "Headset earpiece" are Android Chrome's names for the
// phone itself. They are matched whole, because a Bluetooth device may have them in its name.
const PHONE_MIC_LABELS = [
  /^speakerphone$/i,
  /\b(iphone|ipad)\b/i,
  /built-?in/i,
  /^headset earpiece$/i,
];

// The user's choice wins, then the phone's own mic. Undefined means "let the browser decide":
// labels are empty before permission and can be in any language.
export function pickMic(devices, chosenId) {
  const mics = devices.filter((d) => d.kind === 'audioinput' && d.deviceId);
  const chosen = mics.find((d) => d.deviceId === chosenId);
  if (chosen) return chosen.deviceId;

  const candidates = mics.filter((d) => d.deviceId !== 'default' && !/bluetooth/i.test(d.label));
  for (const pattern of PHONE_MIC_LABELS) {
    const match = candidates.find((d) => pattern.test(d.label));
    if (match) return match.deviceId;
  }
  return undefined;
}

export function stopStream(stream) {
  for (const track of stream.getTracks()) track.stop();
}

// Labels only appear once the mic is open, so the first run may open the wrong mic and has to
// reopen. The old stream is stopped first: iPhones allow one capture at a time.
export async function openMic(mediaDevices, chosenId) {
  const before = pickMic(await mediaDevices.enumerateDevices(), chosenId);
  const stream = await mediaDevices.getUserMedia(micConstraints(before));

  const wanted = pickMic(await mediaDevices.enumerateDevices(), chosenId);
  const current = stream.getAudioTracks()[0].getSettings().deviceId;
  if (!wanted || wanted === before || wanted === current) return stream;

  stopStream(stream);
  return mediaDevices.getUserMedia(micConstraints(wanted));
}

// Slider 0-100 to gain 0-4. It goes above 1 because a phone mic without automatic gain can be
// quiet. The limiter then adds a fixed 3 dB or so, which browsers build in.
export function volumeToGain(volume) {
  return 4 * (volume / 100) ** 2;
}

// False if this browser can't run the echo reducer. The page then works without it.
export async function loadEchoReducer(context) {
  try {
    await context.audioWorklet.addModule(new URL('./echo-worklet.js', import.meta.url));
    return true;
  } catch (error) {
    console.error(error);
    return false;
  }
}

const AUDIO_CALL = 128; // samples that browsers handle at a time

// The page's side of echo-worklet.js. `onChange` is called when `phase` changes.
export function createEchoReducer(context, onChange) {
  const { sampleRate } = context;
  const node = new AudioWorkletNode(context, 'echo-canceller', {
    numberOfInputs: 2,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: 'explicit',
  });
  const send = (type, data) => node.port.postMessage({ type, ...data });

  const reducer = {
    node,
    phase: 'unmeasured', // then 'measuring', then 'found' or 'not found'
    delay: null, // seconds from the page's output, through speaker and room, to the mic
    reduction: null, // dB
    enable(enabled) {
      reducer.reduction = null;
      send('enable', { enabled });
    },
    // The test sound goes through the volume like a voice, but is never louder than at volume 50.
    measure(volume) {
      reducer.phase = 'measuring';
      reducer.delay = null;
      reducer.reduction = null;
      const loudness = 1 / Math.max(1, volumeToGain(volume));
      send('measure', {
        sound: createTestSound(sampleRate, loudness),
        length: recordingLength(sampleRate),
      });
      onChange();
    },
    close: () => send('close'),
  };

  node.port.onmessage = ({ data }) => {
    if (!data.mic) {
      reducer.reduction = data.reduction;
      return;
    }
    const echo = findEcho({ ...data, sampleRate });
    send('cancel', { echo });
    reducer.phase = echo ? 'found' : 'not found';
    // The canceller hears the page's output one call late, because of the delay node.
    reducer.delay = echo && (echo.delay + AUDIO_CALL) / sampleRate;
    onChange();
  };
  return reducer;
}

// mic -> echo reducer -> volume -> limiter -> ceiling -> output
//             ^------------ one call later ---------'
// Without a reducer, the mic goes straight to the volume.
export function createGraph(context, stream, { volume, reducer, output = context.destination }) {
  const source = context.createMediaStreamSource(stream);
  const gain = context.createGain();
  gain.gain.value = volumeToGain(volume);

  const limiter = context.createDynamicsCompressor();
  limiter.threshold.value = -6;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.1;

  // A compressor lets short peaks through. This straight line leaves normal sound alone and
  // cuts anything beyond full scale.
  const ceiling = context.createWaveShaper();
  ceiling.curve = new Float32Array([-1, 0, 1]);

  const nodes = [source, gain, limiter, ceiling];
  if (reducer) {
    // Browsers only allow a loop that has a delay in it.
    const later = context.createDelay();
    later.delayTime.value = AUDIO_CALL / context.sampleRate;
    source.connect(reducer.node, 0, 0);
    reducer.node.connect(gain);
    ceiling.connect(later);
    later.connect(reducer.node, 0, 1);
    nodes.push(reducer.node, later);
  } else {
    source.connect(gain);
  }
  gain.connect(limiter);
  limiter.connect(ceiling);
  ceiling.connect(output);

  return {
    setVolume(value) {
      gain.gain.setTargetAtTime(volumeToGain(value), context.currentTime, 0.02);
    },
    disconnect() {
      for (const node of nodes) node.disconnect();
      reducer?.close();
    },
  };
}

export function errorMessage(error) {
  switch (error?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'The mic is blocked. Allow the microphone for this page in your browser settings, then tap Start again.';
    case 'NotFoundError':
      return 'No microphone was found. Check that this device has one, then tap Start again.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The mic is busy. Close other apps that use it, such as a call, then tap Start again.';
    case 'OverconstrainedError':
      return 'That mic is not available any more. Choose another one, then tap Start again.';
    case 'NoMicAccess':
      return 'This page can’t reach the mic here. Open its https:// address in Safari on iPhone or Chrome on Android.';
    default:
      return `Something went wrong (${error?.name ?? 'unknown error'}). Tap Start to try again.`;
  }
}
