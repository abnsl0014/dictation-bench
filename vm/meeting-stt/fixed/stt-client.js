'use strict';

// Main-process side of the meeting transcription host (stt-host.js).
//
// - Spawns the host with Electron's utilityProcess (or child_process.fork in
//   plain Node, for tests).
// - Sends one segment at a time (the native engine is not concurrency-safe);
//   the rest wait in a FIFO queue, so a slow machine falls behind but never
//   drops audio.
// - If the host dies, the in-flight segment fails, and the next segment
//   respawns it (at most MAX_RESPAWNS times per session).
// - Dictation comes first: the host runs at below-normal OS priority, and no
//   new segment is sent while shouldHold() says dictation is busy (a segment
//   already running finishes). Meetings only fall a little behind.

const path = require('path');

const HOST_PATH = path.join(__dirname, 'stt-host.js');
const INIT_TIMEOUT_MS = 120000; // first-ever Metal shader compile is ~13 s on M1; big models load slower on Intel
const JOB_TIMEOUT_MS = 180000;
const MAX_RESPAWNS = 3;
const HOLD_POLL_MS = 250;
const HOLD_MAX_MS = 60000; // never starve the meeting for more than a minute at a time

// How the transcriber uses the GPU, tried in this order off macOS. Some Vulkan
// drivers kill the process natively (no JS error) while the model loads or on
// the first pass, e.g. AMD Ryzen AI iGPUs (Radeon 860M/890M) whose small VRAM
// carve-out can't hold the turbo model. Each crash before the first good pass
// moves one step down instead of crashing the same way for the whole meeting.
//   gpu       Vulkan as built
//   gpu-safe  Vulkan without the driver features that break most often
//             (cooperative matrix, integer dot product), weights in host memory
//   cpu       the CPU build
const GPU_PROFILES = {
  gpu: {},
  'gpu-safe': {
    GGML_VK_DISABLE_COOPMAT: '1',
    GGML_VK_DISABLE_COOPMAT2: '1',
    GGML_VK_DISABLE_INTEGER_DOT_PRODUCT: '1',
    GGML_VK_PREFER_HOST_MEMORY: '1',
  },
  cpu: { BLIP_WHISPER_VARIANT: 'default' },
};

function profileLadder(platform = process.platform, env = process.env) {
  if (platform === 'darwin' || env.BLIP_WHISPER_VARIANT) return ['gpu'];
  return ['gpu', 'gpu-safe', 'cpu'];
}

/** Exit codes of native crashes arrive as huge unsigned numbers; show the 32-bit Windows code. */
function formatExit(code) {
  if (typeof code !== 'number' || !Number.isFinite(code)) return String(code);
  if (code >= 0 && code < 0x10000) return String(code);
  try {
    return '0x' + (BigInt(Math.trunc(code)) & 0xffffffffn).toString(16).toUpperCase().padStart(8, '0');
  } catch (_) {
    return String(code);
  }
}

