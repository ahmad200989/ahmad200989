/**
 * Shared microphone health state for the call controller and the control bar.
 *
 * All mic mutations go through one serialized queue so a recovery heartbeat,
 * a reconnect, and a user toggle can never interleave and leave a stale track.
 */
let micQueue: Promise<unknown> = Promise.resolve();
let pendingMicOperations = 0;
let microphoneMutedByUser = false;

/** The mic toggle owns this flag; recovery must never unmute a deliberate mute. */
export function setMicrophoneMutedByUser(muted: boolean): void {
  microphoneMutedByUser = muted;
}

export function isMicrophoneMutedByUser(): boolean {
  return microphoneMutedByUser;
}

export function isMicOperationInFlight(): boolean {
  return pendingMicOperations > 0;
}

export function runMicOperation<T>(operation: () => Promise<T>): Promise<T> {
  const result = micQueue.then(operation, operation);
  micQueue = result.catch(() => {});
  pendingMicOperations += 1;
  const release = () => {
    pendingMicOperations = Math.max(0, pendingMicOperations - 1);
  };
  result.then(release, release);
  return result;
}

/**
 * Passive microphone level probe.
 *
 * This is a DIAGNOSTIC only. It must never decide that a microphone is dead:
 * a real mic is legitimately silent while the user listens, and Chrome
 * suspends AudioContext when a tab is backgrounded (the Jarvis frontend loses
 * focus whenever the browser window Jarvis controls comes forward). A suspended
 * context returns all zeros, which previously produced a false "dead mic" and
 * a destructive re-acquire loop.
 */
let probeContext: AudioContext | null = null;
let probeSource: MediaStreamAudioSourceNode | null = null;
let probeAnalyser: AnalyserNode | null = null;
let probeData: Float32Array<ArrayBuffer> | null = null;
let peakLevel = 0;

export function attachMicEnergyProbe(track: MediaStreamTrack): void {
  detachMicEnergyProbe();
  try {
    probeContext = new AudioContext();
    probeSource = probeContext.createMediaStreamSource(new MediaStream([track]));
    probeAnalyser = probeContext.createAnalyser();
    probeAnalyser.fftSize = 2048;
    probeSource.connect(probeAnalyser);
    probeData = new Float32Array(probeAnalyser.fftSize);
    peakLevel = 0;
    void probeContext.resume().catch(() => {});
  } catch {
    detachMicEnergyProbe();
  }
}

export function detachMicEnergyProbe(): void {
  try {
    probeSource?.disconnect();
    probeAnalyser?.disconnect();
    void probeContext?.close().catch(() => {});
  } catch {
    // ignore teardown errors
  }
  probeContext = null;
  probeSource = null;
  probeAnalyser = null;
  probeData = null;
  peakLevel = 0;
}

/** Resume a probe suspended by Chrome when the tab was backgrounded. */
export async function resumeMicEnergyProbe(): Promise<boolean> {
  const context = probeContext;
  if (!context) return false;
  if (context.state === 'running') return true;
  try {
    await context.resume();
    // Widen to string: TypeScript narrows context.state after the guard above
    // and cannot see that resume() mutates it.
    const state: string = context.state;
    return state === 'running';
  } catch {
    return false;
  }
}

/** True when the probe exists but Chrome suspended it (all-zero readings). */
export function isMicEnergyProbeSuspended(): boolean {
  return probeContext !== null && probeContext.state === 'suspended';
}

/**
 * Sample the current mic peak level. Returns null when the probe is absent
 * OR suspended: a suspended AudioContext cannot be used as evidence that the
 * microphone is silent.
 */
export function sampleMicEnergy(): number | null {
  if (!probeAnalyser || !probeData || !probeContext || probeContext.state !== 'running') {
    return null;
  }
  probeAnalyser.getFloatTimeDomainData(probeData);
  let peak = 0;
  for (let i = 0; i < probeData.length; i += 1) {
    const v = Math.abs(probeData[i]);
    if (v > peak) peak = v;
  }
  peakLevel = peak;
  return peak;
}

/** Last sampled peak, for diagnostics/logging. */
export function getMicPeakLevel(): number {
  return peakLevel;
}
