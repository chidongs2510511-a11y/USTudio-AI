import type {
  AnalysisSettings,
  AudioAnalysisResult,
  MusicSection,
  PitchContourPoint,
  QuantizeGrid,
  SectionCategory,
  TimeSignature,
  UstNote,
  WaveformPeak,
} from '../src/types/ust.ts';

export interface WavData {
  sampleRate: number;
  channels: number;
  samples: Float32Array;
  durationSec: number;
}

export interface StereoWavData {
  sampleRate: number;
  channels: number;
  left: Float32Array;
  right: Float32Array;
  mix: Float32Array;
  durationSec: number;
}

export function parseWavPcm16(buffer: Buffer): WavData {
  if (buffer.length < 44) {
    throw new Error('Invalid WAV buffer: too small.');
  }
  const riff = buffer.toString('ascii', 0, 4);
  const wave = buffer.toString('ascii', 8, 12);
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    throw new Error('Invalid WAV header.');
  }

  let offset = 12;
  let sampleRate = 22050;
  let channels = 1;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    if (chunkId === 'fmt ') {
      channels = buffer.readUInt16LE(offset + 10);
      sampleRate = buffer.readUInt32LE(offset + 12);
      bitsPerSample = buffer.readUInt16LE(offset + 22);
    } else if (chunkId === 'data') {
      dataOffset = offset + 8;
      dataSize = Math.min(chunkSize, buffer.length - dataOffset);
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || dataSize <= 0) {
    throw new Error('WAV data chunk not found.');
  }
  if (bitsPerSample !== 16) {
    throw new Error(`Unsupported WAV bit depth: ${bitsPerSample}`);
  }

  const bytesPerSample = bitsPerSample / 8;
  const totalFrames = Math.floor(dataSize / (bytesPerSample * channels));
  const samples = new Float32Array(totalFrames);

  for (let i = 0; i < totalFrames; i++) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch++) {
      const bytePos = dataOffset + (i * channels + ch) * bytesPerSample;
      if (bytePos + 1 < buffer.length) {
        sum += buffer.readInt16LE(bytePos) / 32768;
      }
    }
    samples[i] = sum / channels;
  }

  return {
    sampleRate,
    channels,
    samples,
    durationSec: totalFrames / sampleRate,
  };
}

export function parseWavPcm16Channels(buffer: Buffer): StereoWavData {
  if (buffer.length < 44) {
    throw new Error('Invalid WAV buffer: too small.');
  }
  const riff = buffer.toString('ascii', 0, 4);
  const wave = buffer.toString('ascii', 8, 12);
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    throw new Error('Invalid WAV header.');
  }

  let offset = 12;
  let sampleRate = 22050;
  let channels = 1;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    if (chunkId === 'fmt ') {
      channels = buffer.readUInt16LE(offset + 10);
      sampleRate = buffer.readUInt32LE(offset + 12);
      bitsPerSample = buffer.readUInt16LE(offset + 22);
    } else if (chunkId === 'data') {
      dataOffset = offset + 8;
      dataSize = Math.min(chunkSize, buffer.length - dataOffset);
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || dataSize <= 0) {
    throw new Error('WAV data chunk not found.');
  }
  if (bitsPerSample !== 16) {
    throw new Error(`Unsupported WAV bit depth: ${bitsPerSample}`);
  }

  const bytesPerSample = bitsPerSample / 8;
  const totalFrames = Math.floor(dataSize / (bytesPerSample * channels));
  const left = new Float32Array(totalFrames);
  const right = new Float32Array(totalFrames);
  const mix = new Float32Array(totalFrames);

  for (let i = 0; i < totalFrames; i++) {
    const basePos = dataOffset + i * channels * bytesPerSample;
    const l = basePos + 1 < buffer.length ? buffer.readInt16LE(basePos) / 32768 : 0;
    let r = l;
    if (channels >= 2) {
      const rPos = basePos + bytesPerSample;
      r = rPos + 1 < buffer.length ? buffer.readInt16LE(rPos) / 32768 : l;
    }
    left[i] = l;
    right[i] = r;
    mix[i] = (l + r) * 0.5;
  }

  return {
    sampleRate,
    channels,
    left,
    right,
    mix,
    durationSec: totalFrames / sampleRate,
  };
}

function runBiquad(
  input: Float32Array,
  b0: number,
  b1: number,
  b2: number,
  a1: number,
  a2: number
): Float32Array {
  const out = new Float32Array(input.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x0 = input[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}

/**
 * Fast 2nd-order Butterworth vocal formant bandpass (115 Hz .. 3800 Hz)
 */
export function applyVocalBandpass(
  samples: Float32Array,
  sampleRate: number
): Float32Array {
  if (samples.length === 0 || sampleRate <= 0) return samples;
  const q = Math.SQRT1_2;

  // High-pass at 115 Hz
  const fHp = Math.min(sampleRate * 0.4, 115);
  const wHp = (2 * Math.PI * fHp) / sampleRate;
  const cosHp = Math.cos(wHp);
  const alphaHp = Math.sin(wHp) / (2 * q);
  const a0Hp = 1 + alphaHp;
  const hp = runBiquad(
    samples,
    (1 + cosHp) / (2 * a0Hp),
    -(1 + cosHp) / a0Hp,
    (1 + cosHp) / (2 * a0Hp),
    (-2 * cosHp) / a0Hp,
    (1 - alphaHp) / a0Hp
  );

  // Low-pass at 3800 Hz (clamped below Nyquist)
  const fLp = Math.min(sampleRate * 0.42, 3800);
  const wLp = (2 * Math.PI * fLp) / sampleRate;
  const cosLp = Math.cos(wLp);
  const alphaLp = Math.sin(wLp) / (2 * q);
  const a0Lp = 1 + alphaLp;
  return runBiquad(
    hp,
    (1 - cosLp) / (2 * a0Lp),
    (1 - cosLp) / a0Lp,
    (1 - cosLp) / (2 * a0Lp),
    (-2 * cosLp) / a0Lp,
    (1 - alphaLp) / a0Lp
  );
}

function radix2FftInPlace(real: Float32Array, imag: Float32Array, inverse = false): void {
  const n = real.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tr = real[i];
      real[i] = real[j];
      real[j] = tr;
      const ti = imag[i];
      imag[i] = imag[j];
      imag[j] = ti;
    }
  }

  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (sign * 2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const uRe = real[i + j];
        const uIm = imag[i + j];
        const vRe = real[i + j + half] * wRe - imag[i + j + half] * wIm;
        const vIm = real[i + j + half] * wIm + imag[i + j + half] * wRe;
        real[i + j] = uRe + vRe;
        imag[i + j] = uIm + vIm;
        real[i + j + half] = uRe - vRe;
        imag[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextWRe;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      real[i] *= invN;
      imag[i] *= invN;
    }
  }
}

function fftMagnitude(real: Float32Array, imag: Float32Array): Float32Array {
  radix2FftInPlace(real, imag, false);
  const halfN = real.length >> 1;
  const mag = new Float32Array(halfN);
  for (let i = 0; i < halfN; i++) {
    mag[i] = Math.sqrt(real[i] * real[i] + imag[i] * imag[i]);
  }
  return mag;
}

/**
 * Separates vocals from instrumental accompaniment:
 * - Stereo inputs: Mid-Side STFT soft-masking (center vocal vs stereo accompaniment + bass/air suppression)
 * - Mono inputs: Vocal formant bandpass + residual accompaniment extraction
 */
