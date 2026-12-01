import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type {
  AliasMode,
  AlignmentWarning,
  LyricLanguage,
  LyricSyllableToken,
  MelodyInsight,
  MusicSection,
  PitchContourPoint,
  PronunciationDictEntry,
  ProposedNoteEdit,
  TuningAuditIssue,
  TuningStyle,
  UstNote,
} from '../src/types/ust.ts';
import {
  findAcousticSplitTimes,
  findActiveVocalWindowsInRange,
  sampleVocalPitchAtTime,
  type PitchFrame,
} from './dsp.ts';
import {
  type AiTuningHints,
  applyCustomDict,
  applyProfessionalNoteTuning,
  chineseFallbackToTokens,
  deterministicSyllabify,
  koreanLineToTokens,
  validateSyllablePhoneme,
} from './phonetics.ts';

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} 응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const LANGUAGE_LABELS: Record<LyricLanguage, string> = {
  ko: 'Korean (한국어)',
  en: 'English',
  ja: 'Japanese (日本語)',
  'zh-CN': 'Chinese Simplified (简体中文)',
  'zh-TW': 'Chinese Traditional (繁體中文)',
  es: 'Spanish (Español)',
};

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
function formatMidiName(midi: number): string {
  const m = Math.round(midi);
  return `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
}

function estimateKeyFromNotes(notes: UstNote[]): string {
  if (notes.length < 3) return '감지 중';
  const pcHist = new Array(12).fill(0);
  for (const n of notes) {
    const dur = Math.max(0.05, n.endSec - n.startSec);
    pcHist[((Math.round(n.midi) % 12) + 12) % 12] += dur;
  }
  const majProf = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const minProf = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  let bestName = 'C Major';
  let bestScore = -Infinity;
  for (let root = 0; root < 12; root++) {
    let majS = 0;
    let minS = 0;
    for (let i = 0; i < 12; i++) {
      const w = pcHist[(root + i) % 12];
      majS += w * majProf[i];
      minS += w * minProf[i];
    }
    if (majS > bestScore) {
      bestScore = majS;
      bestName = `${NOTE_NAMES[root]} Major`;
    }
    if (minS > bestScore) {
      bestScore = minS;
      bestName = `${NOTE_NAMES[root]} Minor`;
    }
  }
  return bestName;
}

export async function analyzeAudioPlacementWithGemini(params: {
  notes: UstNote[];
  bpm: number;
  durationSec: number;
  sections?: MusicSection[];
  vocalWavBuffer?: Buffer;
  hasUserLyrics: boolean;
  rawLyrics?: string;
  preferredLanguage: LyricLanguage;
  aliasMode?: AliasMode;
  tuningStyle?: TuningStyle;
  customDictionary?: PronunciationDictEntry[];
  pitchFrames?: PitchFrame[];
  pitchContour?: PitchContourPoint[];
  vocalFlux?: { flux: Float32Array; rms: Float32Array; frameRate: number };
  autoAddLyricNotes?: boolean;
}): Promise<{
  notes: UstNote[];
  melodyInsight: MelodyInsight;
  syllables?: LyricSyllableToken[];
  alignmentWarnings?: AlignmentWarning[];
  jointAnalyzed: boolean;
}> {
  const {
    notes,
    bpm,
    durationSec,
    sections = [],
    vocalWavBuffer,
    hasUserLyrics,
    rawLyrics = '',
    preferredLanguage,
    aliasMode = 'CV',
    tuningStyle = 'pro',
    customDictionary = [],
    pitchFrames,
    pitchContour,
    vocalFlux,
    autoAddLyricNotes = true,
  } = params;
  const detectedKey = estimateKeyFromNotes(notes);
  const trimmedLyrics = rawLyrics.trim();
  const effectiveHasLyrics = hasUserLyrics || Boolean(trimmedLyrics);

  let preparedTokens: LyricSyllableToken[] = [];
  if (trimmedLyrics) {
    const conv = await convertLyricsWithGemini({
      rawLyrics: trimmedLyrics,
      language: preferredLanguage,
      aliasMode,
      customDictionary,
    });
    preparedTokens = conv.tokens;
  }

  let initialNotes = notes;
  let initialAddedFromEmpty = 0;

  if (initialNotes.length === 0 && preparedTokens.length > 0 && autoAddLyricNotes) {
    const vocalSecs = sections.filter((s) => s.allowVocals);
    const activeRangeStart = vocalSecs[0]?.startSec ?? 0;
    const activeRangeEnd = vocalSecs[vocalSecs.length - 1]?.endSec ?? Math.max(2, durationSec);
    initialNotes = synthesizeLyricNotesAcrossRanges({
      rangeStart: activeRangeStart,
      rangeEnd: activeRangeEnd,
      count: preparedTokens.length,
      bpm,
      fallbackMidi: sampleVocalPitchAtTime((activeRangeStart + activeRangeEnd) / 2, pitchFrames, pitchContour, 60),
      pitchFrames,
      pitchContour,
      vocalFlux,
      idPrefix: 'lyric-init',
    });
    initialAddedFromEmpty = initialNotes.length;
  }

  if (initialNotes.length === 0) {
    return {
      notes: initialNotes,
      syllables: preparedTokens.length > 0 ? preparedTokens : undefined,
      jointAnalyzed: preparedTokens.length > 0,
      melodyInsight: {
        detectedKey,
        placementSummary: '감지된 보컬 음표가 없습니다. 민감도를 높이거나 반주 분리 설정을 확인해 주세요.',
        lyricSyncSummary:
          preparedTokens.length > 0
            ? `가사 ${preparedTokens.length}음절을 준비했으나 음원에서 보컬 음표가 감지되지 않았습니다.`
            : undefined,
        usedGemini: false,
      },
    };
  }

  const baseCandidateCount = initialNotes.length - initialAddedFromEmpty;
  let refinedNotes = initialNotes;

  const midis = initialNotes.map((n) => n.midi);
  const minMidi = Math.min(...midis);
  const maxMidi = Math.max(...midis);
  const avgMidi = Number((midis.reduce((a, b) => a + b, 0) / midis.length).toFixed(1));
  const pitchRange = `${formatMidiName(minMidi)} ~ ${formatMidiName(maxMidi)}`;

  const ai = getGeminiClient();
  let geminiKey: string | undefined;
  let geminiPlacementSummary: string | undefined;
  let geminiLyricSyncSummary: string | undefined;
  let geminiTuningSummary: string | undefined;
  let transcribedLyrics: string | undefined;
  let usedGemini = false;
  const slurNoteIds = new Set<string>();
  const vibratoNoteIds = new Set<string>();
  const scoopNoteIds = new Set<string>();
  const breathEndNoteIds = new Set<string>();

  if (ai) {
    try {
      const compactNotes = initialNotes.slice(0, 180).map((n, idx) => ({
        i: idx,
        s: Number(n.startSec.toFixed(2)),
        e: Number(n.endSec.toFixed(2)),
        m: n.midi,
        p: formatMidiName(n.midi),
        c: n.confidence ?? 0.7,
        sec: sections.find((s) => {
          const mid = (n.startSec + n.endSec) / 2;
          return mid >= s.startSec - 0.02 && mid < s.endSec + 0.02;
        })?.name,
      }));

      // Group prepared tokens by lineIndex for joint song + lyric reasoning
      const lyricLinesSummary: Array<{ lineIndex: number; sectionHint?: string; syllables: string[] }> = [];
      if (preparedTokens.length > 0) {
        for (const tok of preparedTokens) {
          let grp = lyricLinesSummary.find((g) => g.lineIndex === tok.lineIndex);
          if (!grp) {
            grp = { lineIndex: tok.lineIndex, sectionHint: tok.sectionHint, syllables: [] };
            lyricLinesSummary.push(grp);
          }
          grp.syllables.push(tok.text);
        }
      }

      const lyricsPromptBlock =
        preparedTokens.length > 0
          ? `
User Lyrics Context (analyze SONG AUDIO + NOTES + LYRICS TOGETHER):
- Language: ${LANGUAGE_LABELS[preferredLanguage]}
- Total lyric syllables/characters: ${preparedTokens.length} vs ${initialNotes.length} candidate DSP notes
- Lyrics grouped by line & section tag:
${JSON.stringify(lyricLinesSummary.slice(0, 40))}
Joint Song+Lyrics Tasks:
- Listen to how the singer delivers these exact lyric phrases in the audio.
- Identify candidate notes that hold multiple sung syllables from the lyrics (return splitTargets with { index, parts } where parts=2..8).
- If sung lyric syllables are heard in the audio where no candidate note exists yet, return addNotes ([{ startSec, endSec, midi }]) so those lyric notes are added directly on the Piano Roll.
- Identify consecutive candidate notes that belong to a single syllable pitch-scoop/vibrato (mergeWithNextIndices).
- Identify ornamental/melisma notes that sustain a previous vowel rather than starting a new lyric syllable (slurIndices).
- Identify candidate notes that are pure breath/bleed where no lyric syllable is sung (dropIndices).
- In lyricSyncSummary, summarize in 1-2 Korean sentences how the song melody, phrasing, and lyrics align together.`
          : `
No user lyrics provided yet:
- transcribedLyrics: listen carefully and transcribe the sung lyrics line by line in ${LANGUAGE_LABELS[preferredLanguage]} (or actual sung language) if vocals/words are clearly audible; otherwise return "".
- lyricSyncSummary: return concise Korean note on detected vocal phrasing for lyrics.`;

      const textPrompt = `You are a professional vocal melody analyst and UTAU UST tuning engineer.
Listen to the separated vocal audio (if attached) and jointly analyze SONG AUDIO + LYRICS + UTAU TUNING together (${bpm} BPM, ${durationSec.toFixed(
        1
      )}s, estimated key ${detectedKey}, Alias Mode: ${aliasMode}, Tuning Style: ${tuningStyle}).

Sections:
${JSON.stringify(
  sections.map((s) => ({
    name: s.name,
    start: Number(s.startSec.toFixed(2)),
    end: Number(s.endSec.toFixed(2)),
    allowVocals: s.allowVocals,
  }))
)}

${lyricsPromptBlock}

General Melody, Pitch & UTAU Tuning Tasks:
- dropIndices: noise/breath spikes clearly not part of singing (max 15% of notes).
- mergeWithNextIndices: note indices that should merge with index+1 into one sung syllable.
- splitTargets: [{ index, parts }] for sustained notes covering multiple distinct syllables (parts=2..8).
- addNotes: [{ startSec, endSec, midi }] for clearly audible sung syllables missed by DSP.
- slurIndices: note indices that are melisma/vowel extensions ('-') rather than new syllables.
- pitchFixes: any obvious octave (+-12) or semitone errors where heard melody differs from detected MIDI.
- vibratoIndices: note indices where real vocal vibrato is audible in the singing.
- scoopIndices: note indices where the singer scoops/slides expressively into the pitch.
- breathEndIndices: note indices that softly taper off or end a vocal breath phrase.
- placementSummary: concise 1-2 sentence Korean summary of pitch movement, key, and note placement.
- tuningSummary: concise 1-2 sentence Korean summary of the UTAU tuning strategy (${aliasMode}, ${tuningStyle}: pitch curves, vibrato, PreUtterance/Overlap transitions) tailored to this song and lyrics.

Candidate notes JSON:
${JSON.stringify(compactNotes)}`;

      const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];
      if (vocalWavBuffer && vocalWavBuffer.length > 44 && vocalWavBuffer.length <= 4 * 1024 * 1024) {
        parts.push({
          inlineData: {
            mimeType: 'audio/wav',
            data: vocalWavBuffer.toString('base64'),
          },
        });
      }
      parts.push({ text: textPrompt });

      const response = await withTimeout(
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: { parts },
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                detectedKey: { type: Type.STRING },
                placementSummary: { type: Type.STRING },
                lyricSyncSummary: { type: Type.STRING },
                tuningSummary: { type: Type.STRING },
                dropIndices: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                mergeWithNextIndices: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                splitTargets: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      index: { type: Type.INTEGER },
                      parts: { type: Type.INTEGER },
                    },
                    required: ['index', 'parts'],
                  },
                },
                addNotes: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      startSec: { type: Type.NUMBER },
                      endSec: { type: Type.NUMBER },
                      midi: { type: Type.INTEGER },
                    },
                    required: ['startSec', 'endSec', 'midi'],
                  },
                },
                slurIndices: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                vibratoIndices: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                scoopIndices: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                breathEndIndices: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                pitchFixes: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      index: { type: Type.INTEGER },
                      midi: { type: Type.INTEGER },
                    },
                    required: ['index', 'midi'],
                  },
                },
                transcribedLyrics: { type: Type.STRING },
              },
              required: ['placementSummary'],
            },
          },
        }),
        18000,
        'Gemini 음원·가사·조교 통합 분석'
      );

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        detectedKey?: string;
        placementSummary?: string;
        lyricSyncSummary?: string;
        tuningSummary?: string;
        dropIndices?: number[];
        mergeWithNextIndices?: number[];
        splitTargets?: Array<{ index: number; parts: number }>;
        addNotes?: Array<{ startSec: number; endSec: number; midi: number }>;
        slurIndices?: number[];
        vibratoIndices?: number[];
        scoopIndices?: number[];
        breathEndIndices?: number[];
        pitchFixes?: Array<{ index: number; midi: number }>;
        transcribedLyrics?: string;
      };

      usedGemini = true;
      geminiKey = parsed.detectedKey;
      geminiPlacementSummary = parsed.placementSummary;
      geminiLyricSyncSummary = parsed.lyricSyncSummary;
      geminiTuningSummary = parsed.tuningSummary;
      if (!effectiveHasLyrics && parsed.transcribedLyrics?.trim()) {
        transcribedLyrics = parsed.transcribedLyrics.trim();
      }

      const dropSet = new Set(
        (parsed.dropIndices || []).filter((i) => Number.isInteger(i) && i >= 0 && i < initialNotes.length)
      );
      if (dropSet.size > Math.max(2, Math.floor(initialNotes.length * 0.2))) {
        dropSet.clear();
      }

      const mergeSet = new Set(
        (parsed.mergeWithNextIndices || []).filter(
          (i) => Number.isInteger(i) && i >= 0 && i < initialNotes.length - 1
        )
      );

      const splitMap = new Map<number, number>();
      for (const st of parsed.splitTargets || []) {
        if (
          Number.isInteger(st.index) &&
          st.index >= 0 &&
          st.index < initialNotes.length &&
          Number.isInteger(st.parts) &&
          st.parts >= 2 &&
          st.parts <= 8
        ) {
          splitMap.set(st.index, st.parts);
        }
      }

      const slurSet = new Set(
        (parsed.slurIndices || []).filter((i) => Number.isInteger(i) && i >= 0 && i < initialNotes.length)
      );
      const vibSet = new Set(
        (parsed.vibratoIndices || []).filter((i) => Number.isInteger(i) && i >= 0 && i < initialNotes.length)
      );
      const scoopSet = new Set(
        (parsed.scoopIndices || []).filter((i) => Number.isInteger(i) && i >= 0 && i < initialNotes.length)
      );
      const breathSet = new Set(
        (parsed.breathEndIndices || []).filter((i) => Number.isInteger(i) && i >= 0 && i < initialNotes.length)
      );

      const fixMap = new Map<number, number>();
      for (const pf of parsed.pitchFixes || []) {
        if (
          Number.isInteger(pf.index) &&
          pf.index >= 0 &&
          pf.index < initialNotes.length &&
          Number.isFinite(pf.midi) &&
          pf.midi >= 36 &&
          pf.midi <= 96
        ) {
          fixMap.set(pf.index, Math.round(pf.midi));
        }
      }

      const working: UstNote[] = [];
      for (let i = 0; i < initialNotes.length; i++) {
        if (dropSet.has(i)) continue;
        let base = { ...initialNotes[i] };

        const fixedMidi = fixMap.get(i);
        if (fixedMidi !== undefined && Math.abs(fixedMidi - base.midi) <= 13) {
          base.midi = fixedMidi;
          base.frequencyHz = Number((440 * Math.pow(2, (fixedMidi - 69) / 12)).toFixed(2));
        }

        if (
          mergeSet.has(i) &&
          i + 1 < initialNotes.length &&
          !dropSet.has(i + 1) &&
          initialNotes[i + 1].startSec - base.endSec <= 0.14
        ) {
          const nxt = initialNotes[i + 1];
          base = {
            ...base,
            endSec: Math.max(base.endSec, nxt.endSec),
            originalEndSec: Math.max(base.originalEndSec ?? base.endSec, nxt.endSec),
          };
          i++;
        }

        if (slurSet.has(i)) {
          slurNoteIds.add(base.id);
        }

        const splitParts = splitMap.get(i);
        const dur = base.endSec - base.startSec;
        if (splitParts && splitParts >= 2 && dur >= 0.08 * splitParts) {
          const splitTimes = findAcousticSplitTimes(
            base.startSec,
            base.endSec,
            splitParts,
            pitchFrames,
            vocalFlux?.flux,
            vocalFlux?.rms,
            vocalFlux?.frameRate,
            pitchContour
          );
          const boundaries = [base.startSec, ...splitTimes, base.endSec];
          for (let p = 0; p < boundaries.length - 1; p++) {
            const sT = Number(boundaries[p].toFixed(4));
            const eT = Number(boundaries[p + 1].toFixed(4));
            if (eT - sT < 0.04) continue;
            const subId = p === 0 ? base.id : `${base.id}-ai${p + 1}`;
            if (p === 0 && scoopSet.has(i)) scoopNoteIds.add(subId);
            if (p === boundaries.length - 2 && vibSet.has(i)) vibratoNoteIds.add(subId);
            if (p === boundaries.length - 2 && breathSet.has(i)) breathEndNoteIds.add(subId);
            working.push({
              ...base,
              id: subId,
              startSec: sT,
              endSec: eT,
              originalStartSec: sT,
              originalEndSec: eT,
            });
          }
        } else {
          if (vibSet.has(i)) vibratoNoteIds.add(base.id);
          if (scoopSet.has(i)) scoopNoteIds.add(base.id);
          if (breathSet.has(i)) breathEndNoteIds.add(base.id);
          working.push(base);
        }
      }

      if (autoAddLyricNotes && Array.isArray(parsed.addNotes) && parsed.addNotes.length > 0) {
        let addedIdx = 0;
        for (const an of parsed.addNotes.slice(0, 64)) {
          if (
            !Number.isFinite(an.startSec) ||
            !Number.isFinite(an.endSec) ||
            an.startSec < 0 ||
            an.endSec > durationSec + 0.05 ||
            an.endSec - an.startSec < 0.05
          ) {
            continue;
          }
          const overlaps = working.some(
            (wn) => an.startSec < wn.endSec - 0.03 && an.endSec > wn.startSec + 0.03
          );
          if (overlaps) continue;
          const midi = sampleVocalPitchAtTime(
            (an.startSec + an.endSec) / 2,
            pitchFrames,
            pitchContour,
            Math.max(36, Math.min(96, Math.round(an.midi || 60)))
          );
          addedIdx++;
          working.push(
            createSyntheticNote(
              `ai-add-${addedIdx}-${Math.round(an.startSec * 1000)}`,
              Number(an.startSec.toFixed(4)),
              Number(an.endSec.toFixed(4)),
              midi
            )
          );
        }
        working.sort((a, b) => a.startSec - b.startSec);
      }

      if (working.length > 0) {
        refinedNotes = working;
      }
    } catch {
      // Fallback to DSP-only notes & deterministic joint alignment below
    }
  }

  // If no user lyrics were entered but Gemini transcribed vocals, prepare tokens for those too
  if (preparedTokens.length === 0 && transcribedLyrics) {
    const conv = await convertLyricsWithGemini({
      rawLyrics: transcribedLyrics,
      language: preferredLanguage,
      aliasMode,
      customDictionary,
    });
    preparedTokens = conv.tokens;
  }

  const aiTuningHints: AiTuningHints = {
    vibratoNoteIds,
    scoopNoteIds,
    breathEndNoteIds,
  };

  let alignmentWarnings: AlignmentWarning[] | undefined;
  let jointAnalyzed = false;
  let addedLyricNotesCount = initialAddedFromEmpty;

  if (preparedTokens.length > 0 && refinedNotes.length > 0) {
    const preAlignCount = refinedNotes.length;
    const aligned = await alignLyricsToNotesWithSections({
      notes: refinedNotes,
      sections,
      syllables: preparedTokens,
      language: preferredLanguage,
      aliasMode,
      tuningStyle,
      preserveManualEdits: false,
      bpm,
      durationSec,
      pitchContour,
      pitchFrames,
      vocalFlux,
      slurNoteIds: slurNoteIds.size > 0 ? Array.from(slurNoteIds) : undefined,
      aiTuningHints,
      autoAddLyricNotes,
    });
    refinedNotes = aligned.notes;
    alignmentWarnings = aligned.warnings;
    jointAnalyzed = true;
    usedGemini = usedGemini || aligned.usedGemini;
    addedLyricNotesCount = Math.max(
      initialAddedFromEmpty,
      aligned.addedNotesCount + Math.max(0, preAlignCount - baseCandidateCount)
    );
  } else if (refinedNotes.length > 0) {
    refinedNotes = applyProfessionalNoteTuning(
      refinedNotes,
      aliasMode,
      tuningStyle,
      false,
      aiTuningHints
    );
  }

  const finalMidis = refinedNotes.map((n) => n.midi);
  const finalRange = `${formatMidiName(Math.min(...finalMidis))} ~ ${formatMidiName(
    Math.max(...finalMidis)
  )}`;
  const finalAvg = Number(
    (finalMidis.reduce((a, b) => a + b, 0) / finalMidis.length).toFixed(1)
  );

  const vbrCount = refinedNotes.filter((n) => Boolean(n.vbr && n.vbr.trim())).length;
  const glideCount = refinedNotes.filter((n) => (n.pbw || '').includes(',')).length;
  const ovlCount = refinedNotes.filter((n) => (n.voiceOverlap || 0) > 0).length;

  const lyricCount = preparedTokens.length;
  const fallbackLyricSync =
    lyricCount > 0
      ? `가사 ${lyricCount}음절에 맞춰 음원 멜로디 기반 총 ${refinedNotes.length}개 가사 음표를 배치했습니다.${
          addedLyricNotesCount > 0 ? ` (노래 분석 중 가사 음표 ${addedLyricNotesCount}개 자동 추가)` : ''
        }`
      : undefined;
  const fallbackTuningSummary = `${aliasMode} 표기·${tuningStyle} 조교 스타일 기준으로 음표 연결(Overlap ${ovlCount}개), S커브 피치 전환(${glideCount}개), 비브라토(${vbrCount}개)를 음원과 함께 자동 조교했습니다.`;

  return {
    notes: refinedNotes,
    syllables: preparedTokens.length > 0 ? preparedTokens : undefined,
    alignmentWarnings,
    jointAnalyzed,
    melodyInsight: {
      detectedKey: geminiKey || detectedKey,
      pitchRange: finalRange,
      avgMidi: finalAvg,
      placementSummary:
        geminiPlacementSummary ||
        `${detectedKey} 조성 기반 음역대 ${finalRange}, 평균 ${formatMidiName(
          finalAvg
        )} 높이로 총 ${refinedNotes.length}개 음표가 리듬과 음정 변화에 맞춰 배치되었습니다.`,
      lyricSyncSummary: geminiLyricSyncSummary || fallbackLyricSync,
      tuningSummary: geminiTuningSummary || fallbackTuningSummary,
      addedLyricNotesCount: addedLyricNotesCount > 0 ? addedLyricNotesCount : undefined,
      usedGemini,
      suggestedLyrics: !effectiveHasLyrics ? transcribedLyrics : undefined,
    },
  };
}

export async function convertLyricsWithGemini(params: {
  rawLyrics: string;
  language: LyricLanguage;
  aliasMode: AliasMode;
  customDictionary: PronunciationDictEntry[];
}): Promise<{
  tokens: LyricSyllableToken[];
  usedGemini: boolean;
  warning?: string;
}> {
  const { rawLyrics, language, aliasMode, customDictionary } = params;
  if (!rawLyrics.trim()) {
    return { tokens: [], usedGemini: false };
  }

  const ai = getGeminiClient();
  if (!ai) {
    const fallback = deterministicSyllabify(rawLyrics, language, aliasMode, customDictionary);
    return {
      tokens: fallback,
      usedGemini: false,
      warning: 'GEMINI_API_KEY가 설정되지 않아 내장 규칙 기반 발음 변환기를 사용했습니다.',
    };
  }

  const lines = rawLyrics
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const systemInstruction = `You are an expert UTAU singing-voice phonetic preparation engine.
Your job is ONLY to split lyrics into singable syllables/morae and produce clean, standard UTAU-compatible pronunciations and aliases WITHOUT assuming proprietary voicebank-only suffixes.
Rules:
1. Preserve section header tags like [INTRO], [VERSE 1], [CHORUS 1], etc., by attaching sectionHint to the following tokens until the next tag.
2. For Japanese: convert ALL Kanji into singable Hiragana morae (splitting small ゃ/ゅ/ょ with the preceding kana, keeping っ and ん as separate morae, expanding ー to vowel). For CV, alias is Hiragana mora ("さ"). For VCV, alias is "<prev_vowel> <hiragana>" ("- さ", "a く"). For CVVC, alias uses clean CV/VC transitions ("- さ", "a k", "く"). For Romaji, alias is romaji ("sa", "ku").
3. For Korean: split into Hangul syllables applying natural singing liaison (연음) and coda handling (받침) in pronunciation/alias (e.g. "음악이" -> text "음","악","이", pronunciation "eu","ma","gi", CV alias "음","마","기", VCV "- 음","eu 마","a 기", CVVC "- 음","eu m","ma").
4. For English: split multi-syllable words accurately into singable syllables handling consonant clusters and word linking (e.g. "stand up" -> "stan","dup") with clear phonetic pronunciation and standard UTAU alias.
5. For Chinese (Simplified or Traditional): split per character, put Pinyin WITH tone number in pronunciation (e.g. "ni3", "hao3") and clean standard Pinyin without tone number in alias (or VCV "- ni", "i hao") so standard voicebanks can open it.
6. For Spanish: split by Spanish syllabification rules (handling diphthongs, hiatus, and vowel linking) and provide clean singable phonetic alias.`;

  const prompt = `Language: ${LANGUAGE_LABELS[language]}
UTAU Alias Mode: ${aliasMode}

Lyrics lines:
${lines.map((l, idx) => `${idx}: ${l}`).join('\n')}`;

  try {
    const response = await withTimeout(
      ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: prompt,
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              tokens: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    text: { type: Type.STRING, description: 'Original syllable/character for display' },
                    pronunciation: { type: Type.STRING, description: 'Readable phonetic/romaji/pinyin reading' },
                    alias: { type: Type.STRING, description: 'UTAU Lyric= alias formatted for requested aliasMode' },
                    sectionHint: { type: Type.STRING, description: 'Uppercase section name if preceded by [TAG], else empty string' },
                    lineIndex: { type: Type.INTEGER, description: '0-based index of the input line' },
                    wordGroup: { type: Type.STRING, description: 'Parent word for grouping' },
                  },
                  required: ['text', 'pronunciation', 'alias', 'lineIndex'],
                },
              },
            },
            required: ['tokens'],
          },
        },
      }),
      14000,
      'Gemini 발음 변환'
    );

    const rawJson = (response.text ?? '{}').trim();
    const parsed = JSON.parse(rawJson) as {
      tokens?: Array<{
        text: string;
        pronunciation: string;
        alias: string;
        sectionHint?: string;
        lineIndex?: number;
        wordGroup?: string;
      }>;
    };

    if (!parsed.tokens || parsed.tokens.length === 0) {
      throw new Error('Gemini returned empty syllable list.');
    }

    const rawTokens: LyricSyllableToken[] = [];
    for (let idx = 0; idx < parsed.tokens.length; idx++) {
      const t = parsed.tokens[idx];
      const textVal = (t.text || '').trim();
      if (!textVal) continue;

      // Enforce 1 syllable/character per note for Korean & Chinese if Gemini grouped multiple characters
      if (language === 'ko' && Array.from(textVal).length > 1) {
        const sub = koreanLineToTokens(textVal, t.lineIndex ?? 0, aliasMode, t.sectionHint);
        for (const s of sub) {
          rawTokens.push({ ...s, id: `syl-ai-${idx}-${rawTokens.length}-${Date.now()}` });
        }
        continue;
      }
      if ((language === 'zh-CN' || language === 'zh-TW') && Array.from(textVal).length > 1) {
        const sub = chineseFallbackToTokens(textVal, t.lineIndex ?? 0, aliasMode, t.sectionHint);
        for (const s of sub) {
          rawTokens.push({ ...s, id: `syl-ai-${idx}-${rawTokens.length}-${Date.now()}` });
        }
        continue;
      }

      rawTokens.push({
        id: `syl-ai-${idx}-${Date.now()}`,
        text: textVal,
        pronunciation: t.pronunciation || textVal,
        alias: t.alias || t.pronunciation || textVal,
        sectionHint: t.sectionHint ? t.sectionHint.replace(/^\[|\]$/g, '').toUpperCase() : undefined,
        lineIndex: typeof t.lineIndex === 'number' ? t.lineIndex : 0,
        wordGroup: t.wordGroup || textVal,
      });
    }

    const tokens: LyricSyllableToken[] = rawTokens.map((base) =>
      applyCustomDict(base, language, customDictionary)
    );

    return { tokens, usedGemini: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const fallback = deterministicSyllabify(rawLyrics, language, aliasMode, customDictionary);
    return {
      tokens: fallback,
      usedGemini: false,
      warning: `Gemini 발음 변환 중 오류가 발생하여 규칙 기반 변환으로 대체했습니다: ${message}`,
    };
  }
}

function createSyntheticNote(
  id: string,
  startSec: number,
  endSec: number,
  midi: number,
  sectionId?: string
): UstNote {
  const clampedMidi = Math.max(36, Math.min(96, Math.round(midi)));
  const s = Number(Math.max(0, startSec).toFixed(4));
  const e = Number(Math.max(s + 0.045, endSec).toFixed(4));
  return {
    id,
    startSec: s,
    endSec: e,
    midi: clampedMidi,
    lyric: 'la',
    pronunciation: 'la',
    alias: 'la',
    frequencyHz: Number((440 * Math.pow(2, (clampedMidi - 69) / 12)).toFixed(2)),
    confidence: 0.72,
    sectionId,
    originalMidi: clampedMidi,
    originalStartSec: s,
    originalEndSec: e,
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
  };
}

function synthesizeLyricNotesAcrossRanges(params: {
  rangeStart: number;
  rangeEnd: number;
  count: number;
  bpm: number;
  fallbackMidi: number;
  sectionId?: string;
  pitchFrames?: PitchFrame[];
  pitchContour?: PitchContourPoint[];
  vocalFlux?: { flux: Float32Array; rms: Float32Array; frameRate: number };
  idPrefix: string;
}): UstNote[] {
  const {
    rangeStart,
    rangeEnd,
    count,
    bpm,
    fallbackMidi,
    sectionId,
    pitchFrames,
    pitchContour,
    vocalFlux,
    idPrefix,
  } = params;
  if (count <= 0 || rangeEnd <= rangeStart + 0.05) return [];

  const windows = findActiveVocalWindowsInRange(rangeStart, rangeEnd, pitchFrames, vocalFlux);
  const totalDur = windows.reduce((acc, w) => acc + Math.max(0.06, w.endSec - w.startSec), 0);
  if (totalDur <= 0.05) return [];

  // Allocate syllable counts proportionally to active vocal window durations
  const allocations = windows.map((w) =>
    Math.max(0, Math.floor((count * Math.max(0.06, w.endSec - w.startSec)) / totalDur))
  );
  let assigned = allocations.reduce((a, b) => a + b, 0);
  let winIdx = 0;
  while (assigned < count && windows.length > 0) {
    allocations[winIdx % windows.length]++;
    assigned++;
    winIdx++;
  }

  const out: UstNote[] = [];
  const stepUnit = Math.max(0.06, Math.min(0.28, 60 / Math.max(60, bpm) / 2));

  for (let wi = 0; wi < windows.length; wi++) {
    const win = windows[wi];
    const nCount = allocations[wi];
    if (nCount <= 0) continue;

    const winSpan = Math.max(0.06 * nCount, win.endSec - win.startSec);
    const naturalSpan = Math.min(winSpan, nCount * stepUnit * 1.15);
    const durPerNote = Math.max(0.05, naturalSpan / nCount);

    for (let k = 0; k < nCount; k++) {
      const s = win.startSec + k * durPerNote;
      const e = Math.min(rangeEnd, s + Math.max(0.05, durPerNote * 0.96));
      const midT = (s + e) / 2;
      const midi = sampleVocalPitchAtTime(midT, pitchFrames, pitchContour, fallbackMidi);
      out.push(
        createSyntheticNote(
          `${idPrefix}-${out.length + 1}-${Math.round(s * 1000)}`,
          s,
          e,
          midi,
          sectionId
        )
      );
    }
  }
  return out;
}

/**
 * Proportionally split long notes at acoustic valleys and add missing lyric notes
 * along detected vocal energy/F0 pitch when lyrics exceed detected notes.
 */
function expandNotesForExtraSyllables(params: {
  secNotes: UstNote[];
  targetCount: number;
  preserveManualEdits: boolean;
  bpm: number;
  maxEndSec?: number;
  sectionId?: string;
  autoAddLyricNotes?: boolean;
  pitchFrames?: PitchFrame[];
  vocalFlux?: { flux: Float32Array; rms: Float32Array; frameRate: number };
  pitchContour?: PitchContourPoint[];
}): { notes: UstNote[]; addedCount: number } {
  const {
    secNotes,
    targetCount,
    preserveManualEdits,
    bpm,
    maxEndSec,
    sectionId,
    autoAddLyricNotes = true,
    pitchFrames,
    vocalFlux,
    pitchContour,
  } = params;

  const working = secNotes.map((n) => ({ ...n }));
  const startLen = working.length;
  let safety = 0;

  // Phase 1: Split sustained notes >= 105ms at acoustic flux/RMS valleys
  while (working.length < targetCount && safety < 200) {
    safety++;
    let bestIdx = -1;
    let bestDur = 0;
    for (let i = 0; i < working.length; i++) {
      if (preserveManualEdits && working[i].userModified) continue;
      const dur = working[i].endSec - working[i].startSec;
      if (dur >= 0.105 && dur > bestDur) {
        bestDur = dur;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;

    const target = working[bestIdx];
    const splits = findAcousticSplitTimes(
      target.startSec,
      target.endSec,
      2,
      pitchFrames,
      vocalFlux?.flux,
      vocalFlux?.rms,
      vocalFlux?.frameRate,
      pitchContour
    );
    const mid = splits[0] ?? Number(((target.startSec + target.endSec) / 2).toFixed(4));
    const leftMidi = sampleVocalPitchAtTime(
      (target.startSec + mid) / 2,
      pitchFrames,
      pitchContour,
      target.midi
    );
    const rightMidi = sampleVocalPitchAtTime(
      (mid + target.endSec) / 2,
      pitchFrames,
      pitchContour,
      target.midi
    );
    const left: UstNote = { ...target, endSec: mid, midi: leftMidi };
    const right: UstNote = {
      ...target,
      id: `${target.id}-sub${safety}`,
      startSec: mid,
      midi: rightMidi,
    };
    working.splice(bestIdx, 1, left, right);
  }

  // Phase 2: When lyric syllables still exceed notes, add lyric notes into vocal gaps or trailing vocal space
  if (autoAddLyricNotes && working.length < targetCount) {
    const stepSec = Math.max(0.08, Math.min(0.24, 60 / Math.max(60, bpm) / 2));

    // 2a) Fill internal gaps >= 0.16s between consecutive notes first
    for (let i = 0; i < working.length - 1 && working.length < targetCount; i++) {
      const gapStart = working[i].endSec + 0.01;
      const gapEnd = working[i + 1].startSec - 0.01;
      const gapDur = gapEnd - gapStart;
      if (gapDur < 0.15) continue;

      const missing = targetCount - working.length;
      const fitCount = Math.min(missing, Math.max(1, Math.floor(gapDur / Math.min(stepSec, 0.14))));
      const durPer = Math.max(0.06, Math.min(stepSec, gapDur / fitCount));
      const inserted: UstNote[] = [];
      for (let k = 0; k < fitCount; k++) {
        const s = gapStart + k * durPer;
        const e = Math.min(gapEnd, s + durPer * 0.94);
        if (e - s < 0.05) break;
        const midi = sampleVocalPitchAtTime(
          (s + e) / 2,
          pitchFrames,
          pitchContour,
          working[i].midi
        );
        inserted.push(
          createSyntheticNote(
            `lyric-gap-${i}-${k}-${Math.round(s * 1000)}`,
            s,
            e,
            midi,
            sectionId ?? working[i].sectionId
          )
        );
      }
      if (inserted.length > 0) {
        working.splice(i + 1, 0, ...inserted);
        i += inserted.length;
      }
    }

    // 2b) Append rhythmic lyric notes right after the last note up to maxEndSec
    if (working.length < targetCount && working.length > 0) {
      const last = working[working.length - 1];
      const limitEnd =
        maxEndSec !== undefined && maxEndSec > last.endSec + 0.08
          ? maxEndSec
          : last.endSec + (targetCount - working.length) * stepSec;
      const avail = Math.max(0, limitEnd - last.endSec - 0.01);
      const missing = targetCount - working.length;
      if (avail >= 0.08) {
        const durPer = Math.max(0.06, Math.min(stepSec, avail / missing));
        const maxAppend = Math.min(missing, Math.floor(avail / 0.06));
        for (let k = 0; k < maxAppend; k++) {
          const s = last.endSec + 0.01 + k * durPer;
          const e = Math.min(limitEnd, s + durPer * 0.94);
          if (e - s < 0.048) break;
          const midi = sampleVocalPitchAtTime(
            (s + e) / 2,
            pitchFrames,
            pitchContour,
            last.midi
          );
          working.push(
            createSyntheticNote(
              `lyric-tail-${k}-${Math.round(s * 1000)}`,
              s,
              e,
              midi,
              sectionId ?? last.sectionId
            )
          );
        }
      }
    }

    // 2c) Final tight subdivision pass if syllables still remain within a compact boundary
    let tightSafety = 0;
    while (working.length < targetCount && tightSafety < 120) {
      tightSafety++;
      let bestIdx = -1;
      let bestDur = 0;
      for (let i = 0; i < working.length; i++) {
        if (preserveManualEdits && working[i].userModified) continue;
        const dur = working[i].endSec - working[i].startSec;
        if (dur >= 0.072 && dur > bestDur) {
          bestDur = dur;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;
      const target = working[bestIdx];
      const mid = Number(((target.startSec + target.endSec) / 2).toFixed(4));
      working.splice(
        bestIdx,
        1,
        { ...target, endSec: mid },
        { ...target, id: `${target.id}-fit${tightSafety}`, startSec: mid }
      );
    }
  }

  return {
    notes: working,
    addedCount: Math.max(0, working.length - startLen),
  };
}

/**
 * Matches lyric lines (by lineIndex) to musical note phrases separated by breathing rests (>= 0.16s).
 * Returns paired (phraseNotes, lineTokens) chunks when clean phrase boundaries exist.
 */
function partitionNotesByLyricLines(
  secNotes: UstNote[],
  secTokens: LyricSyllableToken[]
): Array<{ notes: UstNote[]; tokens: LyricSyllableToken[] }> | null {
  if (secNotes.length < 2 || secTokens.length < 2) return null;

  const lineGroups: LyricSyllableToken[][] = [];
  for (const tok of secTokens) {
    const lastGrp = lineGroups[lineGroups.length - 1];
    if (!lastGrp || lastGrp[0].lineIndex !== tok.lineIndex) {
      lineGroups.push([tok]);
    } else {
      lastGrp.push(tok);
    }
  }
  if (lineGroups.length < 2) return null;

  const gaps: Array<{ afterIdx: number; gapSec: number }> = [];
  for (let i = 0; i < secNotes.length - 1; i++) {
    const g = secNotes[i + 1].startSec - secNotes[i].endSec;
    if (g >= 0.16) {
      gaps.push({ afterIdx: i, gapSec: g });
    }
  }
  if (gaps.length < lineGroups.length - 1) return null;

  // Pick top (lineGroups.length - 1) longest pauses, sorted chronologically
  const chosenBreaks = [...gaps]
    .sort((a, b) => b.gapSec - a.gapSec)
    .slice(0, lineGroups.length - 1)
    .map((g) => g.afterIdx)
    .sort((a, b) => a - b);

  const pairs: Array<{ notes: UstNote[]; tokens: LyricSyllableToken[] }> = [];
  let startIdx = 0;
  for (let i = 0; i < lineGroups.length; i++) {
    const endIdx = i < chosenBreaks.length ? chosenBreaks[i] + 1 : secNotes.length;
    const chunkNotes = secNotes.slice(startIdx, endIdx);
    if (chunkNotes.length === 0) return null;
    pairs.push({ notes: chunkNotes, tokens: lineGroups[i] });
    startIdx = endIdx;
  }
  return pairs;
}

function assignTokensToChunkNotes(params: {
  chunkNotes: UstNote[];
  chunkTokens: LyricSyllableToken[];
  language: LyricLanguage;
  aliasMode: AliasMode;
  preserveManualEdits: boolean;
  slurSet: Set<string>;
  bpm: number;
  maxEndSec?: number;
  sectionId?: string;
  autoAddLyricNotes?: boolean;
  pitchFrames?: PitchFrame[];
  vocalFlux?: { flux: Float32Array; rms: Float32Array; frameRate: number };
  pitchContour?: PitchContourPoint[];
}): { notes: UstNote[]; addedCount: number } {
  const {
    chunkTokens,
    language,
    aliasMode,
    preserveManualEdits,
    slurSet,
    bpm,
    maxEndSec,
    sectionId,
    autoAddLyricNotes = true,
    pitchFrames,
    vocalFlux,
    pitchContour,
  } = params;
  let workingNotes = params.chunkNotes;
  let addedCount = 0;

  const unprotectedSlots = workingNotes.filter(
    (n) => !(preserveManualEdits && n.userModified)
  ).length;
  if (chunkTokens.length > workingNotes.length && unprotectedSlots > 0) {
    const expanded = expandNotesForExtraSyllables({
      secNotes: workingNotes,
      targetCount: chunkTokens.length,
      preserveManualEdits,
      bpm,
      maxEndSec,
      sectionId,
      autoAddLyricNotes,
      pitchFrames,
      vocalFlux,
      pitchContour,
    });
    workingNotes = expanded.notes;
    addedCount = expanded.addedCount;
  }

  // Determine how many extra notes can become '-' slurs (from AI slur hints or shortest/lowest-conf ornamental notes)
  const effectiveSlurIds = new Set<string>(slurSet);
  let extraSlursBudget = Math.max(0, unprotectedSlots - chunkTokens.length);
  if (extraSlursBudget > 0) {
    let markedCount = 0;
    for (let i = 0; i < workingNotes.length; i++) {
      if (effectiveSlurIds.has(workingNotes[i].id) && !(preserveManualEdits && workingNotes[i].userModified)) {
        if (markedCount < extraSlursBudget && i > 0) {
          markedCount++;
        } else {
          effectiveSlurIds.delete(workingNotes[i].id);
        }
      }
    }
    extraSlursBudget -= markedCount;
  }

  const out: UstNote[] = [];
  let tokCursor = 0;
  for (let i = 0; i < workingNotes.length; i++) {
    const note = workingNotes[i];
    if (preserveManualEdits && note.userModified) {
      out.push(note);
      continue;
    }

    if (effectiveSlurIds.has(note.id) && tokCursor > 0) {
      out.push({
        ...note,
        lyric: '-',
        pronunciation: '-',
        alias: aliasMode === 'VCV' ? '- -' : '-',
        phonemeError: undefined,
      });
      continue;
    }

    if (tokCursor < chunkTokens.length) {
      const tok = chunkTokens[tokCursor];
      tokCursor++;
      out.push({
        ...note,
        lyric: tok.text,
        pronunciation: tok.pronunciation,
        alias: tok.alias,
        phonemeError: tok.phonemeError || validateSyllablePhoneme(tok, language),
      });
    } else {
      out.push({
        ...note,
        lyric: '-',
        pronunciation: '-',
        alias: aliasMode === 'VCV' ? '- -' : '-',
        phonemeError: undefined,
      });
    }
  }
  return { notes: out, addedCount };
}

export async function alignLyricsToNotesWithSections(params: {
  notes: UstNote[];
  sections: MusicSection[];
  syllables: LyricSyllableToken[];
  language: LyricLanguage;
  aliasMode: AliasMode;
  tuningStyle?: TuningStyle;
  preserveManualEdits?: boolean;
  bpm?: number;
  durationSec?: number;
  pitchContour?: PitchContourPoint[];
  pitchFrames?: PitchFrame[];
  vocalFlux?: { flux: Float32Array; rms: Float32Array; frameRate: number };
  slurNoteIds?: string[];
  aiTuningHints?: AiTuningHints;
  autoAddLyricNotes?: boolean;
}): Promise<{
  notes: UstNote[];
  warnings: AlignmentWarning[];
  usedGemini: boolean;
  addedNotesCount: number;
}> {
  const {
    notes,
    sections,
    syllables,
    language,
    aliasMode,
    tuningStyle = 'pro',
    preserveManualEdits = true,
    bpm = 120,
    durationSec,
    pitchContour,
    pitchFrames,
    vocalFlux,
    slurNoteIds = [],
    aiTuningHints,
    autoAddLyricNotes = true,
  } = params;
  const warnings: AlignmentWarning[] = [];

  const sortedSections = [...sections].sort((a, b) => a.startSec - b.startSec);
  let sortedNotes = [...notes].sort((a, b) => a.startSec - b.startSec);
  let totalAddedNotesCount = 0;

  if (sortedNotes.length === 0 && syllables.length > 0 && autoAddLyricNotes) {
    const vocalSecs = sortedSections.filter((s) => s.allowVocals);
    const rStart = vocalSecs[0]?.startSec ?? 0;
    const rEnd =
      vocalSecs[vocalSecs.length - 1]?.endSec ??
      durationSec ??
      Math.max(4, syllables.length * 0.25);
    sortedNotes = synthesizeLyricNotesAcrossRanges({
      rangeStart: rStart,
      rangeEnd: rEnd,
      count: syllables.length,
      bpm,
      fallbackMidi: sampleVocalPitchAtTime((rStart + rEnd) / 2, pitchFrames, pitchContour, 60),
      pitchFrames,
      pitchContour,
      vocalFlux,
      idPrefix: 'lyric-auto',
    });
    totalAddedNotesCount += sortedNotes.length;
  }

  if (sortedNotes.length === 0) {
    return {
      notes: [],
      warnings: [
        {
          sectionId: 'global',
          sectionName: '전체',
          type: 'deficit',
          syllableCount: syllables.length,
          noteCount: 0,
          message: '배치할 분석된 음표가 없습니다. 먼저 음원을 분석하거나 피아노 롤에 음표를 추가하세요.',
        },
      ],
      usedGemini: false,
      addedNotesCount: 0,
    };
  }

  const findSectionForTime = (t: number): MusicSection | undefined => {
    return sortedSections.find((s) => t >= s.startSec - 0.02 && t < s.endSec + 0.02);
  };

  const vocalNotes: UstNote[] = [];
  const skippedBySection = new Map<string, number>();

  for (const n of sortedNotes) {
    const mid = (n.startSec + n.endSec) / 2;
    const sec = findSectionForTime(mid);
    if (sec && !sec.allowVocals) {
      if (preserveManualEdits && n.userModified) {
        vocalNotes.push({ ...n, sectionId: sec.id });
      } else {
        skippedBySection.set(sec.id, (skippedBySection.get(sec.id) || 0) + 1);
      }
      continue;
    }
    vocalNotes.push({
      ...n,
      sectionId: sec?.id,
    });
  }

  for (const [secId, count] of skippedBySection.entries()) {
    const sec = sortedSections.find((s) => s.id === secId);
    if (sec) {
      warnings.push({
        sectionId: sec.id,
        sectionName: sec.name,
        type: 'skipped-instrumental',
        syllableCount: 0,
        noteCount: count,
        message: `${sec.name} 구간은 보컬 미허용(반주 구간) 설정이므로 감지된 ${count}개 음표를 보컬 트랙에서 제외했습니다.`,
      });
    }
  }

  if (syllables.length === 0) {
    return { notes: vocalNotes, warnings, usedGemini: false, addedNotesCount: totalAddedNotesCount };
  }

  const hasSectionHints = syllables.some((s) => Boolean(s.sectionHint));
  const vocalSections = sortedSections.filter((s) => s.allowVocals);

  const sectionNotesMap = new Map<string, UstNote[]>();
  for (const sec of vocalSections) {
    sectionNotesMap.set(sec.id, []);
  }
  const unassignedNotes: UstNote[] = [];

  for (const n of vocalNotes) {
    if (n.sectionId && sectionNotesMap.has(n.sectionId)) {
      sectionNotesMap.get(n.sectionId)!.push(n);
    } else {
      unassignedNotes.push(n);
    }
  }

  const sectionTokenBuckets = new Map<string, LyricSyllableToken[]>();
  for (const sec of vocalSections) {
    sectionTokenBuckets.set(sec.id, []);
  }

  if (hasSectionHints) {
    const unmatchedTokens: LyricSyllableToken[] = [];
    for (const tok of syllables) {
      if (!tok.sectionHint) {
        unmatchedTokens.push(tok);
        continue;
      }
      const hint = tok.sectionHint.toUpperCase();
      const targetSec =
        vocalSections.find((s) => s.name.toUpperCase() === hint) ||
        vocalSections.find((s) => s.name.toUpperCase().includes(hint) || hint.includes(s.name.toUpperCase()));
      if (targetSec) {
        sectionTokenBuckets.get(targetSec.id)!.push(tok);
      } else {
        unmatchedTokens.push(tok);
      }
    }
    if (unmatchedTokens.length > 0 && vocalSections.length > 0) {
      const firstEmpty = vocalSections.find((s) => (sectionTokenBuckets.get(s.id)?.length || 0) === 0) || vocalSections[0];
      sectionTokenBuckets.get(firstEmpty.id)!.push(...unmatchedTokens);
    }

    const chorusSource = vocalSections.find(
      (s) => s.repeatGroup === 'chorus' && (sectionTokenBuckets.get(s.id)?.length || 0) > 0
    );
    if (chorusSource) {
      const sourceTokens = sectionTokenBuckets.get(chorusSource.id)!;
      for (const sec of vocalSections) {
        if (sec.repeatGroup === 'chorus' && (sectionTokenBuckets.get(sec.id)?.length || 0) === 0) {
          sectionTokenBuckets.set(
            sec.id,
            sourceTokens.map((t, idx) => ({ ...t, id: `${t.id}-rep-${sec.id}-${idx}` }))
          );
        }
      }
    }
  } else {
    // Allocate syllables across vocal sections:
    // If syllables <= raw notes, fill sequentially from first vocal section;
    // If syllables > raw notes, distribute whole lyric lines / syllables proportionally by vocal duration so every vocal phrase receives added lyric notes!
    const totalVocalNotes = vocalNotes.length;
    if (vocalSections.length > 0) {
      if (syllables.length <= totalVocalNotes && totalVocalNotes > 0) {
        let cursor = 0;
        for (let i = 0; i < vocalSections.length; i++) {
          const sec = vocalSections[i];
          const secNotes = sectionNotesMap.get(sec.id) || [];
          if (i === vocalSections.length - 1) {
            sectionTokenBuckets.set(sec.id, syllables.slice(cursor));
          } else {
            const remaining = syllables.length - cursor;
            const takeCount = Math.min(remaining, secNotes.length);
            sectionTokenBuckets.set(sec.id, syllables.slice(cursor, cursor + takeCount));
            cursor += takeCount;
          }
        }
      } else {
        const lineGroups: LyricSyllableToken[][] = [];
        for (const tok of syllables) {
          const last = lineGroups[lineGroups.length - 1];
          if (!last || last[0].lineIndex !== tok.lineIndex) {
            lineGroups.push([tok]);
          } else {
            last.push(tok);
          }
        }

        const weights = vocalSections.map((sec) => {
          const sn = sectionNotesMap.get(sec.id) || [];
          if (sn.length > 0) {
            return sn.reduce((acc, n) => acc + Math.max(0.15, n.endSec - n.startSec), 0);
          }
          return autoAddLyricNotes ? Math.max(0.2, (sec.endSec - sec.startSec) * 0.5) : 0;
        });
        const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;

        if (lineGroups.length >= vocalSections.length && vocalSections.length >= 2) {
          let lineIdx = 0;
          let cumWeight = 0;
          for (let i = 0; i < vocalSections.length; i++) {
            const sec = vocalSections[i];
            if (i === vocalSections.length - 1) {
              sectionTokenBuckets.set(
                sec.id,
                lineGroups.slice(lineIdx).flat()
              );
            } else {
              cumWeight += weights[i];
              const targetEndLine = Math.min(
                lineGroups.length - (vocalSections.length - 1 - i),
                Math.max(lineIdx + 1, Math.round((cumWeight / totalWeight) * lineGroups.length))
              );
              sectionTokenBuckets.set(
                sec.id,
                lineGroups.slice(lineIdx, targetEndLine).flat()
              );
              lineIdx = targetEndLine;
            }
          }
        } else {
          let cursor = 0;
          for (let i = 0; i < vocalSections.length; i++) {
            const sec = vocalSections[i];
            if (i === vocalSections.length - 1) {
              sectionTokenBuckets.set(sec.id, syllables.slice(cursor));
            } else {
              const targetShare = Math.round((weights[i] / totalWeight) * syllables.length);
              const takeCount = Math.min(syllables.length - cursor, Math.max(0, targetShare));
              sectionTokenBuckets.set(sec.id, syllables.slice(cursor, cursor + takeCount));
              cursor += takeCount;
            }
          }
        }
      }
    }
  }

  const alignedNotes: UstNote[] = [];
  const globalSlurSet = new Set<string>(slurNoteIds);
  let usedGemini = false;
  const ai = getGeminiClient();

  // Joint Gemini phrasing review considering note MIDI, duration, BPM, and lyric syllables
  const imbalancedSections = vocalSections.filter((s) => {
    const nc = (sectionNotesMap.get(s.id) || []).length;
    const tc = (sectionTokenBuckets.get(s.id) || []).length;
    return nc > 0 && tc > 0 && Math.abs(nc - tc) <= 10 && nc !== tc;
  });

  if (ai && imbalancedSections.length > 0 && imbalancedSections.length <= 4) {
    try {
      const summary = imbalancedSections.map((s) => {
        const sn = sectionNotesMap.get(s.id) || [];
        const st = sectionTokenBuckets.get(s.id) || [];
        return {
          sectionId: s.id,
          sectionName: s.name,
          bpm,
          noteCount: sn.length,
          notes: sn.map((n, idx) => ({
            i: idx,
            ms: Math.round((n.endSec - n.startSec) * 1000),
            gapNextMs:
              idx < sn.length - 1 ? Math.round((sn[idx + 1].startSec - n.endSec) * 1000) : 999,
            midi: n.midi,
          })),
          syllables: st.map((t) => ({ t: t.text, line: t.lineIndex })),
        };
      });

      const res = await withTimeout(
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: `Language: ${LANGUAGE_LABELS[language]}. Jointly consider the melody notes (MIDI pitch, ms duration, gap to next note, ${bpm} BPM) and lyric syllables/line breaks. Return splitNoteIndices (long sustained notes that hold multiple sung syllables when syllables > notes) and slurNoteIndices (ornamental/passing/held notes that extend a vowel as '-' when notes > syllables).`,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                suggestions: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      sectionId: { type: Type.STRING },
                      splitNoteIndices: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                      slurNoteIndices: { type: Type.ARRAY, items: { type: Type.INTEGER } },
                    },
                    required: ['sectionId'],
                  },
                },
              },
            },
            systemInstruction: `Joint song + lyrics alignment data: ${JSON.stringify(summary)}`,
          },
        }),
        14000,
        'Gemini 노래·가사 배치 검토'
      );

      const parsed = JSON.parse((res.text ?? '{}').trim()) as {
        suggestions?: Array<{
          sectionId: string;
          splitNoteIndices?: number[];
          slurNoteIndices?: number[];
        }>;
      };

      if (parsed.suggestions && parsed.suggestions.length > 0) {
        usedGemini = true;
        for (const sug of parsed.suggestions) {
          const sn = sectionNotesMap.get(sug.sectionId);
          const st = sectionTokenBuckets.get(sug.sectionId);
          if (!sn || !st) continue;

          if (sn.length > st.length && sug.slurNoteIndices && sug.slurNoteIndices.length > 0) {
            for (const sIdx of sug.slurNoteIndices) {
              if (sIdx > 0 && sIdx < sn.length) {
                globalSlurSet.add(sn[sIdx].id);
              }
            }
          }

          if (st.length > sn.length && sug.splitNoteIndices && sug.splitNoteIndices.length > 0) {
            const needed = st.length - sn.length;
            let splitsDone = 0;
            const expanded: UstNote[] = [];
            for (let i = 0; i < sn.length; i++) {
              const n = sn[i];
              const dur = n.endSec - n.startSec;
              if (
                splitsDone < needed &&
                !(preserveManualEdits && n.userModified) &&
                sug.splitNoteIndices.includes(i) &&
                dur >= 0.18
              ) {
                const splits = findAcousticSplitTimes(
                  n.startSec,
                  n.endSec,
                  2,
                  pitchFrames,
                  vocalFlux?.flux,
                  vocalFlux?.rms,
                  vocalFlux?.frameRate,
                  pitchContour
                );
                const mid = splits[0] ?? Number(((n.startSec + n.endSec) / 2).toFixed(4));
                expanded.push({ ...n, endSec: mid });
                expanded.push({ ...n, id: `${n.id}-sp`, startSec: mid });
                splitsDone++;
              } else {
                expanded.push(n);
              }
            }
            sectionNotesMap.set(sug.sectionId, expanded);
          }
        }
      }
    } catch {
      // Non-fatal fallback
    }
  }

  const fallbackGlobalMidi =
    vocalNotes.length > 0
      ? Math.round(vocalNotes.reduce((a, n) => a + n.midi, 0) / vocalNotes.length)
      : 60;

  for (const sec of vocalSections) {
    let secNotes = sectionNotesMap.get(sec.id) || [];
    const secTokens = sectionTokenBuckets.get(sec.id) || [];

    if (secNotes.length === 0 && secTokens.length === 0) continue;

    if (secTokens.length === 0 && secNotes.length > 0) {
      warnings.push({
        sectionId: sec.id,
        sectionName: sec.name,
        type: 'surplus',
        syllableCount: 0,
        noteCount: secNotes.length,
        message: `${sec.name} 구간에 ${secNotes.length}개의 음표가 있으나 배정된 가사가 없습니다.`,
      });
      alignedNotes.push(...secNotes);
      continue;
    }

    if (secNotes.length === 0 && secTokens.length > 0) {
      if (autoAddLyricNotes) {
        secNotes = synthesizeLyricNotesAcrossRanges({
          rangeStart: sec.startSec,
          rangeEnd: sec.endSec,
          count: secTokens.length,
          bpm,
          fallbackMidi: sampleVocalPitchAtTime(
            (sec.startSec + sec.endSec) / 2,
            pitchFrames,
            pitchContour,
            fallbackGlobalMidi
          ),
          sectionId: sec.id,
          pitchFrames,
          pitchContour,
          vocalFlux,
          idPrefix: `lyric-${sec.id}`,
        });
        totalAddedNotesCount += secNotes.length;
      }
      if (secNotes.length === 0) {
        warnings.push({
          sectionId: sec.id,
          sectionName: sec.name,
          type: 'deficit',
          syllableCount: secTokens.length,
          noteCount: 0,
          message: `${sec.name} 구간에 가사 ${secTokens.length}음절이 있으나 분석된 음표가 0개입니다.`,
        });
        continue;
      }
    }

    // Try phrase-to-line alignment first so line breaks match breathing pauses in the song
    const lineChunks = partitionNotesByLyricLines(secNotes, secTokens);
    let secAligned: UstNote[];
    if (lineChunks) {
      secAligned = [];
      for (let ci = 0; ci < lineChunks.length; ci++) {
        const chunk = lineChunks[ci];
        const nextChunkFirstStart =
          ci < lineChunks.length - 1 ? lineChunks[ci + 1].notes[0]?.startSec - 0.02 : undefined;
        const chunkMaxEnd =
          nextChunkFirstStart !== undefined
            ? Math.min(sec.endSec, nextChunkFirstStart)
            : sec.endSec;
        const assignedChunk = assignTokensToChunkNotes({
          chunkNotes: chunk.notes,
          chunkTokens: chunk.tokens,
          language,
          aliasMode,
          preserveManualEdits,
          slurSet: globalSlurSet,
          bpm,
          maxEndSec: chunkMaxEnd,
          sectionId: sec.id,
          autoAddLyricNotes,
          pitchFrames,
          vocalFlux,
          pitchContour,
        });
        secAligned.push(...assignedChunk.notes);
        totalAddedNotesCount += assignedChunk.addedCount;
      }
    } else {
      const assignedSec = assignTokensToChunkNotes({
        chunkNotes: secNotes,
        chunkTokens: secTokens,
        language,
        aliasMode,
        preserveManualEdits,
        slurSet: globalSlurSet,
        bpm,
        maxEndSec: sec.endSec,
        sectionId: sec.id,
        autoAddLyricNotes,
        pitchFrames,
        vocalFlux,
        pitchContour,
      });
      secAligned = assignedSec.notes;
      totalAddedNotesCount += assignedSec.addedCount;
    }

    if (secTokens.length > secAligned.length) {
      warnings.push({
        sectionId: sec.id,
        sectionName: sec.name,
        type: 'deficit',
        syllableCount: secTokens.length,
        noteCount: secAligned.length,
        message: `${sec.name} 구간: 가사(${secTokens.length}음절)가 음표(${secAligned.length}개)보다 ${secTokens.length - secAligned.length}개 많아 일부 음절이 누락되었습니다.`,
      });
    } else if (secAligned.length > secTokens.length) {
      warnings.push({
        sectionId: sec.id,
        sectionName: sec.name,
        type: 'surplus',
        syllableCount: secTokens.length,
        noteCount: secAligned.length,
        message: `${sec.name} 구간: 음표(${secAligned.length}개)가 가사(${secTokens.length}음절)보다 ${secAligned.length - secTokens.length}개 많아 남는 음표를 연장음('-')으로 처리했습니다.`,
      });
    }

    alignedNotes.push(...secAligned);
  }

  for (const n of unassignedNotes) {
    alignedNotes.push(n);
  }

  alignedNotes.sort((a, b) => a.startSec - b.startSec);
  const tunedNotes = applyProfessionalNoteTuning(
    alignedNotes,
    aliasMode,
    tuningStyle,
    preserveManualEdits,
    aiTuningHints
  );

  return { notes: tunedNotes, warnings, usedGemini, addedNotesCount: totalAddedNotesCount };
}

export async function auditAndCorrectTuning(params: {
  notes: UstNote[];
  sections: MusicSection[];
  syllables: LyricSyllableToken[];
  language: LyricLanguage;
  aliasMode: AliasMode;
  tuningStyle?: TuningStyle;
  bpm: number;
  applyAutoFix: boolean;
  preserveManualEdits?: boolean;
}): Promise<{
  issues: TuningAuditIssue[];
  correctedNotes: UstNote[];
  proposedDiffs: ProposedNoteEdit[];
  reviewSummary: string;
  usedGemini: boolean;
}> {
  const {
    notes,
    sections,
    syllables,
    language,
    aliasMode,
    tuningStyle = 'pro',
    bpm,
    applyAutoFix,
    preserveManualEdits = true,
  } = params;

  const issues: TuningAuditIssue[] = [];
  let workingNotes = [...notes]
    .sort((a, b) => a.startSec - b.startSec)
    .map((n) => ({ ...n }));
  const sortedSections = [...sections].sort((a, b) => a.startSec - b.startSec);

  // 1. Check timing mismatches (overlaps, micro-notes, non-vocal sections)
  const minDurSec = Math.max(0.035, (60 / Math.max(40, bpm)) / 8);
  for (let i = 0; i < workingNotes.length; i++) {
    const cur = workingNotes[i];
    const dur = cur.endSec - cur.startSec;
    if (dur < 0.04) {
      issues.push({
        id: `timing-short-${cur.id}`,
        category: 'timing-mismatch',
        severity: 'warning',
        noteId: cur.id,
        message: `음표 '${cur.lyric}'의 길이가 너무 짧습니다(${Math.round(dur * 1000)}ms).`,
        autoFixable: true,
      });
      if (applyAutoFix && !(preserveManualEdits && cur.userModified)) {
        cur.endSec = Number((cur.startSec + minDurSec).toFixed(4));
      }
    }

    if (i < workingNotes.length - 1) {
      const next = workingNotes[i + 1];
      if (cur.endSec > next.startSec + 0.001) {
        issues.push({
          id: `timing-overlap-${cur.id}`,
          category: 'timing-mismatch',
          severity: 'error',
          noteId: cur.id,
          message: `'${cur.lyric}' 음표가 다음 음표('${next.lyric}')와 겹칩니다.`,
          autoFixable: true,
        });
        if (applyAutoFix && !(preserveManualEdits && cur.userModified)) {
          cur.endSec = Number(Math.max(cur.startSec + 0.04, next.startSec).toFixed(4));
        }
      }
    }

    const mid = (cur.startSec + cur.endSec) / 2;
    const sec = sortedSections.find((s) => mid >= s.startSec && mid < s.endSec);
    if (sec && !sec.allowVocals) {
      issues.push({
        id: `timing-nonvocal-${cur.id}`,
        category: 'timing-mismatch',
        severity: 'warning',
        noteId: cur.id,
        sectionId: sec.id,
        message: `'${cur.lyric}' 음표가 반주 전용 구간(${sec.name}) 안에 배치되어 있습니다.`,
        autoFixable: false,
      });
    }
  }

  // 2. Check missing lyrics, syllable order, and phoneme conversion errors
  for (let i = 0; i < workingNotes.length; i++) {
    const n = workingNotes[i];
    const isMissing = !n.lyric || !n.lyric.trim() || n.lyric === 'la';
    if (isMissing && syllables.length > 0) {
      issues.push({
        id: `missing-lyric-${n.id}`,
        category: 'missing-lyric',
        severity: 'warning',
        noteId: n.id,
        message: `${i + 1}번째 음표(${n.startSec.toFixed(2)}s)에 가사가 배정되지 않았습니다.`,
        autoFixable: true,
      });
    }

    if ((n.lyric === '-' || n.alias === '-') && i === 0) {
      issues.push({
        id: `order-leading-slur-${n.id}`,
        category: 'syllable-order',
        severity: 'warning',
        noteId: n.id,
        message: `첫 번째 음표가 연장음('-')으로 시작합니다. 시작 음절이 필요합니다.`,
        autoFixable: false,
      });
    }

    const pErr = validateSyllablePhoneme(
      { text: n.lyric, pronunciation: n.pronunciation, alias: n.alias },
      language
    );
    if (pErr) {
      n.phonemeError = pErr;
      issues.push({
        id: `phoneme-${n.id}`,
        category: 'phoneme-error',
        severity: 'error',
        noteId: n.id,
        message: `음표 '${n.lyric}' 발음 오류: ${pErr}`,
        autoFixable: true,
      });
    } else {
      n.phonemeError = undefined;
    }
  }

  // 3. Check repeated chorus lyric consistency
  const chorusSections = sortedSections.filter(
    (s) => s.allowVocals && s.repeatGroup === 'chorus'
  );
  if (chorusSections.length >= 2) {
    const getSecLyrics = (sec: MusicSection) =>
      workingNotes
        .filter((n) => {
          const mid = (n.startSec + n.endSec) / 2;
          return mid >= sec.startSec && mid < sec.endSec;
        })
        .map((n) => n.lyric)
        .filter((l) => l && l !== '-' && l !== 'la');

    const baseLyrics = getSecLyrics(chorusSections[0]);
    for (let c = 1; c < chorusSections.length; c++) {
      const targetSec = chorusSections[c];
      const targetNotes = workingNotes.filter((n) => {
        const mid = (n.startSec + n.endSec) / 2;
        return mid >= targetSec.startSec && mid < targetSec.endSec;
      });
      const targetLyrics = getSecLyrics(targetSec);
      if (
        baseLyrics.length > 0 &&
        (targetLyrics.length === 0 || targetLyrics.join('') !== baseLyrics.join(''))
      ) {
        issues.push({
          id: `chorus-mismatch-${targetSec.id}`,
          category: 'chorus-mismatch',
          severity: 'warning',
          sectionId: targetSec.id,
          message: `반복 후렴구 '${targetSec.name}'의 가사가 '${chorusSections[0].name}'와 일치하지 않습니다.`,
          autoFixable: true,
        });

        if (applyAutoFix) {
          const baseNotes = workingNotes.filter((n) => {
            const mid = (n.startSec + n.endSec) / 2;
            return mid >= chorusSections[0].startSec && mid < chorusSections[0].endSec;
          });
          for (let k = 0; k < targetNotes.length && k < baseNotes.length; k++) {
            if (preserveManualEdits && targetNotes[k].userModified) continue;
            targetNotes[k].lyric = baseNotes[k].lyric;
            targetNotes[k].pronunciation = baseNotes[k].pronunciation;
            targetNotes[k].alias = baseNotes[k].alias;
            targetNotes[k].phonemeError = baseNotes[k].phonemeError;
          }
        }
      }
    }
  }

  // 4. Count mismatch check across vocal notes vs syllables
  const vocalNoteCount = workingNotes.filter((n) => {
    const mid = (n.startSec + n.endSec) / 2;
    const sec = sortedSections.find((s) => mid >= s.startSec && mid < s.endSec);
    return !sec || sec.allowVocals;
  }).length;

  if (syllables.length > 0 && vocalNoteCount !== syllables.length) {
    issues.push({
      id: 'global-count-mismatch',
      category: 'count-mismatch',
      severity: 'warning',
      message: `전체 보컬 음표(${vocalNoteCount}개)와 가사 음절(${syllables.length}개) 개수가 다릅니다.`,
      autoFixable: true,
    });
  }

  // 5. Use Gemini to repair phoneme conversion errors if requested
  let usedGemini = false;
  const ai = getGeminiClient();
  const errorNotes = workingNotes.filter((n) => Boolean(n.phonemeError));

  if (applyAutoFix && ai && errorNotes.length > 0) {
    try {
      const resp = await withTimeout(
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: `Convert these untranslated singing syllables for ${LANGUAGE_LABELS[language]} into UTAU ${aliasMode} pronunciation & alias:\n${errorNotes
            .map((n) => `${n.id}: ${n.lyric}`)
            .join('\n')}`,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                fixed: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      id: { type: Type.STRING },
                      pronunciation: { type: Type.STRING },
                      alias: { type: Type.STRING },
                    },
                    required: ['id', 'pronunciation', 'alias'],
                  },
                },
              },
            },
          },
        }),
        14000,
        'Gemini 발음 오류 보정'
      );
      const parsed = JSON.parse((resp.text ?? '{}').trim()) as {
        fixed?: Array<{ id: string; pronunciation: string; alias: string }>;
      };
      if (parsed.fixed) {
        usedGemini = true;
        for (const f of parsed.fixed) {
          const target = workingNotes.find((n) => n.id === f.id);
          if (target && !(preserveManualEdits && target.userModified)) {
            target.pronunciation = f.pronunciation;
            target.alias = f.alias;
            target.phonemeError = validateSyllablePhoneme(
              { text: target.lyric, pronunciation: target.pronunciation, alias: target.alias },
              language
            );
          }
        }
      }
    } catch {
      // ignore non-fatal Gemini error
    }
  }

  const tunedProposed = applyAutoFix
    ? applyProfessionalNoteTuning(workingNotes, aliasMode, tuningStyle, preserveManualEdits)
    : workingNotes;

  const proposedDiffs: ProposedNoteEdit[] = [];
  const origMap = new Map(notes.map((n) => [n.id, n]));
  for (const cur of tunedProposed) {
    const orig = origMap.get(cur.id);
    if (!orig) continue;
    const changes: string[] = [];
    if (orig.alias !== cur.alias || orig.pronunciation !== cur.pronunciation) {
      changes.push(`발음: ${orig.alias} → ${cur.alias}`);
    }
    if (Math.abs(orig.endSec - cur.endSec) > 0.002) {
      changes.push(`종료: ${orig.endSec.toFixed(2)}s → ${cur.endSec.toFixed(2)}s`);
    }
    if (
      (orig.preUtterance || 0) !== (cur.preUtterance || 0) ||
      (orig.voiceOverlap || 0) !== (cur.voiceOverlap || 0)
    ) {
      changes.push(
        `Pre/Ovl: ${orig.preUtterance || 0}/${orig.voiceOverlap || 0}ms → ${cur.preUtterance || 0}/${cur.voiceOverlap || 0}ms`
      );
    }
    if ((orig.vbr || '') !== (cur.vbr || '')) {
      changes.push(`VBR: ${cur.vbr ? '추가' : '제거'}`);
    }
    if (changes.length > 0) {
      proposedDiffs.push({
        noteId: cur.id,
        label: `${cur.lyric} (${cur.startSec.toFixed(2)}s)`,
        beforeSummary: `${orig.alias} · Pre ${orig.preUtterance || 0}ms`,
        afterSummary: changes.join(' · '),
        reason: cur.phonemeError ? '발음 오류 해결' : `${tuningStyle} 스타일 조교 및 연결 보정`,
      });
    }
  }

  const reviewSummary =
    issues.length === 0
      ? '가사 연결, 언어별 발음, 프레이즈 타이밍 및 음표 겹침 검수 결과 이상이 없습니다.'
      : `총 ${issues.length}건의 검수 항목이 발견되었으며 ${proposedDiffs.length}개 음표에 대한 보정안을 생성했습니다.`;

  return {
    issues,
    correctedNotes: tunedProposed,
    proposedDiffs,
    reviewSummary,
    usedGemini,
  };
}
