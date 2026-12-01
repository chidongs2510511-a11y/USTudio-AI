/**
 * Converts a browser-decoded AudioBuffer into a compact 16-bit PCM WAV File
 * while preserving stereo (L/R) channels when present so the server can run
 * true Stereo Mid-Side STFT vocal/accompaniment separation without hitting
 * HTTP upload size limits.
 */
export function audioBufferToCompactWavFile(
  buffer: AudioBuffer,
  originalName: string
): File {
  const duration = Math.max(0.01, buffer.duration);
  const outChannels = buffer.numberOfChannels >= 2 ? 2 : 1;

  // Keep encoded WAV well under 24 MB regardless of track duration
  const maxBytes = 23 * 1024 * 1024;
  const maxRateForBudget = Math.floor(maxBytes / (duration * outChannels * 2));
  const targetSampleRate = Math.max(
    11025,
    Math.min(22050, maxRateForBudget >= 22050 ? 22050 : maxRateForBudget >= 16000 ? 16000 : 12000)
  );

  const srcRate = buffer.sampleRate;
  const srcLen = buffer.length;
  const leftSrc = buffer.getChannelData(0);
  const rightSrc =
    outChannels === 2 ? buffer.getChannelData(1) : buffer.getChannelData(0);

  const outLen = Math.max(1, Math.floor((srcLen * targetSampleRate) / srcRate));
  const dataBytes = outLen * outChannels * 2;
  const arrayBuffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(arrayBuffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, outChannels, true);
  view.setUint32(24, targetSampleRate, true);
  view.setUint32(28, targetSampleRate * outChannels * 2, true);
  view.setUint16(32, outChannels * 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  const ratio = srcRate / targetSampleRate;
  let offset = 44;

  const toInt16 = (v: number) => {
    const clamped = Math.max(-1, Math.min(1, v));
    return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  };

  for (let i = 0; i < outLen; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(srcLen - 1, idx0 + 1);
    const frac = srcPos - idx0;

    const lSample = leftSrc[idx0] * (1 - frac) + leftSrc[idx1] * frac;
    view.setInt16(offset, toInt16(lSample), true);
    offset += 2;

    if (outChannels === 2) {
      const rSample = rightSrc[idx0] * (1 - frac) + rightSrc[idx1] * frac;
      view.setInt16(offset, toInt16(rSample), true);
      offset += 2;
    }
  }

  const baseName = originalName.replace(/\.[^.]+$/, '') || 'audio';
  return new File([arrayBuffer], `${baseName}.wav`, { type: 'audio/wav' });
}