export function separateVocalAndInstrumental(
  left: Float32Array,
  right: Float32Array,
  channels: number,
  sampleRate: number,
  strength = 0.75
): {
  vocal: Float32Array;
  instrumental: Float32Array;
  method: AudioAnalysisResult['separationMethod'];
  vocalRatio: number;
  instrumentalRatio: number;
} {
  const len = left.length;
  const mix = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    mix[i] = (left[i] + right[i]) * 0.5;
  }

  const clampedStrength = Math.max(0.2, Math.min(1.0, strength));

  let vocal: Float32Array;
  let method: AudioAnalysisResult['separationMethod'];

  if (channels >= 2 && len >= 1024) {
    method = 'stereo-mid-side-stft';
    const fftSize = 1024;
    const hopSize = 256;
    const halfN = fftSize >> 1;

    const hann = new Float32Array(fftSize);
    for (let i = 0; i < fftSize; i++) {
      hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / fftSize));
    }

    // Precompute frequency vocal band weight per bin
    const bandWeight = new Float32Array(halfN + 1);
    for (let k = 0; k <= halfN; k++) {
      const freq = (k * sampleRate) / fftSize;
      let w = 1;
      if (freq < 85) w = 0.02;
      else if (freq < 165) w = 0.02 + 0.98 * ((freq - 85) / 80);
      else if (freq <= 3800) w = 1.0;
      else if (freq <= 6200) w = 1.0 - 0.85 * ((freq - 3800) / 2400);
      else w = 0.06;
      bandWeight[k] = w;
    }

    const sideGain = 0.6 + clampedStrength * 1.45;
    vocal = new Float32Array(len);
    const winSum = new Float32Array(len);

    const mRe = new Float32Array(fftSize);
    const mIm = new Float32Array(fftSize);
    const sRe = new Float32Array(fftSize);
    const sIm = new Float32Array(fftSize);

    for (let start = 0; start + fftSize <= len; start += hopSize) {
      for (let i = 0; i < fftSize; i++) {
        const w = hann[i];
        const l = left[start + i];
        const r = right[start + i];
        mRe[i] = ((l + r) * 0.5) * w;
        mIm[i] = 0;
        sRe[i] = ((l - r) * 0.5) * w;
        sIm[i] = 0;
      }

      radix2FftInPlace(mRe, mIm, false);
      radix2FftInPlace(sRe, sIm, false);

      // Apply soft Mid-Side vocal mask symmetrically on real FFT spectrum
      mRe[0] *= bandWeight[0];
      mIm[0] *= bandWeight[0];
      const nyqPowM = mRe[halfN] * mRe[halfN] + mIm[halfN] * mIm[halfN];
      const nyqPowS = sRe[halfN] * sRe[halfN] + sIm[halfN] * sIm[halfN];
      const nyqMask =
        (Math.max(0, nyqPowM - sideGain * nyqPowS) / (nyqPowM + 1e-10)) *
        bandWeight[halfN];
      mRe[halfN] *= nyqMask;
      mIm[halfN] *= nyqMask;

      for (let k = 1; k < halfN; k++) {
        const mPow = mRe[k] * mRe[k] + mIm[k] * mIm[k];
        const sPow = sRe[k] * sRe[k] + sIm[k] * sIm[k];
        const centerRatio = Math.max(0, mPow - sideGain * sPow) / (mPow + 1e-10);
        const mask = Math.pow(centerRatio, 0.72) * bandWeight[k];

        mRe[k] *= mask;
        mIm[k] *= mask;
        const mirror = fftSize - k;
        mRe[mirror] *= mask;
        mIm[mirror] *= mask;
      }

      radix2FftInPlace(mRe, mIm, true);

      for (let i = 0; i < fftSize; i++) {
        const w = hann[i];
        vocal[start + i] += mRe[i] * w;
        winSum[start + i] += w * w;
      }
    }

    for (let i = 0; i < len; i++) {
      if (winSum[i] > 1e-6) {
        vocal[i] /= winSum[i];
      } else {
        vocal[i] = mix[i] * 0.3;
      }
    }
  } else {
    method = 'formant-bandpass';
    vocal = applyVocalBandpass(mix, sampleRate);
  }

  const instrumental = new Float32Array(len);
  let vocalSumSq = 0;
  let instSumSq = 0;

  for (let i = 0; i < len; i++) {
    const inst = mix[i] - vocal[i];
    instrumental[i] = inst;
    vocalSumSq += vocal[i] * vocal[i];
    instSumSq += inst * inst;
  }

  const vocalRms = Math.sqrt(vocalSumSq / Math.max(1, len));
  const instRms = Math.sqrt(instSumSq / Math.max(1, len));
  const denom = vocalRms + instRms + 1e-9;
  const vocalRatio = Number((vocalRms / denom).toFixed(2));
  const instrumentalRatio = Number((1 - vocalRatio).toFixed(2));

  return {
    vocal,
    instrumental,
    method,
    vocalRatio,
    instrumentalRatio,
  };
}

export function computeSpectralFlux(
  samples: Float32Array,
  sampleRate: number,
  fftSize = 1024,
  hopSize = 256
): { flux: Float32Array; frameRate: number; rms: Float32Array } {
  const numFrames = Math.max(1, Math.floor((samples.length - fftSize) / hopSize));
  const flux = new Float32Array(numFrames);
  const rms = new Float32Array(numFrames);

  const hann = new Float32Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (fftSize - 1)));
  }

  let prevMag: Float32Array = new Float32Array(fftSize >> 1);
  const real = new Float32Array(fftSize);
  const imag = new Float32Array(fftSize);

  for (let f = 0; f < numFrames; f++) {
    const start = f * hopSize;
    let energySum = 0;
    for (let i = 0; i < fftSize; i++) {
      const s = samples[start + i] ?? 0;
      energySum += s * s;
      real[i] = s * hann[i];
      imag[i] = 0;
    }
    rms[f] = Math.sqrt(energySum / fftSize);
    const mag = fftMagnitude(real, imag);

    let frameFlux = 0;
    for (let k = 1; k < mag.length; k++) {
      const diff = Math.log1p(10 * mag[k]) - Math.log1p(10 * prevMag[k]);
      if (diff > 0) {
        frameFlux += diff;
      }
    }
    flux[f] = frameFlux;
    prevMag = mag;
  }

  // Adaptive local mean subtraction for clean onset peaks
  const meanWin = 8;
  const cleanFlux = new Float32Array(numFrames);
  for (let i = 0; i < numFrames; i++) {
    let sum = 0;
    let count = 0;
    for (let j = Math.max(0, i - meanWin); j <= Math.min(numFrames - 1, i + meanWin); j++) {
      sum += flux[j];
      count++;
    }
    cleanFlux[i] = Math.max(0, flux[i] - (sum / count) * 1.05);
  }

  return {
    flux: cleanFlux,
    frameRate: sampleRate / hopSize,
    rms,
  };
}

