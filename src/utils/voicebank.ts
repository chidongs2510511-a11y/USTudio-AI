import JSZip from 'jszip';
import type { UstNote } from '../types/ust';

export interface OtoEntry {
  id: string;
  alias: string;
  wavPath: string;
  wavDisplayName: string;
  offsetMs: number;
  consonantMs: number;
  cutoffMs: number;
  preutteranceMs: number;
  overlapMs: number;
  pitchHintMidi?: number;
}

export interface DecodedVoiceSample {
  buffer: AudioBuffer;
  baseMidi: number;
}

export interface LoadedVoicebank {
  name: string;
  fileName: string;
  entries: OtoEntry[];
  aliasMap: Map<string, OtoEntry[]>;
  wavBuffers: Map<string, ArrayBuffer>;
  decodedCache: Map<string, DecodedVoiceSample>;
  otoCount: number;
  wavCount: number;
}

const NOTE_NAME_SEMITONES: Record<string, number> = {
  C: 0,
  'C#': 1,
  DB: 1,
  D: 2,
  'D#': 3,
  EB: 3,
  E: 4,
  F: 5,
  'F#': 6,
  GB: 6,
  G: 7,
  'G#': 8,
  AB: 8,
  A: 9,
  'A#': 10,
  BB: 10,
  B: 11,
};

