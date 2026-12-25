// Mic capture and the audio graph. No page elements in here, so it can be tested in Node.

// Any voice processing left on puts Android Chrome in call mode, which moves sound off the
// speaker's music connection. All three are therefore always stated, never left to a default.
export function micConstraints({ deviceId, echoCancellation = false } = {}) {
  const audio = { echoCancellation, noiseSuppression: false, autoGainControl: false };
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
export async function openMic(mediaDevices, { chosenId, echoCancellation } = {}) {
  const before = pickMic(await mediaDevices.enumerateDevices(), chosenId);
  const stream = await mediaDevices.getUserMedia(
    micConstraints({ deviceId: before, echoCancellation }),
  );

  const wanted = pickMic(await mediaDevices.enumerateDevices(), chosenId);
  const current = stream.getAudioTracks()[0].getSettings().deviceId;
  if (!wanted || wanted === before || wanted === current) return stream;

  stopStream(stream);
  return mediaDevices.getUserMedia(micConstraints({ deviceId: wanted, echoCancellation }));
}

// Slider 0-100 to gain 0-4. It goes above 1 because a phone mic without automatic gain can be
// quiet. The limiter then adds a fixed 3 dB or so, which browsers build in.
export function volumeToGain(volume) {
  return 4 * (volume / 100) ** 2;
}

// mic -> volume -> limiter -> ceiling -> output
export function createGraph(context, stream, { volume, output = context.destination }) {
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

  source.connect(gain);
  gain.connect(limiter);
  limiter.connect(ceiling);
  ceiling.connect(output);

  return {
    setVolume(value) {
      gain.gain.setTargetAtTime(volumeToGain(value), context.currentTime, 0.02);
    },
    disconnect() {
      for (const node of [source, gain, limiter, ceiling]) node.disconnect();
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