export function estimateBpmAndBeats(
  flux: Float32Array,
  frameRate: number,
  durationSec: number,
  timeSignature: TimeSignature,
  manualBpm: number | null
): { bpm: number; confidence: number; beats: number[]; bars: number[] } {
  let bestBpm = manualBpm && manualBpm >= 40 && manualBpm <= 240 ? manualBpm : 120;
  let confidence = manualBpm ? 1.0 : 0.5;

  if (!manualBpm && flux.length > frameRate * 3) {
    const minBpm = 66;
    const maxBpm = 186;
    const scores: { bpm: number; score: number }[] = [];

    for (let bpm = minBpm; bpm <= maxBpm; bpm += 0.5) {
      const lagFrames = (60 / bpm) * frameRate;
      const lagInt = Math.round(lagFrames);
      if (lagInt >= flux.length / 2) continue;

      let acf = 0;
      let norm = 0;
      for (let i = 0; i < flux.length - lagInt * 2; i++) {
        acf += flux[i] * (flux[i + lagInt] + 0.5 * flux[i + lagInt * 2]);
        norm += flux[i] * flux[i];
      }
      // Subtle prior favoring common vocal tempos 85-150 BPM to prevent half/double-time drift
      const prior = Math.exp(-0.5 * Math.pow((bpm - 118) / 38, 2));
      const score = norm > 1e-6 ? (acf / norm) * (0.82 + 0.18 * prior) : 0;
      scores.push({ bpm, score });
    }

    if (scores.length > 0) {
      scores.sort((a, b) => b.score - a.score);
      bestBpm = Math.round(scores[0].bpm * 10) / 10;
      const topScore = scores[0].score;
      const medianScore = scores[Math.floor(scores.length / 2)].score || 0.001;
      confidence = Math.min(0.99, Math.max(0.35, topScore / (topScore + medianScore)));
    }
  }

  // Find optimal phase offset for beat 0 within the first beat period
  const beatPeriodSec = 60 / bestBpm;
  const beatPeriodFrames = beatPeriodSec * frameRate;
  let bestPhaseFrames = 0;
  let bestPhaseScore = -1;

  const steps = Math.max(8, Math.round(beatPeriodFrames));
  for (let p = 0; p < steps; p++) {
    let score = 0;
    for (let k = p; k < flux.length; k += beatPeriodFrames) {
      const idx = Math.round(k);
      if (idx < flux.length) {
        score += flux[idx];
      }
    }
    if (score > bestPhaseScore) {
      bestPhaseScore = score;
      bestPhaseFrames = p;
    }
  }

  const firstBeatSec = bestPhaseFrames / frameRate;
  const beats: number[] = [];
  for (let t = firstBeatSec; t < durationSec; t += beatPeriodSec) {
    beats.push(Number(t.toFixed(4)));
  }

  const beatsPerBar = timeSignature === '3/4' ? 3 : timeSignature === '6/8' ? 6 : 4;
  const bars: number[] = [];
  for (let i = 0; i < beats.length; i += beatsPerBar) {
    bars.push(beats[i]);
  }

  return { bpm: bestBpm, confidence, beats, bars };
}

export interface PitchFrame {
  timeSec: number;
  freqHz: number;
  midi: number;
  confidence: number;
  rms: number;
}

export function freqToMidi(freq: number): number {
  return 69 + 12 * Math.log2(freq / 440);
}

export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Real YIN Pitch Detection (de Cheveigne & Kawahara 2002)
 */
export function detectYinPitchFrames(
  samples: Float32Array,
  sampleRate: number,
  sensitivity: number
): PitchFrame[] {
  const durationSec = samples.length / Math.max(1, sampleRate);
  const windowSize = 1024;
  const hopSize = durationSec > 420 ? 1024 : durationSec > 240 ? 768 : 512;
  const minFreq = 82; // E2
  const maxFreq = 1050; // C6
  const tauMin = Math.max(2, Math.floor(sampleRate / maxFreq));
  const tauMax = Math.min(Math.floor(windowSize / 2), Math.floor(sampleRate / minFreq));

  // Higher sensitivity -> accepts slightly noisier voicing threshold
  const yinThreshold = 0.12 + sensitivity * 0.14;

  const numFrames = Math.max(0, Math.floor((samples.length - windowSize) / hopSize));
  const rawFrames: PitchFrame[] = [];

  // Compute global 15th-percentile RMS to establish noise gate
  const frameRms = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const start = f * hopSize;
    let sumSq = 0;
    for (let i = 0; i < windowSize; i++) {
      const s = samples[start + i];
      sumSq += s * s;
    }
    frameRms[f] = Math.sqrt(sumSq / windowSize);
  }

  const sortedRms = Array.from(frameRms).sort((a, b) => a - b);
  const p95Rms = sortedRms[Math.floor(sortedRms.length * 0.95)] || 0.1;
  const energyGate = Math.max(0.004, p95Rms * (0.14 - sensitivity * 0.08));

  const diff = new Float32Array(tauMax + 1);
  const cmndf = new Float32Array(tauMax + 1);

  for (let f = 0; f < numFrames; f++) {
    const start = f * hopSize;
    const timeSec = (start + windowSize / 2) / sampleRate;
    const rms = frameRms[f];

    if (rms < energyGate) {
      rawFrames.push({ timeSec, freqHz: 0, midi: 0, confidence: 0, rms });
      continue;
    }

    diff.fill(0);
    for (let tau = 1; tau <= tauMax; tau++) {
      let sum = 0;
      for (let j = 0; j < tauMax; j++) {
        const delta = samples[start + j] - samples[start + j + tau];
        sum += delta * delta;
      }
      diff[tau] = sum;
    }

    cmndf[0] = 1;
    let runningSum = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      runningSum += diff[tau];
      cmndf[tau] = runningSum > 1e-9 ? (diff[tau] * tau) / runningSum : 1;
    }

    let tauEstimate = -1;
    for (let tau = tauMin; tau < tauMax; tau++) {
      if (cmndf[tau] < yinThreshold) {
        while (tau + 1 < tauMax && cmndf[tau + 1] < cmndf[tau]) {
          tau++;
        }
        tauEstimate = tau;
        break;
      }
    }

    // Fallback global minimum if strong periodic peak exists near threshold
    if (tauEstimate === -1) {
      let minVal = 1;
      let minTau = -1;
      for (let tau = tauMin; tau < tauMax; tau++) {
        if (cmndf[tau] < minVal) {
          minVal = cmndf[tau];
          minTau = tau;
        }
      }
      if (minVal < yinThreshold * 1.25) {
        tauEstimate = minTau;
      }
    }

    if (tauEstimate > 0) {
      // Parabolic interpolation
      let betterTau = tauEstimate;
      if (tauEstimate > 1 && tauEstimate < tauMax - 1) {
        const s0 = cmndf[tauEstimate - 1];
        const s1 = cmndf[tauEstimate];
        const s2 = cmndf[tauEstimate + 1];
        const denom = 2 * (2 * s1 - s2 - s0);
        if (Math.abs(denom) > 1e-6) {
          betterTau = tauEstimate + (s2 - s0) / denom;
        }
      }
      const freqHz = sampleRate / betterTau;
      const midi = freqToMidi(freqHz);
      const confidence = Math.max(0, Math.min(1, 1 - cmndf[tauEstimate]));
      if (midi >= 33 && midi <= 96) {
        rawFrames.push({ timeSec, freqHz, midi, confidence, rms });
        continue;
      }
    }

    rawFrames.push({ timeSec, freqHz: 0, midi: 0, confidence: 0, rms });
  }

  // 3-frame median filter on voiced MIDI values to stabilize single-frame glitches
  const medianFiltered = rawFrames.map((frame, i) => {
    if (frame.midi <= 0) return frame;
    const neighbors = [
      rawFrames[i - 1]?.midi || 0,
      frame.midi,
      rawFrames[i + 1]?.midi || 0,
    ].filter((m) => m > 0);
    if (neighbors.length === 3) {
      neighbors.sort((a, b) => a - b);
      const med = neighbors[1];
      return {
        ...frame,
        midi: med,
        freqHz: midiToFreq(med),
      };
    }
    return frame;
  });

  // Octave-jump continuity correction against local melodic contour
  const allVoiced = medianFiltered.filter((f) => f.midi > 0).map((f) => f.midi).sort((a, b) => a - b);
  const globalMedMidi = allVoiced.length > 0 ? allVoiced[Math.floor(allVoiced.length / 2)] : 60;

  const octaveFixed = medianFiltered.map((frame, idx) => {
    if (frame.midi <= 0) return frame;
    const localMidis: number[] = [];
    for (let j = Math.max(0, idx - 12); j <= Math.min(medianFiltered.length - 1, idx + 12); j++) {
      if (j !== idx && medianFiltered[j].midi > 0) {
        localMidis.push(medianFiltered[j].midi);
      }
    }
    const refMidi =
      localMidis.length >= 3
        ? [...localMidis].sort((a, b) => a - b)[Math.floor(localMidis.length / 2)]
        : globalMedMidi;

    const diff = frame.midi - refMidi;
    if (Math.abs(diff) >= 9.0) {
      const shifted = diff > 0 ? frame.midi - 12 : frame.midi + 12;
      if (shifted >= 36 && shifted <= 94 && Math.abs(shifted - refMidi) < Math.abs(diff) - 4.0) {
        return {
          ...frame,
          midi: shifted,
          freqHz: midiToFreq(shifted),
        };
      }
    }
    return frame;
  });

  return octaveFixed;
}

