import {
  createEchoReducer, createGraph, errorMessage, loadEchoReducer, openMic, stopStream,
} from './audio.js';

const $ = (id) => document.getElementById(id);
const ui = {
  toggle: $('toggle'), status: $('status'), error: $('error'), resume: $('resume'),
  volume: $('volume'), volumeValue: $('volume-value'), mic: $('mic'), reduce: $('reduce'), measure: $('measure'),
  outputRow: $('output-row'), output: $('output'), rerouteRow: $('reroute-row'),
  reroute: $('reroute'), readout: $('readout'),
};

const audioSession = navigator.audioSession; // Safari only
const canChooseOutput = 'setSinkId' in HTMLMediaElement.prototype; // not Chrome on Android
const player = new Audio(); // only used when an output is chosen by hand

let live = null; // { stream, context, canReduce, reducer, graph } while the mic is open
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
    const stream = await openMic(navigator.mediaDevices, ui.mic.value);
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
    live.canReduce = await loadEchoReducer(live.context);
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
  live.reducer = live.canReduce ? createEchoReducer(context, onReducerChange) : null;
  live.graph = createGraph(context, stream, {
    volume: ui.volume.valueAsNumber, reducer: live.reducer, output,
  });
  updateReducer();
}

// The delay is only measured when it is needed, because that means playing a test sound.
function updateReducer() {
  const { reducer } = live;
  if (!reducer) {
    if (ui.reduce.checked) showError('This browser can’t reduce echo. Your voice still plays.');
    return;
  }
  reducer.enable(ui.reduce.checked);
  if (ui.reduce.checked && ['unmeasured', 'not found'].includes(reducer.phase)) {
    reducer.measure(ui.volume.valueAsNumber);
  }
}

function onReducerChange() {
  if (live?.reducer?.phase === 'not found') {
    showError('The test sound wasn’t heard, so echo isn’t reduced. Your voice still plays. Turn the volume up, then tap Measure again.');
  }
  render();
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
    : running && live.reducer?.phase === 'measuring' ? 'Playing a test sound. Please wait'
    : running ? 'Mic is live'
    : 'Sound is paused';
  ui.resume.hidden = busy || !live || running;
  for (const control of [ui.toggle, ui.mic, ui.reduce, ui.output]) control.disabled = busy;
  ui.reroute.disabled = busy || !live;
  ui.measure.disabled = busy || !live?.reducer || !ui.reduce.checked
    || live.reducer.phase === 'measuring';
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

function readoutRows({ stream, context, reducer }) {
  const track = stream.getAudioTracks()[0];
  const settings = track.getSettings();
  const onOff = (value) => (value === undefined ? 'Not reported' : value ? 'On' : 'Off');
  const ms = (seconds) => (seconds === undefined ? 'Not reported' : `${Math.round(seconds * 1000)} ms`);
  const rows = [
    ['Mic', track.label || 'Not reported'],
    ['Speaker delay', !reducer ? 'Not available'
      : { unmeasured: 'Not measured', measuring: 'Measuring', 'not found': 'Not found' }[reducer.phase]
        ?? ms(reducer.delay)],
    ['Echo reduction', !ui.reduce.checked || reducer?.phase !== 'found' ? 'Off'
      : reducer.reduction === null ? 'Waiting for sound'
      : `${Math.round(reducer.reduction)} dB`],
    ['Browser echo cancellation', onOff(settings.echoCancellation)],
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
ui.mic.addEventListener('change', () => { if (live) start(); });

ui.reduce.addEventListener('change', () => {
  showError('');
  if (live?.context) updateReducer();
  render();
});

ui.measure.addEventListener('click', () => {
  showError('');
  live.reducer.measure(ui.volume.valueAsNumber);
});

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