/** Below-normal OS priority for the transcriber, so dictation and the UI win the CPU. */
function lowerPriority(pid) {
  if (!pid) return;
  try {
    const os = require('os');
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch (_) {}
}

function forkHost(extraEnv) {
  const env = extraEnv && Object.keys(extraEnv).length ? { ...process.env, ...extraEnv } : undefined;
  let electron = null;
  try {
    electron = require('electron');
  } catch (_) {}
  if (electron && electron.utilityProcess && typeof electron.utilityProcess.fork === 'function') {
    const child = electron.utilityProcess.fork(HOST_PATH, [], {
      serviceName: 'Blip Meeting Transcriber',
      stdio: 'inherit',
      ...(env ? { env } : {}),
    });
    child.once('spawn', () => lowerPriority(child.pid));
    return {
      post: (msg, transfer) => child.postMessage(msg, transfer),
      onMessage: (fn) => child.on('message', fn),
      onExit: (fn) => child.on('exit', (code) => fn(code)),
      kill: () => {
        try { child.kill(); } catch (_) {}
      },
    };
  }
  const { fork } = require('child_process');
  const child = fork(HOST_PATH, [], { serialization: 'advanced', stdio: 'inherit', ...(env ? { env } : {}) });
  lowerPriority(child.pid);
  return {
    post: (msg) => child.send(msg),
    onMessage: (fn) => child.on('message', fn),
    onExit: (fn) => child.on('exit', (code) => fn(code)),
    kill: () => {
      try { child.kill(); } catch (_) {}
    },
  };
}

class SttClient {
  /**
   * @param {{modelPath:string, vadModelPath:string, log?:Function, shouldHold?:Function, probe?:boolean, forkHost?:Function}} opts
   *   shouldHold() → true while dictation is busy: queued segments wait.
   *   probe: time one Whisper pass at load (engineInfo.probeMs).
   *   forkHost: tests pass a fake host.
   *   profile: GPU profile to start from (the one that last worked on this PC).
   *   onProfileChange(name): called when a crash moves to the next profile, to remember it.
   */
  constructor({ modelPath, vadModelPath, log, shouldHold, probe, probeTooSlowMs, forkHost: fork, holdMaxMs, profile, onProfileChange, ladder }) {
    this.ladder = Array.isArray(ladder) && ladder.length ? ladder : profileLadder();
    this.profileIdx = Math.max(0, this.ladder.indexOf(profile));
    this.onProfileChange = typeof onProfileChange === 'function' ? onProfileChange : null;
    this.provenOnProfile = false; // a pass has run on the current profile
    this.fallingBack = false;
    this.probeTooSlowMs = probeTooSlowMs || null;
    this.forkHost = typeof fork === 'function' ? fork : forkHost;
    this.holdMaxMs = holdMaxMs || HOLD_MAX_MS;
    this.modelPath = modelPath;
    this.vadModelPath = vadModelPath;
    this.shouldHold = typeof shouldHold === 'function' ? shouldHold : null;
    this.probe = !!probe;
    this.holdSince = 0;
    this.holdTimer = null;
    this.engineInfo = null; // { loadMs, variant, probeMs }
    this.log = log || ((...a) => console.log('[MeetingSTT]', ...a));
    this.host = null;
    this.ready = null; // Promise<void> for the current host
    this.queue = [];
    this.inFlight = null;
    this.nextId = 1;
    this.spawns = 0;
    this.respawns = 0;
    this.closed = false;
    this.stats = { done: 0, skipped: 0, failed: 0, inferMs: 0, heldMs: 0 };
  }

  get profile() {
    return this.ladder[this.profileIdx];
  }

  /** After a native crash with nothing ever transcribed on this profile, step down. */
  _stepDown(code) {
    if (this.provenOnProfile || this.profileIdx >= this.ladder.length - 1) return false;
    const from = this.profile;
    this.profileIdx++;
    this.log(`transcriber crashed on profile ${from} (code ${formatExit(code)}); trying ${this.profile}`);
    if (this.onProfileChange) {
      try {
        this.onProfileChange(this.profile, { from, code: formatExit(code) });
      } catch (_) {}
    }
    return true;
  }

  get pending() {
    return this.queue.length + (this.inFlight ? 1 : 0);
  }

  /** Start (or reuse) the host and load the models. */
  start() {
    if (this.closed) return Promise.reject(new Error('Transcriber closed'));
    if (this.ready) return this.ready;

    if (this.spawns > 0 && !this.fallingBack) this.respawns++;
    this.fallingBack = false;
    this.spawns++;
    const host = this.forkHost(GPU_PROFILES[this.profile] || {});
    this.host = host;
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Timed out loading the meeting transcription model'));
        this._dropHost(host);
      }, INIT_TIMEOUT_MS);

      host.onMessage((msg) => {
        if (this.host !== host) return;
        if (msg.type === 'ready') {
          clearTimeout(timer);
          this.engineInfo = { loadMs: msg.loadMs, variant: msg.variant, probeMs: msg.probeMs == null ? null : msg.probeMs, profile: this.profile };
          if (msg.probeMs != null) this.provenOnProfile = true; // the probe ran a full pass
          this.log(`engine ready in ${msg.loadMs} ms (variant ${msg.variant}${msg.probeMs != null ? `, one window ${msg.probeMs} ms` : ''})`);
          resolve(this.engineInfo);
        } else if (msg.type === 'init-error') {
          clearTimeout(timer);
          reject(new Error(msg.message));
          this._dropHost(host);
        } else if (msg.type === 'result' || msg.type === 'error') {
          this._settle(msg);
        }
      });

      host.onExit((code) => {
        clearTimeout(timer);
        if (this.host !== host) return;
        this.log(`host exited (code ${formatExit(code)})`);
        this.host = null;
        this.ready = null;
        const stepped = !this.closed && code !== 0 && this._stepDown(code);
        if (stepped) {
          this.fallingBack = true;
          // Still starting: retry on the next profile; callers just see a slower start.
          resolve(this.start());
          // Mid-segment: run the same segment again on the next profile.
          if (this.inFlight) {
            const job = this.inFlight;
            this.inFlight = null;
            clearTimeout(job.timer);
            this.queue.unshift(job);
          }
          this._pump();
          return;
        }
        reject(new Error(`Transcriber exited before it was ready (code ${formatExit(code)})`));
        if (this.inFlight) {
          const job = this.inFlight;
          this.inFlight = null;
          clearTimeout(job.timer);
          this.stats.failed++;
          job.reject(new Error(`Transcriber crashed (code ${formatExit(code)})`));
        }
        this._pump();
      });

      host.post({ type: 'init', modelPath: this.modelPath, vadModelPath: this.vadModelPath, probe: this.probe, tooSlowMs: this.probeTooSlowMs });
    });
    // Callers that never await start() must not trigger an unhandled rejection.
    this.ready.catch(() => {});
    return this.ready;
  }

  _dropHost(host) {
    if (this.host === host) {
      this.host = null;
      this.ready = null;
    }
    host.kill();
  }

  /**
   * Queue a segment. Resolves {text, speechMs, inferMs, skipped?}.
   * @param {Int16Array} pcm
   * @param {{language?:string}} opts
   */
  transcribe(pcm, { language } = {}) {
    if (this.closed) return Promise.reject(new Error('Transcriber closed'));
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, pcm, language, resolve, reject });
      this._pump();
    });
  }

  /** True while dictation is busy and we haven't waited HOLD_MAX_MS yet; re-pumps later. */
  _holding() {
    if (!this.shouldHold) return false;
    let busy = false;
    try {
      busy = !!this.shouldHold();
    } catch (_) {}
    const now = Date.now();
    if (!busy) {
      if (this.holdSince) this.stats.heldMs += now - this.holdSince;
      this.holdSince = 0;
      return false;
    }
    if (!this.holdSince) this.holdSince = now;
    if (now - this.holdSince >= this.holdMaxMs) {
      this.stats.heldMs += now - this.holdSince;
      this.holdSince = now; // let one segment through, then hold again
      return false;
    }
    if (!this.holdTimer) {
      this.holdTimer = setTimeout(() => {
        this.holdTimer = null;
        this._pump();
      }, HOLD_POLL_MS);
    }
    return true;
  }

  async _pump() {
    if (this.inFlight || !this.queue.length || this.closed) return;
    if (this._holding()) return;
    const job = this.queue.shift();
    this.inFlight = job;
    try {
      if (!this.ready && this.respawns >= MAX_RESPAWNS) {
        throw new Error('Transcriber keeps crashing; giving up for this meeting');
      }
      await this.start();
    } catch (err) {
      this.inFlight = null;
      this.stats.failed++;
      job.reject(err);
      // Fail the rest fast only when we have given up; otherwise keep trying.
      if (this.respawns >= MAX_RESPAWNS) this._failAll(err);
      else setImmediate(() => this._pump());
      return;
    }
    if (this.inFlight !== job) return; // host died while starting; already handled
    job.timer = setTimeout(() => {
      if (this.inFlight !== job) return;
      this.log(`segment ${job.id} timed out; restarting the transcriber`);
      const host = this.host;
      if (host) this._dropHost(host);
      this.inFlight = null;
      this.stats.failed++;
      job.reject(new Error('Transcription timed out'));
      this._pump();
    }, JOB_TIMEOUT_MS);

    // Copy into a standalone ArrayBuffer (the segment's view may share memory).
    const buf = job.pcm.buffer.slice(job.pcm.byteOffset, job.pcm.byteOffset + job.pcm.byteLength);
    this.host.post({ type: 'transcribe', id: job.id, pcm: buf, language: job.language });
  }

  _settle(msg) {
    const job = this.inFlight;
    if (!job || job.id !== msg.id) return;
    clearTimeout(job.timer);
    this.inFlight = null;
    if (msg.type === 'result') {
      if (!msg.skipped) this.provenOnProfile = true;
      if (msg.skipped) this.stats.skipped++;
      else this.stats.done++;
      this.stats.inferMs += msg.inferMs || 0;
      job.resolve(msg);
    } else {
      this.stats.failed++;
      job.reject(new Error(msg.message));
    }
    this._pump();
  }

  _failAll(err) {
    const jobs = this.queue.splice(0);
    for (const job of jobs) {
      this.stats.failed++;
      job.reject(err);
    }
  }

  /** Resolve once every queued segment has finished (or timeoutMs passed). */
  async drain(timeoutMs = 300000, onProgress) {
    const until = Date.now() + timeoutMs;
    while (this.pending > 0 && Date.now() < until) {
      if (onProgress) onProgress(this.pending);
      await new Promise((r) => setTimeout(r, 250));
    }
    return this.pending === 0;
  }

  /** Stop the host. Queued segments are rejected. */
  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    this._failAll(new Error('Transcriber closed'));
    const host = this.host;
    this.host = null;
    this.ready = null;
    if (!host) return;
    try {
      host.post({ type: 'shutdown' });
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 1500));
    host.kill();
  }
}

module.exports = { SttClient, HOLD_MAX_MS, lowerPriority, GPU_PROFILES, profileLadder, formatExit };
