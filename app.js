import { createGraph, errorMessage, openMic, stopStream } from './audio.js';

const $ = (id) => document.getElementById(id);
const ui = {
  toggle: $('toggle'), status: $('status'), error: $('error'), resume: $('resume'),
  volume: $('volume'), volumeValue: $('volume-value'), mic: $('mic'), echo: $('echo'),
  outputRow: $('output-row'), output: $('output'), rerouteRow: $('reroute-row'),
  reroute: $('reroute'), readout: $('readout'),
};

const audioSession = navigator.audioSession; // Safari only
const canChooseOutput = 'setSinkId' in HTMLMediaElement.prototype; // not Chrome on Android
const player = new Audio(); // only used when an output is chosen by hand

let live = null; // { stream, context, graph } while the mic is open
let busy = false;

async function start({ reroute = false } = {}) {
  stop();
  busy = true;
  showError('');
  render();
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new DOMException('', 'NoMicAccess');

    // Safari: opening the mic as "auto" and then switching has moved sound to Bluetooth for
    // some people. Every other start goes back to "auto", so the settings stay independent.
    if (audioSession) audioSession.type = 'auto';
    const stream = await openMic(navigator.mediaDevices, {
      chosenId: ui.mic.value,
      echoCancellation: ui.echo.checked,
    });
    live = { stream };
    if (audioSession && reroute) audioSession.type = 'play-and-record';

    stream.getAudioTracks()[0].addEventListener('ended', () => {
      if (live?.stream !== stream) return;
      stop();
      showError('The mic was disconnected. Tap Start to try again.');
    });

    // Created after the mic opens, because opening it can change the phone's sample rate.
    live.context = new AudioContext({ latencyHint: 'interactive' });
    live.context.addEventListener('statechange', render);
    await refreshLists();
    connectGraph();
    resume();
  } catch (error) {
    console.error(error);
    stop();
    showError(errorMessage(error));
  } finally {
    busy = false;
    render();
  }
}

function stop() {
  if (!live) return;
  const { stream, context, graph } = live;
  live = null;
  stopStream(stream);
  graph?.disconnect();
  player.srcObject = null;
  context?.close();
  render();
}

function connectGraph() {
  const { context, stream, graph } = live;
  graph?.disconnect();
  player.srcObject = null;
  let output;
  if (ui.output.value) {
    output = context.createMediaStreamDestination();
    player.srcObject = output.stream;
  }
  live.graph = createGraph(context, stream, { volume: ui.volume.valueAsNumber, output });
}

// A phone call or the browser can pause sound; the Resume button calls this from a tap.
function resume() {
  live.context.resume().catch(console.error);
  if (player.srcObject) player.play().catch(console.error);
}

async function refreshLists() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  fillSelect(ui.mic, devices.filter((d) => d.kind === 'audioinput'));
  if (canChooseOutput) {
    const outputs = devices.filter((d) => d.kind === 'audiooutput');
    fillSelect(ui.output, outputs);
    ui.outputRow.hidden = !outputs.some((d) => d.deviceId);
  }
}

// Keeps the first option and the current choice, if that device is still there.
function fillSelect(select, devices) {
  const chosen = select.value;
  const options = devices
    .filter((d) => d.deviceId)
    .map((d, i) => new Option(d.label || `Device ${i + 1}`, d.deviceId));
  select.replaceChildren(select.options[0], ...options);
  select.value = options.some((o) => o.value === chosen) ? chosen : '';
}

function showError(text) {
  ui.error.textContent = text;
  ui.error.hidden = !text;
}

function render() {
  const running = live?.context?.state === 'running';
  ui.toggle.textContent = busy ? 'Starting…' : live ? 'Stop' : 'Start';
  ui.toggle.classList.toggle('live', Boolean(live) && !busy);
  ui.status.textContent = busy ? 'Allow the microphone if asked'
    : !live ? 'Off'
    : running ? 'Mic is live'
    : 'Sound is paused';
  ui.resume.hidden = busy || !live || running;
  for (const control of [ui.toggle, ui.mic, ui.echo, ui.output]) control.disabled = busy;
  ui.reroute.disabled = busy || !live;
  renderReadout();
}

function renderReadout() {
  const rows = live?.context && !busy ? readoutRows(live) : [['Mic', 'Off']];
  ui.readout.replaceChildren(...rows.flatMap(([name, value]) => {
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = name;
    dd.textContent = value;
    return [dt, dd];
  }));
}

function readoutRows({ stream, context }) {
  const track = stream.getAudioTracks()[0];
  const settings = track.getSettings();
  const onOff = (value) => (value === undefined ? 'Not reported' : value ? 'On' : 'Off');
  const ms = (seconds) => (seconds === undefined ? 'Not reported' : `${Math.round(seconds * 1000)} ms`);
  const rows = [
    ['Mic', track.label || 'Not reported'],
    ['Echo cancellation', onOff(settings.echoCancellation)],
    ['Noise suppression', onOff(settings.noiseSuppression)],
    ['Automatic gain', onOff(settings.autoGainControl)],
    ['Sample rate', `${context.sampleRate} Hz`],
    ['Page delay', ms(context.baseLatency)],
    ['Output delay', ms(context.outputLatency)],
  ];
  if (canChooseOutput) rows.push(['Sound output', ui.output.selectedOptions[0].text]);
  if (audioSession) rows.push(['Audio session', audioSession.type]);
  return rows;
}

ui.toggle.addEventListener('click', () => (live ? stop() : start()));
ui.resume.addEventListener('click', resume);
ui.reroute.addEventListener('click', () => start({ reroute: true }));

ui.volume.addEventListener('input', () => {
  ui.volumeValue.textContent = ui.volume.value;
  live?.graph?.setVolume(ui.volume.valueAsNumber);
});

// The mic has to be reopened: changing an open one does not move the sound on iPhones.
for (const control of [ui.mic, ui.echo]) {
  control.addEventListener('change', () => { if (live) start(); });
}

// setSinkId is called straight from the tap because browsers may refuse it later.
ui.output.addEventListener('change', async () => {
  try {
    if (ui.output.value) await player.setSinkId(ui.output.value);
    showError('');
  } catch (error) {
    console.error(error);
    ui.output.value = '';
    showError('That output can’t be used. The phone chooses the output again.');
  }
  if (!live?.context) return;
  connectGraph();
  resume();
  render();
});

navigator.mediaDevices?.addEventListener?.('devicechange', async () => {
  if (!live?.context || busy) return;
  const output = ui.output.value;
  await refreshLists();
  if (!live?.context || ui.output.value === output) return;
  connectGraph();
  resume();
});

ui.rerouteRow.hidden = !audioSession;
setInterval(() => { if (live && !busy) renderReadout(); }, 1000);
render();
