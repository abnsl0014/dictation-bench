'use strict';
// Test-only Electron main script: loads Blip's own meeting transcriber
// (meeting-notes/stt-client.js from the installed public build) and runs it
// under several conditions, recording whether the transcriber process loads,
// transcribes, or dies (and with which exit code).
//
// Usage: electron harness.js <appDir> <modelsDir> <outFile> <scenario...>
// Each scenario runs in a fresh transcriber process.
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const [appDir, modelsDir, outFile, ...scenarios] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const lines = [];
function out(obj) {
  const line = JSON.stringify({ t: new Date().toISOString(), ...obj });
  lines.push(line);
  console.log(line);
  fs.appendFileSync(outFile, line + '\n');
}

function pcmFrom(file) {
  if (file && fs.existsSync(file)) return new Uint8Array(fs.readFileSync(file)).buffer.slice(0);
  return new ArrayBuffer(16000 * 2 * 10); // 10 s of silence
}

async function runScenario(name) {
  // name: variant:model:what[:K=V;K=V][:fixed]   variant 'auto' = no BLIP_WHISPER_VARIANT
  const [variant, modelKey = 'turbo', what = 'transcribe', envStr = '', flag = ''] = name.split(':');
  const models = {
    turbo: 'ggml-large-v3-turbo-q5_0.bin',
    corrupt: 'corrupt-turbo.bin',
  };
  const outDir = path.dirname(outFile);
  const extra = {};
  for (const kv of envStr.split(';').filter(Boolean)) {
    const i = kv.indexOf('=');
    extra[kv.slice(0, i)] = kv.slice(i + 1);
  }
  if (variant === 'auto') delete process.env.BLIP_WHISPER_VARIANT;
  else process.env.BLIP_WHISPER_VARIANT = variant;
  Object.assign(process.env, extra);
  process.env.BLIP_STT_NATIVE_LOG = path.join(outDir, name.replace(/[^a-z0-9]+/gi, '_') + '.native.log');
  const dir = flag === 'fixed' ? appDir + '-fixed' : appDir;
  const { SttClient } = require(path.join(dir, 'meeting-notes', 'stt-client.js'));
  const logs = [];
  const profiles = [];
  const stt = new SttClient({
    modelPath: path.join(modelsDir, models[modelKey] || modelKey),
    vadModelPath: path.join(modelsDir, 'ggml-silero-v5.1.2.bin'),
    probe: what === 'probe',
    log: (...a) => logs.push(a.join(' ')),
    onProfileChange: (p, info) => profiles.push({ p, ...info }),
  });
  const t0 = Date.now();
  const rec = { scenario: name, profiles };
  try {
    rec.engine = await stt.start();
    rec.loadOk = true;
    if (what === 'transcribe') {
      const r = await stt.transcribe(new Int16Array(pcmFrom(path.join(modelsDir, 'speech.raw'))), { language: 'en' });
      rec.result = { text: (r.text || '').slice(0, 200), inferMs: r.inferMs, speechMs: r.speechMs, skipped: r.skipped };
    }
  } catch (err) {
    rec.error = err.message;
  }
  rec.ms = Date.now() - t0;
  rec.clientLog = logs;
  try { await stt.close(); } catch (_) {}
  out(rec);
}

// Synthetic crashes: what exit code does Electron's utilityProcess report for
// each kind of native death? Decodes the customer's 18446744073709515000.
async function crashCodes() {
  const { utilityProcess } = require('electron');
  const kinds = {
    abort: 'process.abort()',
    exitNeg: 'process.exit(-36864)',
    exitBig: 'process.exit(0xC0000005)',
    stackOverflow: 'function f(){return f()+1}; f();',
  };
  for (const [kind, code] of Object.entries(kinds)) {
    const f = path.join(app.getPath('temp'), `crash-${kind}.js`);
    fs.writeFileSync(f, code);
    const exit = await new Promise((resolve) => {
      const c = utilityProcess.fork(f, [], { stdio: 'ignore' });
      const timer = setTimeout(() => { try { c.kill(); } catch (_) {} resolve('timeout'); }, 60000);
      c.on('exit', (code) => { clearTimeout(timer); resolve(code); });
    });
    out({ crashKind: kind, exitCode: exit, asString: String(exit), hex: typeof exit === 'number' ? (exit >>> 0).toString(16) : null });
  }
}

app.whenReady().then(async () => {
  out({ start: true, electron: process.versions.electron, scenarios });
  for (const s of scenarios) {
    if (s === 'crashcodes') await crashCodes();
    else await runScenario(s);
  }
  out({ done: true });
  app.exit(0);
});
app.on('window-all-closed', () => {});