function parsePitchTagToMidi(text: string): number | undefined {
  const m = text.match(/(?:_|^|\s|\/)([A-G][#b]?)([1-7])(?:\s|$|_|\/|\.|$)/i);
  if (!m) {
    // Also check trailing suffix like あC4 or あA#3
    const m2 = text.match(/([A-G][#b]?)([2-6])$/i);
    if (!m2) return undefined;
    const semi = NOTE_NAME_SEMITONES[m2[1].toUpperCase()];
    const oct = Number.parseInt(m2[2], 10);
    if (semi === undefined || !Number.isFinite(oct)) return undefined;
    return (oct + 1) * 12 + semi;
  }
  const semi = NOTE_NAME_SEMITONES[m[1].toUpperCase()];
  const oct = Number.parseInt(m[2], 10);
  if (semi === undefined || !Number.isFinite(oct)) return undefined;
  return (oct + 1) * 12 + semi;
}

function scoreDecodedText(str: string): number {
  let score = 0;
  for (const ch of str) {
    const code = ch.charCodeAt(0);
    if (code === 0xfffd) {
      score -= 10;
    } else if (
      (code >= 0x3040 && code <= 0x30ff) || // Hiragana/Katakana
      (code >= 0xac00 && code <= 0xd7a3) || // Hangul
      (code >= 0x20 && code <= 0x7e)
    ) {
      score += 2;
    } else if (code >= 0x4e00 && code <= 0x9faf) {
      score += 1;
    }
  }
  return score;
}

function decodeBytesSmart(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    let sjis = '';
    let euckr = '';
    try {
      sjis = new TextDecoder('shift_jis').decode(bytes);
    } catch {
      sjis = '';
    }
    try {
      euckr = new TextDecoder('euc-kr').decode(bytes);
    } catch {
      euckr = '';
    }
    if (sjis && (!euckr || scoreDecodedText(sjis) >= scoreDecodedText(euckr))) {
      return sjis;
    }
    if (euckr) return euckr;
    return new TextDecoder('utf-8').decode(bytes);
  }
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

function stripPitchSuffix(alias: string): string {
  return alias.replace(/[A-G][#b]?[2-6]$/i, '').trim();
}

function addAliasEntry(map: Map<string, OtoEntry[]>, key: string, entry: OtoEntry) {
  const clean = key.trim();
  if (!clean) return;
  const list = map.get(clean) || [];
  list.push(entry);
  map.set(clean, list);

  const lower = clean.toLowerCase();
  if (lower !== clean) {
    const lList = map.get(lower) || [];
    lList.push(entry);
    map.set(lower, lList);
  }
}

const ROMAJI_TO_HIRAGANA: Record<string, string> = {
  a: 'あ', i: 'い', u: 'う', e: 'え', o: 'お',
  ka: 'か', ki: 'き', ku: 'く', ke: 'け', ko: 'こ',
  sa: 'さ', shi: 'し', si: 'し', su: 'す', se: 'せ', so: 'そ',
  ta: 'た', chi: 'ち', ti: 'ち', tsu: 'つ', tu: 'つ', te: 'て', to: 'と',
  na: 'な', ni: 'に', nu: 'ぬ', ne: 'ね', no: 'の',
  ha: 'は', hi: 'ひ', fu: 'ふ', hu: 'ふ', he: 'へ', ho: 'ほ',
  ma: 'ま', mi: 'み', mu: 'む', me: 'め', mo: 'も',
  ya: 'や', yu: 'ゆ', yo: 'よ',
  ra: 'ら', ri: 'り', ru: 'る', re: 'れ', ro: 'ろ',
  la: 'ら', li: 'り', lu: 'る', le: 'れ', lo: 'ろ',
  wa: 'わ', wo: 'を', n: 'ん',
  ga: 'が', gi: 'ぎ', gu: 'ぐ', ge: 'げ', go: 'ご',
  za: 'ざ', ji: 'じ', zi: 'じ', zu: 'ず', ze: 'ぜ', zo: 'ぞ',
  da: 'だ', de: 'で', do: 'ど',
  ba: 'ば', bi: 'び', bu: 'ぶ', be: 'べ', bo: 'ぼ',
  pa: 'ぱ', pi: 'ぴ', pu: 'ぷ', pe: 'ぺ', po: 'ぽ',
  kya: 'きゃ', kyu: 'きゅ', kyo: 'きょ',
  sha: 'しゃ', shu: 'しゅ', sho: 'しょ',
  cha: 'ちゃ', chu: 'ちゅ', cho: 'ちょ',
  nya: 'にゃ', nyu: 'にゅ', nyo: 'にょ',
  hya: 'ひゃ', hyu: 'ひゅ', hyo: 'ひょ',
  mya: 'みゃ', myu: 'みゅ', myo: 'みょ',
  rya: 'りゃ', ryu: 'りゅ', ryo: 'りょ',
  ja: 'じゃ', ju: 'じゅ', jo: 'じょ',
};

const HIRAGANA_TO_ROMAJI: Record<string, string> = Object.fromEntries(
  Object.entries(ROMAJI_TO_HIRAGANA).map(([r, h]) => [h, r])
);

function parseOtoIniContent(
  content: string,
  dirPrefix: string,
  wavLookup: Map<string, string>
): OtoEntry[] {
  const entries: OtoEntry[] = [];
  const lines = content.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx].trim();
    if (!rawLine || rawLine.startsWith('#') || rawLine.startsWith(';')) continue;
    const eqIdx = rawLine.indexOf('=');
    if (eqIdx < 0) continue;

    const wavNameRaw = rawLine.slice(0, eqIdx).trim();
    const rest = rawLine.slice(eqIdx + 1);
    const parts = rest.split(',');
    const wavRel = normalizePath(dirPrefix ? `${dirPrefix}/${wavNameRaw}` : wavNameRaw);
    const baseWavName = wavNameRaw.replace(/\\/g, '/').split('/').pop()?.toLowerCase() || '';

    const resolvedWavPath =
      wavLookup.get(wavRel) ||
      wavLookup.get(normalizePath(wavNameRaw)) ||
      wavLookup.get(baseWavName);
    if (!resolvedWavPath) continue;

    const fallbackAlias = wavNameRaw.replace(/\.wav$/i, '').replace(/^_+/, '');
    const alias = (parts[0] || '').trim() || fallbackAlias;
    const offsetMs = Number.parseFloat(parts[1] || '0') || 0;
    const consonantMs = Math.max(0, Number.parseFloat(parts[2] || '80') || 80);
    const cutoffMs = Number.parseFloat(parts[3] || '-250');
    const preutteranceMs = Number.parseFloat(parts[4] || '40') || 0;
    const overlapMs = Number.parseFloat(parts[5] || '15') || 0;

    const pitchHintMidi =
      parsePitchTagToMidi(alias) ??
      parsePitchTagToMidi(dirPrefix) ??
      parsePitchTagToMidi(wavNameRaw);

    entries.push({
      id: `oto-${idx}-${resolvedWavPath}`,
      alias,
      wavPath: resolvedWavPath,
      wavDisplayName: wavNameRaw,
      offsetMs: Math.max(0, offsetMs),
      consonantMs,
      cutoffMs: Number.isFinite(cutoffMs) ? cutoffMs : -250,
      preutteranceMs: Math.max(0, preutteranceMs),
      overlapMs: Math.max(0, overlapMs),
      pitchHintMidi,
    });
  }

  return entries;
}

export async function loadVoicebankFromZip(file: File): Promise<LoadedVoicebank> {
  const zipBuf = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(zipBuf, {
    decodeFileName: (bytes) => {
      if (typeof bytes === 'string') return bytes;
      if (Array.isArray(bytes)) return bytes.join('');
      return decodeBytesSmart(new Uint8Array(bytes));
    },
  });

  const wavBuffers = new Map<string, ArrayBuffer>();
  const wavLookup = new Map<string, string>(); // full normalized path & basename -> canonical wavPath
  const otoFiles: Array<{ dir: string; text: string }> = [];
  let bankName = file.name.replace(/\.zip$/i, '') || 'UTAU Voicebank';

  const promises: Array<Promise<void>> = [];

  zip.forEach((relativePath, entry) => {
    if (entry.dir) return;
    const norm = normalizePath(relativePath);
    const baseName = norm.split('/').pop() || '';
    if (baseName.startsWith('._')) return;

    if (norm.endsWith('.wav')) {
      promises.push(
        entry.async('arraybuffer').then((ab) => {
          wavBuffers.set(norm, ab);
          wavLookup.set(norm, norm);
          if (!wavLookup.has(baseName)) {
            wavLookup.set(baseName, norm);
          }
        })
      );
    } else if (baseName === 'oto.ini') {
      const dir = norm.includes('/') ? norm.slice(0, norm.lastIndexOf('/')) : '';
      promises.push(
        entry.async('arraybuffer').then((ab) => {
          otoFiles.push({ dir, text: decodeBytesSmart(new Uint8Array(ab)) });
        })
      );
    } else if (baseName === 'character.txt') {
      promises.push(
        entry.async('arraybuffer').then((ab) => {
          const text = decodeBytesSmart(new Uint8Array(ab));
          const m = text.match(/^name\s*[=:]\s*(.+)$/im);
          if (m && m[1].trim()) {
            bankName = m[1].trim();
          }
        })
      );
    }
  });

  await Promise.all(promises);

  if (wavBuffers.size === 0) {
    throw new Error('ZIP 파일 안에서 .wav 보이스 샘플을 찾을 수 없습니다.');
  }

  // Strip top-level single root folder when resolving relative oto paths
  for (const [fullPath] of wavBuffers.entries()) {
    const slashIdx = fullPath.indexOf('/');
    if (slashIdx > 0) {
      const subPath = fullPath.slice(slashIdx + 1);
      if (!wavLookup.has(subPath)) {
        wavLookup.set(subPath, fullPath);
      }
    }
  }

  const allEntries: OtoEntry[] = [];
  for (const oto of otoFiles) {
    // Also check stripped root prefix for dir
    const parsed = parseOtoIniContent(oto.text, oto.dir, wavLookup);
    allEntries.push(...parsed);
  }

  // Fallback: if ZIP has WAVs without oto.ini, auto-index each WAV by filename
  if (allEntries.length === 0) {
    let idx = 0;
    for (const wavPath of wavBuffers.keys()) {
      const base = wavPath.split('/').pop() || wavPath;
      const alias = base.replace(/\.wav$/i, '').replace(/^_+/, '');
      allEntries.push({
        id: `auto-oto-${idx++}`,
        alias,
        wavPath,
        wavDisplayName: base,
        offsetMs: 35,
        consonantMs: 110,
        cutoffMs: -280,
        preutteranceMs: 55,
        overlapMs: 20,
        pitchHintMidi: parsePitchTagToMidi(wavPath),
      });
    }
  }

  const aliasMap = new Map<string, OtoEntry[]>();
  for (const entry of allEntries) {
    addAliasEntry(aliasMap, entry.alias, entry);
    const bare = stripPitchSuffix(entry.alias);
    if (bare && bare !== entry.alias) {
      addAliasEntry(aliasMap, bare, entry);
    }
    const baseWavAlias = entry.wavDisplayName.replace(/\.wav$/i, '').trim();
    if (baseWavAlias && baseWavAlias !== entry.alias) {
      addAliasEntry(aliasMap, baseWavAlias, entry);
    }
  }

  return {
    name: bankName,
    fileName: file.name,
    entries: allEntries,
    aliasMap,
    wavBuffers,
    decodedCache: new Map(),
    otoCount: allEntries.length,
    wavCount: wavBuffers.size,
  };
}

function pickClosestPitchEntry(candidates: OtoEntry[], targetMidi: number): OtoEntry {
  if (candidates.length === 1) return candidates[0];
  let best = candidates[0];
  let bestDist = Infinity;
  for (const c of candidates) {
    if (c.pitchHintMidi === undefined) {
      if (bestDist === Infinity) best = c;
      continue;
    }
    const d = Math.abs(c.pitchHintMidi - targetMidi);
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return best;
}

export function resolveOtoForNote(vb: LoadedVoicebank, note: UstNote): OtoEntry | null {
  const rawAlias = (note.alias || '').trim();
  const rawLyric = (note.lyric || '').trim();
  const rawPron = (note.pronunciation || '').trim();

  if (rawAlias.toUpperCase() === 'R' || rawLyric.toUpperCase() === 'R') {
    return null;
  }

  const candidates: string[] = [];
  const push = (s?: string) => {
    const t = (s || '').trim();
    if (t && !candidates.includes(t)) candidates.push(t);
  };

  if (rawLyric === '-' || rawAlias === '-' || rawAlias === '- -') {
    push('-');
    push('あ');
    push('a');
    push('아');
  }

  push(rawAlias);
  // If VCV/CVVC format like "a か" or "- さ", also try stripped CV part
  if (rawAlias.includes(' ')) {
    const parts = rawAlias.split(/\s+/);
    push(parts[parts.length - 1]);
  }
  push(rawLyric);
  push(rawPron);
  push(rawPron.toLowerCase());

  // Cross-script fallbacks (Romaji <-> Hiragana, Korean -> simplified CV romaji)
  const pronLower = rawPron.toLowerCase().replace(/[0-9]/g, '');
  push(pronLower);
  if (ROMAJI_TO_HIRAGANA[pronLower]) {
    const hira = ROMAJI_TO_HIRAGANA[pronLower];
    push(hira);
    push(`- ${hira}`);
  }
  if (HIRAGANA_TO_ROMAJI[rawLyric]) {
    push(HIRAGANA_TO_ROMAJI[rawLyric]);
  }
  if (HIRAGANA_TO_ROMAJI[rawAlias]) {
    push(HIRAGANA_TO_ROMAJI[rawAlias]);
  }
  // Simplified Korean vowel / CV fallback for Japanese banks
  const simplifiedPron = pronLower.replace(/(k|t|p|l|m|n|ng)$/, '');
  if (simplifiedPron !== pronLower) {
    push(simplifiedPron);
    if (ROMAJI_TO_HIRAGANA[simplifiedPron]) {
      push(ROMAJI_TO_HIRAGANA[simplifiedPron]);
    }
  }
  // Pure vowel fallback
  const vowelMatch = pronLower.match(/[aeiou]/);
  if (vowelMatch) {
    const v = vowelMatch[0];
    if (ROMAJI_TO_HIRAGANA[v]) push(ROMAJI_TO_HIRAGANA[v]);
    push(v);
  }

  for (const key of candidates) {
    const hit = vb.aliasMap.get(key) || vb.aliasMap.get(key.toLowerCase());
    if (hit && hit.length > 0) {
      return pickClosestPitchEntry(hit, note.midi);
    }
  }

  return null;
}

function estimateSampleBaseMidi(buffer: AudioBuffer, entry: OtoEntry): number {
  if (entry.pitchHintMidi !== undefined) {
    return entry.pitchHintMidi;
  }

  const sr = buffer.sampleRate;
  const ch = buffer.getChannelData(0);
  const startSample = Math.min(
    Math.max(0, Math.floor(((entry.offsetMs + entry.consonantMs * 0.8 + 20) / 1000) * sr)),
    Math.max(0, ch.length - 1024)
  );
  const win = Math.min(1024, ch.length - startSample);
  if (win < 256) return 60;

  const tauMin = Math.max(4, Math.floor(sr / 650));
  const tauMax = Math.min(Math.floor(win / 2), Math.floor(sr / 85));
  if (tauMax <= tauMin + 2) return 60;

  const diff = new Float32Array(tauMax + 1);
  for (let tau = 1; tau <= tauMax; tau++) {
    let sum = 0;
    for (let j = 0; j < tauMax; j++) {
      const d = ch[startSample + j] - ch[startSample + j + tau];
      sum += d * d;
    }
    diff[tau] = sum;
  }

  let runningSum = 0;
  let bestTau = -1;
  let minCmndf = 1;
  for (let tau = 1; tau <= tauMax; tau++) {
    runningSum += diff[tau];
    const cmndf = runningSum > 1e-9 ? (diff[tau] * tau) / runningSum : 1;
    if (tau >= tauMin && cmndf < minCmndf) {
      minCmndf = cmndf;
      bestTau = tau;
    }
  }

  if (bestTau > 0 && minCmndf < 0.25) {
    const freq = sr / bestTau;
    const midi = Math.round(69 + 12 * Math.log2(freq / 440));
    if (midi >= 45 && midi <= 76) return midi;
  }

  return 60; // Default C4
}

export async function getOrDecodeVoiceSample(
  ctx: AudioContext,
  vb: LoadedVoicebank,
  entry: OtoEntry
): Promise<DecodedVoiceSample | null> {
  const cached = vb.decodedCache.get(entry.wavPath);
  if (cached) return cached;

  const rawBuf = vb.wavBuffers.get(entry.wavPath);
  if (!rawBuf) return null;

  try {
    const audioBuf = await ctx.decodeAudioData(rawBuf.slice(0));
    const baseMidi = estimateSampleBaseMidi(audioBuf, entry);
    const decoded = { buffer: audioBuf, baseMidi };
    vb.decodedCache.set(entry.wavPath, decoded);
    return decoded;
  } catch {
    return null;
  }
}

export async function predecodeVoicebankForNotes(
  ctx: AudioContext,
  vb: LoadedVoicebank,
  notes: UstNote[]
): Promise<number> {
  const uniqueEntries = new Map<string, OtoEntry>();
  let matchedNotes = 0;
  for (const n of notes) {
    const entry = resolveOtoForNote(vb, n);
    if (entry) {
      matchedNotes++;
      if (!vb.decodedCache.has(entry.wavPath)) {
        uniqueEntries.set(entry.wavPath, entry);
      }
    }
  }

  const tasks = Array.from(uniqueEntries.values()).map((entry) =>
    getOrDecodeVoiceSample(ctx, vb, entry)
  );
  await Promise.all(tasks);
  return matchedNotes;
}

export function countVoicebankMatchedNotes(vb: LoadedVoicebank | null, notes: UstNote[]): number {
  if (!vb) return 0;
  let count = 0;
  for (const n of notes) {
    if (resolveOtoForNote(vb, n)) count++;
  }
  return count;
}