export function downsamplePitchContour(
  frames: PitchFrame[],
  maxPoints = 1400
): PitchContourPoint[] {
  const voiced = frames.filter((f) => f.midi > 0 && f.confidence >= 0.3);
  if (voiced.length === 0) return [];
  const stride = Math.max(1, Math.ceil(frames.length / maxPoints));
  const out: PitchContourPoint[] = [];
  for (let i = 0; i < frames.length; i += stride) {
    const slice = frames.slice(i, i + stride).filter((f) => f.midi > 0);
    if (slice.length === 0) continue;
    const midis = slice.map((s) => s.midi).sort((a, b) => a - b);
    const medMidi = midis[Math.floor(midis.length / 2)];
    const avgConf = slice.reduce((acc, s) => acc + s.confidence, 0) / slice.length;
    out.push({
      timeSec: Number(slice[Math.floor(slice.length / 2)].timeSec.toFixed(3)),
      midi: Number(medMidi.toFixed(2)),
      confidence: Number(avgConf.toFixed(2)),
    });
  }
  return out;
}

/**
 * Downsamples float audio into a compact 8kHz mono PCM16 WAV Buffer (max ~105s)
 * so Gemini can directly listen to the separated vocal melody & lyrics.
 */
export function encodeCompactVocalWav(
  samples: Float32Array,
  sampleRate: number,
  maxSec = 105
): Buffer {
  const targetSr = 8000;
  const maxSrcSamples = Math.min(samples.length, Math.floor(maxSec * sampleRate));
  const ratio = Math.max(1, sampleRate / targetSr);
  const outLen = Math.max(1, Math.floor(maxSrcSamples / ratio));

  // Normalize gently for clear vocal audibility
  let peak = 0;
  for (let i = 0; i < maxSrcSamples; i += 4) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  const gain = peak > 0.01 ? Math.min(4.0, 0.85 / peak) : 1;

  const buf = Buffer.alloc(44 + outLen * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + outLen * 2, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(targetSr, 24);
  buf.writeUInt32LE(targetSr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(outLen * 2, 40);

  for (let i = 0; i < outLen; i++) {
    const srcStart = Math.floor(i * ratio);
    const srcEnd = Math.min(maxSrcSamples, Math.max(srcStart + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = srcStart; j < srcEnd; j++) {
      sum += samples[j];
    }
    const v = Math.max(-1, Math.min(1, (sum / (srcEnd - srcStart)) * gain));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buf;
}

/**
 * Finds musical re-articulation split timestamps within [startSec, endSec]
 * by combining vocal RMS dips, spectral flux peaks, and F0 inflection points.
 */
export function findAcousticSplitTimes(
  startSec: number,
  endSec: number,
  parts: number,
  pitchFrames?: PitchFrame[],
  flux?: Float32Array,
  rms?: Float32Array,
  frameRate?: number,
  pitchContour?: PitchContourPoint[]
): number[] {
  const dur = endSec - startSec;
  if (parts <= 1 || dur < 0.12) return [];

  const minSeg = Math.min(0.06, (dur / parts) * 0.45);
  const splitTimes: number[] = [];
  let prevBoundary = startSec;

  // Compute reference RMS/flux scale inside the note window
  const hasFlux = Boolean(flux && rms && frameRate && frameRate > 0);
  let meanFlux = 0.001;
  let meanRms = 0.01;
  if (hasFlux && flux && rms && frameRate) {
    const fStart = Math.max(0, Math.floor(startSec * frameRate));
    const fEnd = Math.min(flux.length - 1, Math.ceil(endSec * frameRate));
    let sumF = 0;
    let sumR = 0;
    let cnt = 0;
    for (let f = fStart; f <= fEnd; f++) {
      sumF += flux[f];
      sumR += rms[f];
      cnt++;
    }
    if (cnt > 0) {
      meanFlux = Math.max(1e-5, sumF / cnt);
      meanRms = Math.max(1e-5, sumR / cnt);
    }
  }

  for (let k = 1; k < parts; k++) {
    const idealT = startSec + (dur * k) / parts;
    const searchHalfWin = Math.min(0.18, (dur / parts) * 0.34);
    const minAllowed = prevBoundary + minSeg;
    const maxAllowed = endSec - minSeg * (parts - k);
    if (minAllowed >= maxAllowed) break;

    const winStart = Math.max(minAllowed, idealT - searchHalfWin);
    const winEnd = Math.min(maxAllowed, idealT + searchHalfWin);

    let bestT = Math.max(minAllowed, Math.min(maxAllowed, idealT));
    let bestScore = -Infinity;

    if (hasFlux && flux && rms && frameRate) {
      const f0 = Math.max(1, Math.floor(winStart * frameRate));
      const f1 = Math.min(flux.length - 2, Math.ceil(winEnd * frameRate));
      for (let f = f0; f <= f1; f++) {
        const t = f / frameRate;
        const distPenalty = Math.abs(t - idealT) / Math.max(0.03, searchHalfWin);
        const fluxNorm = flux[f] / meanFlux;
        const rmsDip = Math.max(0, (meanRms - rms[f]) / meanRms);
        const score = fluxNorm * 0.9 + rmsDip * 1.15 - distPenalty * 0.35;
        if (score > bestScore) {
          bestScore = score;
          bestT = t;
        }
      }
    } else if (pitchFrames && pitchFrames.length > 3) {
      for (let i = 1; i < pitchFrames.length - 1; i++) {
        const pf = pitchFrames[i];
        if (pf.timeSec < winStart || pf.timeSec > winEnd) continue;
        const distPenalty = Math.abs(pf.timeSec - idealT) / Math.max(0.03, searchHalfWin);
        const rmsDip = pf.rms > 0 && pitchFrames[i - 1].rms > 0
          ? Math.max(0, (pitchFrames[i - 1].rms - pf.rms) / pitchFrames[i - 1].rms)
          : 0;
        const pitchStep =
          pf.midi > 0 && pitchFrames[i - 1].midi > 0
            ? Math.abs(pf.midi - pitchFrames[i - 1].midi)
            : 0;
        const score = rmsDip * 1.3 + pitchStep * 0.65 - distPenalty * 0.35;
        if (score > bestScore) {
          bestScore = score;
          bestT = pf.timeSec;
        }
      }
    } else if (pitchContour && pitchContour.length > 3) {
      for (let i = 1; i < pitchContour.length - 1; i++) {
        const pt = pitchContour[i];
        if (pt.timeSec < winStart || pt.timeSec > winEnd) continue;
        const distPenalty = Math.abs(pt.timeSec - idealT) / Math.max(0.03, searchHalfWin);
        const pitchStep = Math.abs(pitchContour[i + 1].midi - pitchContour[i - 1].midi);
        const score = pitchStep * 0.8 - distPenalty * 0.3;
        if (score > bestScore) {
          bestScore = score;
          bestT = pt.timeSec;
        }
      }
    }

    const clamped = Number(Math.max(minAllowed, Math.min(maxAllowed, bestT)).toFixed(4));
    splitTimes.push(clamped);
    prevBoundary = clamped;
  }

  return splitTimes;
}

function quantizeTime(timeSec: number, bpm: number, grid: QuantizeGrid): number {
  if (grid === 'none' || bpm <= 0) return timeSec;
  const beatSec = 60 / bpm;
  const stepSec =
    grid === '1/32'
      ? beatSec / 8
      : grid === '1/16'
      ? beatSec / 4
      : grid === '1/8'
      ? beatSec / 2
      : beatSec;
  return Math.round(timeSec / stepSec) * stepSec;
}

export function segmentF0ToNotes(
  frames: PitchFrame[],
  flux: Float32Array,
  fluxFrameRate: number,
  bpm: number,
  settings: AnalysisSettings,
  _hasLyrics = false
): UstNote[] {
  if (frames.length === 0) return [];

  const frameDt = frames.length > 1 ? frames[1].timeSec - frames[0].timeSec : 0.0232;
  // Respect minimum vocal syllable duration (>= 85ms) so sustained vowels aren't shattered into tiny 50ms blips
  const effectiveMinMs = Math.max(85, settings.minNoteDurationMs || 105);
  const minFrames = Math.max(3, Math.round(effectiveMinMs / 1000 / frameDt));

  // Precompute flux peaks
  const fluxMean = flux.reduce((acc, v) => acc + v, 0) / Math.max(1, flux.length);
  const fluxPeakThreshold = fluxMean * (2.8 - settings.sensitivity * 0.85);

  interface RawSeg {
    startIdx: number;
    endIdx: number;
    midis: number[];
    confs: number[];
    peakRms: number;
    minRms: number;
    hadDip: boolean;
  }

  const segments: RawSeg[] = [];
  let current: RawSeg | null = null;
  let unvoicedGap = 0;
  let pendingShiftFrames = 0;
  let pendingShiftDir = 0;

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (f.midi <= 0) {
      unvoicedGap++;
      pendingShiftFrames = 0;
      pendingShiftDir = 0;
      // Allow up to ~70ms brief unvoiced consonant dip inside a held syllable
      if (current && unvoicedGap >= 3) {
        segments.push(current);
        current = null;
      }
      continue;
    }

    unvoicedGap = 0;
    const fluxIdx = Math.min(flux.length - 1, Math.round(f.timeSec * fluxFrameRate));
    const isStrongOnset =
      fluxIdx > 1 &&
      fluxIdx < flux.length - 1 &&
      flux[fluxIdx] > fluxPeakThreshold * 1.25 &&
      flux[fluxIdx] >= flux[fluxIdx - 1] &&
      flux[fluxIdx] >= flux[fluxIdx + 1];

    if (!current) {
      current = {
        startIdx: i,
        endIdx: i,
        midis: [f.midi],
        confs: [f.confidence],
        peakRms: f.rms,
        minRms: f.rms,
        hadDip: false,
      };
      pendingShiftFrames = 0;
      pendingShiftDir = 0;
      continue;
    }

    // Track RMS valley for genuine repeated-note syllable re-articulation (ignore subtle vibrato tremolo)
    if (f.rms > current.peakRms) current.peakRms = f.rms;
    if (f.rms < current.minRms) {
      current.minRms = f.rms;
      if (current.minRms < current.peakRms * 0.40) {
        current.hadDip = true;
      }
    }
    const segLen = i - current.startIdx;
    const segDurSec = segLen * frameDt;
    const isRmsRebound =
      current.hadDip &&
      f.rms > current.minRms * 2.0 &&
      segLen >= minFrames &&
      segDurSec >= 0.20;

    // Running median MIDI of current segment
    const sortedM = [...current.midis].sort((a, b) => a - b);
    const curMidi = sortedM[Math.floor(sortedM.length / 2)];
    const delta = f.midi - curMidi;
    const pitchDiff = Math.abs(delta);

    // Vibrato-tolerant pitch change detection:
    // Natural vocal vibrato swings +-0.6..1.0 semitones over ~80ms, so only split on true melodic steps
    const shiftDir = delta >= 0 ? 1 : -1;
    if (pitchDiff >= 0.72) {
      if (shiftDir === pendingShiftDir) {
        pendingShiftFrames++;
      } else {
        pendingShiftDir = shiftDir;
        pendingShiftFrames = 1;
      }
    } else {
      pendingShiftFrames = 0;
      pendingShiftDir = 0;
    }

    const isPitchSplit =
      (pitchDiff >= 1.45 && segLen >= 2) ||
      (pitchDiff >= 0.88 && pendingShiftFrames >= 3) ||
      (pitchDiff >= 0.72 && pendingShiftFrames >= 4);
    const isArticulatedOnset =
      (isStrongOnset &&
        segLen >= Math.max(minFrames, 4) &&
        segDurSec >= 0.14 &&
        (pitchDiff >= 0.40 || f.rms > current.minRms * 1.35)) ||
      isRmsRebound;

    if (isPitchSplit || isArticulatedOnset) {
      segments.push(current);
      current = {
        startIdx: i,
        endIdx: i,
        midis: [f.midi],
        confs: [f.confidence],
        peakRms: f.rms,
        minRms: f.rms,
        hadDip: false,
      };
      pendingShiftFrames = 0;
      pendingShiftDir = 0;
    } else {
      current.endIdx = i;
      current.midis.push(f.midi);
      current.confs.push(f.confidence);
    }
  }
  if (current) {
    segments.push(current);
  }

  // Merge short gaps (<= 85ms) between adjacent segments on same or +-1 semitone pitch plateau
  const bridgedSegments: RawSeg[] = [];
  for (const seg of segments) {
    const len = seg.endIdx - seg.startIdx + 1;
    if (len < Math.max(2, Math.floor(minFrames * 0.7))) continue;

    if (bridgedSegments.length > 0) {
      const prev = bridgedSegments[bridgedSegments.length - 1];
      const gapSec = frames[seg.startIdx].timeSec - frames[prev.endIdx].timeSec - frameDt;
      const prevM = [...prev.midis].sort((a, b) => a - b)[Math.floor(prev.midis.length / 2)];
      const curM = [...seg.midis].sort((a, b) => a - b)[Math.floor(seg.midis.length / 2)];
      const prevLen = prev.endIdx - prev.startIdx + 1;
      const samePitch = Math.round(prevM) === Math.round(curM);
      const microWobbleJoin =
        Math.abs(prevM - curM) <= 1.15 && (len < minFrames + 1 || prevLen < minFrames + 1);
      if (gapSec <= 0.085 && (samePitch || microWobbleJoin)) {
        prev.endIdx = seg.endIdx;
        prev.midis.push(...seg.midis);
        prev.confs.push(...seg.confs);
        prev.peakRms = Math.max(prev.peakRms, seg.peakRms);
        continue;
      }
    }
    bridgedSegments.push({
      startIdx: seg.startIdx,
      endIdx: seg.endIdx,
      midis: [...seg.midis],
      confs: [...seg.confs],
      peakRms: seg.peakRms,
      minRms: seg.minRms,
      hadDip: seg.hadDip,
    });
  }

  let notes: UstNote[] = [];
  const stepSec =
    settings.quantizeGrid === '1/32'
      ? 60 / bpm / 8
      : settings.quantizeGrid === '1/16'
      ? 60 / bpm / 4
      : settings.quantizeGrid === '1/8'
      ? 60 / bpm / 2
      : settings.quantizeGrid === '1/4'
      ? 60 / bpm
      : 0.08;

  const minAllowedDur = Math.max(0.085, effectiveMinMs / 1000);
  const minConfGate = Math.max(0.28, 0.44 - settings.sensitivity * 0.16);

  for (let idx = 0; idx < bridgedSegments.length; idx++) {
    const seg = bridgedSegments[idx];
    const len = seg.endIdx - seg.startIdx + 1;
    if (len < minFrames) continue;

    const sortedM = [...seg.midis].sort((a, b) => a - b);
    const medianMidi = Math.round(sortedM[Math.floor(sortedM.length / 2)]);
    const avgConf = seg.confs.reduce((a, b) => a + b, 0) / seg.confs.length;
    if (avgConf < minConfGate) continue;

    const rawStart = Math.max(0, frames[seg.startIdx].timeSec - frameDt * 0.5);
    const rawEnd = Math.max(rawStart + minAllowedDur, frames[seg.endIdx].timeSec + frameDt * 0.5);
    const rawDur = rawEnd - rawStart;

    let startSec = rawStart;
    let endSec = rawEnd;

    if (settings.quantizeGrid !== 'none') {
      startSec = Math.round(rawStart / stepSec) * stepSec;
      endSec = quantizeTime(rawEnd, bpm, settings.quantizeGrid);
      // Never quantize a sustained note noticeably shorter than its sung vocal duration
      const minPreservedDur = Math.max(minAllowedDur, rawDur * 0.86);
      if (endSec - startSec < minPreservedDur) {
        const steps = Math.max(1, Math.round(Math.max(rawDur, minAllowedDur) / stepSec));
        endSec = startSec + steps * stepSec;
      }
      if (endSec - startSec < minAllowedDur) {
        endSec = startSec + minAllowedDur;
      }
    }

    startSec = Math.max(0, Number(startSec.toFixed(4)));
    endSec = Math.max(startSec + minAllowedDur, Number(endSec.toFixed(4)));

    // Prevent overlap with previous note while preserving note length ratio
    if (notes.length > 0) {
      const prev = notes[notes.length - 1];
      if (startSec < prev.endSec) {
        if (prev.endSec - startSec < 0.14 && startSec - prev.startSec >= minAllowedDur) {
          prev.endSec = startSec;
        } else {
          startSec = prev.endSec;
          if (endSec - startSec < minAllowedDur) {
            endSec = Number((startSec + Math.max(minAllowedDur, rawDur * 0.9)).toFixed(4));
          }
        }
      }
    }

    const clampedMidi = Math.max(36, Math.min(96, medianMidi));
    const prevNote = notes[notes.length - 1];
    const phraseId =
      prevNote && startSec - prevNote.endSec <= 0.35
        ? prevNote.phraseId || 'phrase-1'
        : `phrase-${notes.length + 1}`;

    notes.push({
      id: `note-${notes.length + 1}-${Math.round(startSec * 1000)}`,
      startSec,
      endSec,
      midi: clampedMidi,
      lyric: 'la',
      pronunciation: 'la',
      alias: 'la',
      frequencyHz: Number(midiToFreq(clampedMidi).toFixed(2)),
      confidence: Number(avgConf.toFixed(2)),
      phraseId,
      originalMidi: clampedMidi,
      originalStartSec: startSec,
      originalEndSec: endSec,
      velocity: 100,
      intensity: 100,
      modulation: 0,
      preUtterance: 0,
      voiceOverlap: 0,
      flags: '',
      envelope: '0,5,35,0,100,100,0',
      pbs: '-25;0',
      pbw: '50',
      pby: '0',
    });
  }

  // Post-segmentation consolidation: absorb tiny <115ms pitch-wobble/scoop fragments into adjacent sustained notes
  notes = consolidateShortFragments(notes, minAllowedDur);

  return notes;
}

export function consolidateShortFragments(
  inputNotes: UstNote[],
  minAllowedDur = 0.085
): UstNote[] {
  if (inputNotes.length <= 1) return inputNotes;
  const working = inputNotes.map((n) => ({ ...n })).sort((a, b) => a.startSec - b.startSec);
  const fragThresh = Math.max(0.115, minAllowedDur * 1.15);

  let changed = true;
  let guard = 0;
  while (changed && guard < 8) {
    changed = false;
    guard++;
    const nextList: UstNote[] = [];

    for (let i = 0; i < working.length; i++) {
      const cur = working[i];
      const curDur = cur.endSec - cur.startSec;

      if (nextList.length > 0) {
        const prev = nextList[nextList.length - 1];
        const prevDur = prev.endSec - prev.startSec;
        const gap = cur.startSec - prev.endSec;
        const pitchDiff = Math.abs(cur.midi - prev.midi);

        if (gap <= 0.06 && (curDur < fragThresh || prevDur < fragThresh) && pitchDiff <= 1) {
          const mergedDurPrev = prevDur * (prev.confidence ?? 0.6);
          const mergedDurCur = curDur * (cur.confidence ?? 0.6);
          const domMidi = mergedDurPrev >= mergedDurCur ? prev.midi : cur.midi;
          prev.endSec = Math.max(prev.endSec, cur.endSec);
          prev.originalEndSec = prev.endSec;
          prev.midi = domMidi;
          prev.originalMidi = domMidi;
          prev.frequencyHz = Number(midiToFreq(domMidi).toFixed(2));
          prev.confidence = Number(Math.max(prev.confidence ?? 0.5, cur.confidence ?? 0.5).toFixed(2));
          changed = true;
          continue;
        }
      }

      // Drop isolated weak micro-blips < 90ms
      if (curDur < 0.09 && (cur.confidence ?? 0.5) < 0.58) {
        const prevGap = nextList.length > 0 ? cur.startSec - nextList[nextList.length - 1].endSec : 99;
        const nextGap = i + 1 < working.length ? working[i + 1].startSec - cur.endSec : 99;
        if (prevGap > 0.08 && nextGap > 0.08) {
          changed = true;
          continue;
        }
      }

      nextList.push(cur);
    }

    working.length = 0;
    working.push(...nextList);
  }

  return working.map((n, idx) => ({
    ...n,
    id: `note-${idx + 1}-${Math.round(n.startSec * 1000)}`,
  }));
}

export function computeWaveformPeaks(
  mixSamples: Float32Array,
  vocalSamples: Float32Array,
  instSamples: Float32Array | null = null,
  buckets = 1000
): WaveformPeak[] {
  const total = mixSamples.length;
  if (total === 0) return [];
  const actualBuckets = Math.min(buckets, total);
  const blockSize = Math.floor(total / actualBuckets);
  const peaks: WaveformPeak[] = [];

  for (let b = 0; b < actualBuckets; b++) {
    const start = b * blockSize;
    const end = b === actualBuckets - 1 ? total : start + blockSize;
    let min = 1;
    let max = -1;
    let vocalSumSq = 0;
    let instSumSq = 0;

    for (let i = start; i < end; i++) {
      const s = mixSamples[i];
      if (s < min) min = s;
      if (s > max) max = s;
      const v = vocalSamples[i] ?? s;
      vocalSumSq += v * v;
      if (instSamples) {
        const inst = instSamples[i] ?? 0;
        instSumSq += inst * inst;
      }
    }

    const len = Math.max(1, end - start);
    const vocalRms = Math.sqrt(vocalSumSq / len);
    const instRms = instSamples ? Math.sqrt(instSumSq / len) : 0;
    peaks.push({
      min: Number(min.toFixed(4)),
      max: Number(max.toFixed(4)),
      vocalEnergy: Number(Math.min(1, vocalRms * 3.2).toFixed(4)),
      instEnergy: instSamples ? Number(Math.min(1, instRms * 2.8).toFixed(4)) : undefined,
    });
  }

  return peaks;
}

const SECTION_COLORS: Record<SectionCategory, string> = {
  intro: '#475569',
  verse: '#3B82F6',
  'pre-chorus': '#6366F1',
  chorus: '#8B5CF6',
  interlude: '#64748B',
  bridge: '#0EA5E9',
  'final-chorus': '#A855F7',
  outro: '#334155',
};

export function suggestSectionsFromAudio(
  durationSec: number,
  bars: number[],
  vocalSamples: Float32Array,
  sampleRate: number
): MusicSection[] {
  if (durationSec <= 0) return [];

  const template: {
    name: string;
    category: SectionCategory;
    weight: number;
    allowVocals: boolean;
    repeatGroup?: string;
  }[] =
    durationSec < 45
      ? [
          { name: 'INTRO', category: 'intro', weight: 0.14, allowVocals: false },
          { name: 'VERSE 1', category: 'verse', weight: 0.32, allowVocals: true },
          { name: 'CHORUS 1', category: 'chorus', weight: 0.40, allowVocals: true, repeatGroup: 'chorus' },
          { name: 'OUTRO', category: 'outro', weight: 0.14, allowVocals: false },
        ]
      : durationSec < 110
      ? [
          { name: 'INTRO', category: 'intro', weight: 0.08, allowVocals: false },
          { name: 'VERSE 1', category: 'verse', weight: 0.20, allowVocals: true },
          { name: 'PRE-CHORUS 1', category: 'pre-chorus', weight: 0.14, allowVocals: true },
          { name: 'CHORUS 1', category: 'chorus', weight: 0.24, allowVocals: true, repeatGroup: 'chorus' },
          { name: 'INTERLUDE', category: 'interlude', weight: 0.08, allowVocals: false },
          { name: 'CHORUS 2', category: 'chorus', weight: 0.18, allowVocals: true, repeatGroup: 'chorus' },
          { name: 'OUTRO', category: 'outro', weight: 0.08, allowVocals: false },
        ]
      : [
          { name: 'INTRO', category: 'intro', weight: 0.06, allowVocals: false },
          { name: 'VERSE 1', category: 'verse', weight: 0.12, allowVocals: true },
          { name: 'PRE-CHORUS 1', category: 'pre-chorus', weight: 0.08, allowVocals: true },
          { name: 'CHORUS 1', category: 'chorus', weight: 0.13, allowVocals: true, repeatGroup: 'chorus' },
          { name: 'INTERLUDE', category: 'interlude', weight: 0.06, allowVocals: false },
          { name: 'VERSE 2', category: 'verse', weight: 0.12, allowVocals: true },
          { name: 'PRE-CHORUS 2', category: 'pre-chorus', weight: 0.08, allowVocals: true },
          { name: 'CHORUS 2', category: 'chorus', weight: 0.12, allowVocals: true, repeatGroup: 'chorus' },
          { name: 'BRIDGE', category: 'bridge', weight: 0.08, allowVocals: true },
          { name: 'FINAL CHORUS', category: 'final-chorus', weight: 0.10, allowVocals: true, repeatGroup: 'chorus' },
          { name: 'OUTRO', category: 'outro', weight: 0.05, allowVocals: false },
        ];

  const snapToBar = (targetSec: number) => {
    if (bars.length < 2) return targetSec;
    let nearest = bars[0];
    let minD = Math.abs(targetSec - nearest);
    for (const b of bars) {
      const d = Math.abs(targetSec - b);
      if (d < minD) {
        minD = d;
        nearest = b;
      }
    }
    return nearest;
  };

  const windowSec = 0.5;
  const winLen = Math.max(1, Math.floor(windowSec * sampleRate));
  const winRms: number[] = [];
  for (let start = 0; start < vocalSamples.length; start += winLen) {
    const end = Math.min(vocalSamples.length, start + winLen);
    let sumSq = 0;
    for (let i = start; i < end; i += 4) {
      sumSq += vocalSamples[i] * vocalSamples[i];
    }
    winRms.push(Math.sqrt(sumSq / Math.max(1, (end - start) / 4)));
  }
  const sortedWinRms = [...winRms].sort((a, b) => a - b);
  const vocalP75 = sortedWinRms[Math.floor(sortedWinRms.length * 0.75)] || 0.05;
  const vocalThresh = Math.max(0.006, vocalP75 * 0.34);

  // Detect real vocal entry (intro end) & vocal exit (outro start)
  const firstActiveWin = winRms.findIndex((r) => r >= vocalThresh);
  let lastActiveWin = winRms.length - 1;
  while (lastActiveWin > 0 && winRms[lastActiveWin] < vocalThresh) {
    lastActiveWin--;
  }
  const detectedIntroEnd =
    firstActiveWin > 1 ? snapToBar(Math.min(durationSec * 0.28, firstActiveWin * windowSec)) : -1;
  const detectedOutroStart =
    lastActiveWin < winRms.length - 2
      ? snapToBar(Math.max(durationSec * 0.72, (lastActiveWin + 1) * windowSec))
      : -1;

  const sections: MusicSection[] = [];
  let cursor = 0;

  for (let i = 0; i < template.length; i++) {
    const item = template[i];
    const isLast = i === template.length - 1;
    let endSec = isLast ? durationSec : snapToBar(cursor + durationSec * item.weight);

    if (i === 0 && item.category === 'intro' && detectedIntroEnd > 0.8 && detectedIntroEnd < durationSec * 0.3) {
      endSec = detectedIntroEnd;
    }
    if (
      i === template.length - 2 &&
      template[i + 1]?.category === 'outro' &&
      detectedOutroStart > cursor + 1.0 &&
      detectedOutroStart < durationSec - 0.8
    ) {
      endSec = detectedOutroStart;
    }

    // Ensure strictly increasing boundaries
    if (!isLast && endSec <= cursor + 1.0) {
      endSec = Math.min(durationSec, cursor + durationSec * item.weight);
    }
    if (isLast) {
      endSec = durationSec;
    }

    // Check actual vocal energy inside section: if an intro/interlude/outro actually has strong singing, allowVocals
    const startIdx = Math.floor(cursor * sampleRate);
    const endIdx = Math.min(vocalSamples.length, Math.floor(endSec * sampleRate));
    let sumSq = 0;
    for (let s = startIdx; s < endIdx; s += 16) {
      sumSq += vocalSamples[s] * vocalSamples[s];
    }
    const rms = Math.sqrt(sumSq / Math.max(1, (endIdx - startIdx) / 16));
    const allowVocals =
      item.allowVocals || (item.category !== 'intro' && item.category !== 'interlude' && rms > vocalP75 * 0.65);

    sections.push({
      id: `sec-${i + 1}`,
      name: item.name,
      category: item.category,
      startSec: Number(cursor.toFixed(3)),
      endSec: Number(endSec.toFixed(3)),
      color: SECTION_COLORS[item.category],
      allowVocals,
      repeatGroup: item.repeatGroup,
    });

    cursor = endSec;
  }

  return sections;
}

/**
 * Samples the nearest confident voiced MIDI pitch from detected vocal F0 around target timeSec.
 */
export function sampleVocalPitchAtTime(
  timeSec: number,
  pitchFrames?: PitchFrame[],
  pitchContour?: PitchContourPoint[],
  fallbackMidi = 60
): number {
  const candidates: Array<{ midi: number; weight: number }> = [];

  if (pitchFrames && pitchFrames.length > 0) {
    for (const pf of pitchFrames) {
      if (pf.midi <= 0 || pf.confidence < 0.25) continue;
      const dt = Math.abs(pf.timeSec - timeSec);
      if (dt <= 0.45) {
        candidates.push({
          midi: pf.midi,
          weight: pf.confidence / (0.04 + dt),
        });
      }
    }
  }

  if (candidates.length === 0 && pitchContour && pitchContour.length > 0) {
    for (const pt of pitchContour) {
      if (pt.midi <= 0) continue;
      const dt = Math.abs(pt.timeSec - timeSec);
      if (dt <= 0.75) {
        candidates.push({
          midi: pt.midi,
          weight: Math.max(0.2, pt.confidence) / (0.06 + dt),
        });
      }
    }
  }

  if (candidates.length === 0) {
    return Math.max(36, Math.min(96, Math.round(fallbackMidi)));
  }

  let weightedMidi = 0;
  let totalW = 0;
  for (const c of candidates) {
    weightedMidi += c.midi * c.weight;
    totalW += c.weight;
  }
  const est = totalW > 0 ? weightedMidi / totalW : fallbackMidi;
  return Math.max(36, Math.min(96, Math.round(est)));
}

/**
 * Finds active vocal singing windows inside [rangeStart, rangeEnd] using vocal RMS and F0 activity.
 */
export function findActiveVocalWindowsInRange(
  rangeStart: number,
  rangeEnd: number,
  pitchFrames?: PitchFrame[],
  vocalFlux?: { rms: Float32Array; frameRate: number }
): Array<{ startSec: number; endSec: number }> {
  if (rangeEnd - rangeStart < 0.08) return [];

  const windows: Array<{ startSec: number; endSec: number }> = [];

  if (vocalFlux && vocalFlux.rms.length > 0 && vocalFlux.frameRate > 0) {
    const { rms, frameRate } = vocalFlux;
    const fStart = Math.max(0, Math.floor(rangeStart * frameRate));
    const fEnd = Math.min(rms.length - 1, Math.ceil(rangeEnd * frameRate));
    let peak = 0;
    for (let f = fStart; f <= fEnd; f++) {
      if (rms[f] > peak) peak = rms[f];
    }
    const thresh = Math.max(0.005, peak * 0.2);
    let curStart: number | null = null;
    let silentCount = 0;
    const maxSilentFrames = Math.max(2, Math.round(0.14 * frameRate));

    for (let f = fStart; f <= fEnd; f++) {
      const t = f / frameRate;
      if (rms[f] >= thresh) {
        if (curStart === null) curStart = t;
        silentCount = 0;
      } else if (curStart !== null) {
        silentCount++;
        if (silentCount >= maxSilentFrames) {
          const endT = Math.max(curStart + 0.08, (f - silentCount) / frameRate);
          windows.push({ startSec: curStart, endSec: endT });
          curStart = null;
          silentCount = 0;
        }
      }
    }
    if (curStart !== null) {
      windows.push({ startSec: curStart, endSec: Math.max(curStart + 0.08, rangeEnd) });
    }
  } else if (pitchFrames && pitchFrames.length > 0) {
    let curStart: number | null = null;
    let lastVoiced = rangeStart;
    for (const pf of pitchFrames) {
      if (pf.timeSec < rangeStart || pf.timeSec > rangeEnd) continue;
      if (pf.midi > 0) {
        if (curStart === null) curStart = pf.timeSec;
        lastVoiced = pf.timeSec;
      } else if (curStart !== null && pf.timeSec - lastVoiced > 0.18) {
        windows.push({ startSec: curStart, endSec: Math.max(curStart + 0.08, lastVoiced) });
        curStart = null;
      }
    }
    if (curStart !== null) {
      windows.push({ startSec: curStart, endSec: Math.max(curStart + 0.08, lastVoiced) });
    }
  }

  const valid = windows.filter((w) => w.endSec - w.startSec >= 0.08);
  if (valid.length > 0) return valid;

  const pad = Math.min(0.15, (rangeEnd - rangeStart) * 0.08);
  return [{ startSec: rangeStart + pad, endSec: Math.max(rangeStart + pad + 0.1, rangeEnd - pad) }];
}

/**
 * Summarizes detected vocal energy windows + F0 MIDI keyframes for multimodal AI cross-referencing.
 */
export function summarizeVocalPitchTimeline(
  durationSec: number,
  pitchFrames?: PitchFrame[],
  pitchContour?: PitchContourPoint[],
  vocalFlux?: { rms: Float32Array; frameRate: number }
): {
  activeWindows: Array<{ s: number; e: number; midi: number }>;
  pitchKeyframes: Array<{ t: number; m: number }>;
} {
  const activeWindowsRaw = findActiveVocalWindowsInRange(0, durationSec, pitchFrames, vocalFlux);
  const activeWindows = activeWindowsRaw.slice(0, 60).map((w) => ({
    s: Number(w.startSec.toFixed(2)),
    e: Number(w.endSec.toFixed(2)),
    midi: sampleVocalPitchAtTime((w.startSec + w.endSec) / 2, pitchFrames, pitchContour, 60),
  }));

  const pitchKeyframes: Array<{ t: number; m: number }> = [];
  if (pitchContour && pitchContour.length > 0) {
    const stride = Math.max(1, Math.ceil(pitchContour.length / 160));
    for (let i = 0; i < pitchContour.length; i += stride) {
      const pt = pitchContour[i];
      if (pt.midi > 0) {
        pitchKeyframes.push({
          t: Number(pt.timeSec.toFixed(2)),
          m: Math.round(pt.midi),
        });
      }
    }
  }
  return { activeWindows, pitchKeyframes };
}

