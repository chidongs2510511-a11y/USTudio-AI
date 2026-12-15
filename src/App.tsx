import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, X } from 'lucide-react';
import type {
  AliasMode,
  AlignmentWarning,
  AnalysisSettings,
  AudioAnalysisResult,
  LyricLanguage,
  LyricSyllableToken,
  MusicSection,
  PronunciationDictEntry,
  ProposedNoteEdit,
  TimeSignature,
  TuningAuditIssue,
  TuningStyle,
  UstNote,
  UstProjectFile,
} from './types/ust';
import { TopBar } from './components/TopBar';
import { LeftSidebar } from './components/LeftSidebar';
import {
  TimelineWaveform,
  type MonitorMode,
  type NoteGuideTone,
  type PlaybackCompareMode,
} from './components/TimelineWaveform';
import { PianoRoll } from './components/PianoRoll';
import { RightInspector } from './components/RightInspector';
import {
  DictionaryModal,
  OverwriteConfirmModal,
  SelfReviewModal,
  UstExportModal,
} from './components/Modals';
import {
  SECTION_CATEGORY_META,
  createDefaultSections,
  midiToFreq,
} from './utils/musicTheory';
import {
  fixOverlappingAndInvalidNotes,
  parseUstContent,
  validateUstProject,
} from './utils/ustExporter';
import { audioBufferToCompactWavFile } from './utils/audioPrep';
import {
  countVoicebankMatchedNotes,
  getOrDecodeVoiceSample,
  loadVoicebankFromZip,
  predecodeVoicebankForNotes,
  resolveOtoForNote,
  type LoadedVoicebank,
} from './utils/voicebank';
import { useI18n, type TranslationKey } from './i18n';

type TFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

async function parseApiJson<T>(
  res: Response,
  fallbackMsg: string,
  t?: TFn
): Promise<T & { error?: string }> {
  const raw = await res.text();
  let parsed: (T & { error?: string }) | null = null;
  if (raw) {
    try {
      parsed = JSON.parse(raw) as T & { error?: string };
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    if (parsed?.error) {
      throw new Error(parsed.error);
    }
    if (res.status === 413) {
      throw new Error(
        t
          ? t('errUploadTooLarge')
          : '업로드된 음원 파일 용량이 너무 큽니다. 더 작은 파일이나 MP3 형식을 사용해 주세요.'
      );
    }
    if (res.status === 502 || res.status === 504) {
      throw new Error(
        t ? t('errServerTimeout') : '서버 응답 시간이 초과되었습니다. 잠시 후 다시 시도해 주세요.'
      );
    }
    throw new Error(`${fallbackMsg} (HTTP ${res.status})`);
  }
  if (!parsed) {
    throw new Error(
      t ? t('errInvalidJson', { msg: fallbackMsg }) : `${fallbackMsg}: 서버 응답 형식이 올바르지 않습니다.`
    );
  }
  return parsed;
}

interface HistorySnapshot {
  notes: UstNote[];
  sections: MusicSection[];
}

const DEFAULT_SETTINGS: AnalysisSettings = {
  vocalIsolation: true,
  hasAccompaniment: true,
  separationStrength: 0.75,
  sensitivity: 0.65,
  quantizeGrid: '1/16',
  minNoteDurationMs: 100,
  autoAddLyricNotes: true,
  timeSignature: '4/4',
  manualBpm: null,
};

export default function App() {
  const { t } = useI18n();
  const [projectName, setProjectName] = useState('Untitled UST Project');
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [audioBuffer, setAudioBuffer] = useState<AudioBuffer | null>(null);
  const [analysisResult, setAnalysisResult] = useState<AudioAnalysisResult | null>(null);
  const [analysisSettings, setAnalysisSettings] = useState<AnalysisSettings>(DEFAULT_SETTINGS);

  const [bpm, setBpm] = useState(120);
  const [timeSignature, setTimeSignature] = useState<TimeSignature>('4/4');
  const [durationSec, setDurationSec] = useState(96);
  const [sections, setSections] = useState<MusicSection[]>(() => createDefaultSections(96));
  const [hasUserEditedSections, setHasUserEditedSections] = useState(false);
  const [selectedSectionId, setSelectedSectionId] = useState<string | null>('sec-2');

  const [notes, setNotes] = useState<UstNote[]>([]);
  const [selectedNoteIds, setSelectedNoteIds] = useState<string[]>([]);
  const [clipboardNotes, setClipboardNotes] = useState<UstNote[]>([]);

  // Undo/Redo stacks
  const [historyPast, setHistoryPast] = useState<HistorySnapshot[]>([]);
  const [historyFuture, setHistoryFuture] = useState<HistorySnapshot[]>([]);

  // Lyrics & Phonetics state
  const [language, setLanguage] = useState<LyricLanguage>('ko');
  const [aliasMode, setAliasMode] = useState<AliasMode>('CV');
  const [tuningStyle, setTuningStyle] = useState<TuningStyle>('pro');
  const [rawLyrics, setRawLyrics] = useState('');
  const [syllables, setSyllables] = useState<LyricSyllableToken[]>([]);
  const [customDictionary, setCustomDictionary] = useState<PronunciationDictEntry[]>([]);
  const [alignmentWarnings, setAlignmentWarnings] = useState<AlignmentWarning[]>([]);
  const [phoneticNotice, setPhoneticNotice] = useState<string | null>(null);

  // Timeline / Piano Roll viewport
  const [pxPerSec, setPxPerSec] = useState(72);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [snapEnabled, setSnapEnabled] = useState(true);

  // Playback state
  const [isPlaying, setIsPlaying] = useState(false);
  const [playheadSec, setPlayheadSec] = useState(0);
  const [loopSection, setLoopSection] = useState(false);
  const [metronomeEnabled, setMetronomeEnabled] = useState(false);
  const [monitorMode, setMonitorMode] = useState<MonitorMode>('mix');
  const [playbackCompareMode, setPlaybackCompareMode] = useState<PlaybackCompareMode>('compare');
  const [noteGuideTone, setNoteGuideTone] = useState<NoteGuideTone>('synth');
  const [originalVolume, setOriginalVolume] = useState(0.75);
  const [noteGuideVolume, setNoteGuideVolume] = useState(0.7);
  const [voicebank, setVoicebank] = useState<LoadedVoicebank | null>(null);
  const [isLoadingVoicebank, setIsLoadingVoicebank] = useState(false);

  // Async loading & modals & notifications
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isConvertingLyrics, setIsConvertingLyrics] = useState(false);
  const [isAligning, setIsAligning] = useState(false);
  const [isAuditing, setIsAuditing] = useState(false);
  const [isDictionaryOpen, setIsDictionaryOpen] = useState(false);
  const [isExportOpen, setIsExportOpen] = useState(false);
  const [overwriteConfirm, setOverwriteConfirm] = useState<{
    action: 'analyze' | 'align';
    protectedCount: number;
  } | null>(null);
  const [selfReviewData, setSelfReviewData] = useState<{
    isOpen: boolean;
    summary: string;
    issues: TuningAuditIssue[];
    diffs: ProposedNoteEdit[];
    correctedNotes: UstNote[];
  } | null>(null);
  const [toast, setToast] = useState<{ type: 'error' | 'info'; text: string } | null>(null);

  // Web Audio refs
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<AudioBufferSourceNode | null>(null);
  const masterAudioGainRef = useRef<GainNode | null>(null);
  const masterGuideGainRef = useRef<GainNode | null>(null);
  const activeGuideNodesRef = useRef<Array<{ stop: (when?: number) => void; disconnect: () => void }>>([]);
  const scheduledNoteIdsRef = useRef<Set<string>>(new Set());
  const playStartCtxTimeRef = useRef(0);
  const playStartOffsetRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const lastMetroBeatRef = useRef<number>(-1);
  const lastConvertedSigRef = useRef<string>('');

  const showToast = useCallback((type: 'error' | 'info', text: string) => {
    setToast({ type, text });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  // Computed beat/bar grid when no audio is analyzed yet
  const effectiveBeats = useMemo(() => {
    if (
      analysisResult?.beats &&
      analysisResult.beats.length > 0 &&
      Math.abs(analysisResult.detectedBpm - bpm) < 0.2
    ) {
      return analysisResult.beats;
    }
    const step = 60 / Math.max(40, bpm);
    const out: number[] = [];
    for (let t = 0; t < durationSec; t += step) {
      out.push(Number(t.toFixed(4)));
    }
    return out;
  }, [analysisResult, bpm, durationSec]);

  const effectiveBars = useMemo(() => {
    if (
      analysisResult?.bars &&
      analysisResult.bars.length > 0 &&
      Math.abs(analysisResult.detectedBpm - bpm) < 0.2 &&
      analysisResult.timeSignature === timeSignature
    ) {
      return analysisResult.bars;
    }
    const beatsPerBar = timeSignature === '3/4' ? 3 : timeSignature === '6/8' ? 6 : 4;
    return effectiveBeats.filter((_, idx) => idx % beatsPerBar === 0);
  }, [analysisResult, bpm, timeSignature, effectiveBeats]);

  const validationIssues = useMemo(
    () => validateUstProject(notes, bpm, sections),
    [notes, bpm, sections]
  );

  // History helpers
  const commitHistorySnapshot = useCallback(() => {
    setHistoryPast((prev) => [
      ...prev.slice(-39),
      {
        notes: notes.map((n) => ({ ...n })),
        sections: sections.map((s) => ({ ...s })),
      },
    ]);
    setHistoryFuture([]);
  }, [notes, sections]);

  const handleChangeNotes = useCallback(
    (nextNotes: UstNote[], recordHistory = true) => {
      if (recordHistory) {
        commitHistorySnapshot();
      }
      setNotes(nextNotes);
    },
    [commitHistorySnapshot]
  );

  const handleUndo = useCallback(() => {
    if (historyPast.length === 0) return;
    const previous = historyPast[historyPast.length - 1];
    setHistoryFuture((f) => [
      {
        notes: notes.map((n) => ({ ...n })),
        sections: sections.map((s) => ({ ...s })),
      },
      ...f.slice(0, 39),
    ]);
    setHistoryPast((p) => p.slice(0, -1));
    setNotes(previous.notes);
    setSections(previous.sections);
  }, [historyPast, notes, sections]);

  const handleRedo = useCallback(() => {
    if (historyFuture.length === 0) return;
    const next = historyFuture[0];
    setHistoryPast((p) => [
      ...p.slice(-39),
      {
        notes: notes.map((n) => ({ ...n })),
        sections: sections.map((s) => ({ ...s })),
      },
    ]);
    setHistoryFuture((f) => f.slice(1));
    setNotes(next.notes);
    setSections(next.sections);
  }, [historyFuture, notes, sections]);

  // Web Audio playback engine (Reference Audio + Instrumental Note Guide comparison bus)
  const stopAudioEngine = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (sourceNodeRef.current) {
      try {
        sourceNodeRef.current.stop();
        sourceNodeRef.current.disconnect();
      } catch {
        // ignore
      }
      sourceNodeRef.current = null;
    }
    for (const node of activeGuideNodesRef.current) {
      try {
        node.stop();
      } catch {
        // ignore
      }
      try {
        node.disconnect();
      } catch {
        // ignore
      }
    }
    activeGuideNodesRef.current = [];
    scheduledNoteIdsRef.current.clear();
    setIsPlaying(false);
  }, []);

  // Ensure live volume/compare mode updates without stopping playback
  useEffect(() => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    const effectiveMode: PlaybackCompareMode =
      !audioBuffer && notes.length > 0
        ? 'notes'
        : audioBuffer && notes.length === 0
        ? 'original'
        : playbackCompareMode;

    if (masterAudioGainRef.current) {
      const targetAudioGain =
        effectiveMode === 'notes' ? 0 : Math.max(0, Math.min(1, originalVolume));
      masterAudioGainRef.current.gain.setTargetAtTime(targetAudioGain, ctx.currentTime, 0.02);
    }
    if (masterGuideGainRef.current) {
      const targetGuideGain =
        effectiveMode === 'original' ? 0 : Math.max(0, Math.min(1, noteGuideVolume));
      masterGuideGainRef.current.gain.setTargetAtTime(targetGuideGain, ctx.currentTime, 0.02);
    }
  }, [audioBuffer, notes.length, playbackCompareMode, originalVolume, noteGuideVolume]);

  const scheduleGuideNote = useCallback(
    (
      ctx: AudioContext,
      dest: AudioNode,
      note: UstNote,
      whenStart: number,
      playDurSec: number,
      elapsedIntoNoteSec: number,
      tone: NoteGuideTone
    ) => {
      if (playDurSec <= 0.02) return;
      const baseFreq = midiToFreq(note.midi);
      const dynScale =
        (Math.max(40, Math.min(160, note.intensity || 100)) / 100) *
        (0.75 + 0.25 * (Math.max(40, Math.min(160, note.velocity || 100)) / 100));

      if (tone === 'voicebank' && voicebank) {
        const entry = resolveOtoForNote(voicebank, note);
        const decoded = entry ? voicebank.decodedCache.get(entry.wavPath) : undefined;
        if (entry && decoded) {
          const buf = decoded.buffer;
          const rate = Math.max(
            0.35,
            Math.min(2.8, Math.pow(2, (note.midi - decoded.baseMidi) / 12))
          );
          const offsetSec = Math.max(0, Math.min(buf.duration - 0.03, entry.offsetMs / 1000));
          const usableEndSec = Math.min(
            buf.duration,
            entry.cutoffMs < 0
              ? offsetSec + Math.abs(entry.cutoffMs) / 1000
              : Math.max(offsetSec + 0.06, buf.duration - entry.cutoffMs / 1000)
          );
          const consonantEndSec = Math.min(
            usableEndSec - 0.02,
            offsetSec + Math.max(0.03, entry.consonantMs / 1000)
          );
          const preLeadSec =
            elapsedIntoNoteSec < 0.02
              ? Math.min(0.06, (note.preUtterance ?? entry.preutteranceMs) / 1000)
              : 0;
          const actualStart = Math.max(ctx.currentTime, whenStart - preLeadSec);
          const totalDur = playDurSec + (whenStart - actualStart);

          const src = ctx.createBufferSource();
          src.buffer = buf;
          src.playbackRate.setValueAtTime(rate, actualStart);

          const startPos =
            elapsedIntoNoteSec > 0.02
              ? Math.min(usableEndSec - 0.025, offsetSec + elapsedIntoNoteSec * rate)
              : offsetSec;
          const availNoLoop = Math.max(0.02, usableEndSec - startPos);
          const sampleNeedDur = totalDur * rate;
          if (sampleNeedDur > availNoLoop && usableEndSec - consonantEndSec >= 0.04) {
            src.loop = true;
            src.loopStart = consonantEndSec;
            src.loopEnd = Math.max(consonantEndSec + 0.02, usableEndSec - 0.01);
          }

          if (elapsedIntoNoteSec < 0.02) {
            const pbsParts = (note.pbs || '-25;0').split(';').map((v) => Number.parseFloat(v));
            const pbsOffsetMs = Number.isFinite(pbsParts[0]) ? Math.max(0, pbsParts[0]) : 0;
            const startTenths = Number.isFinite(pbsParts[1]) ? pbsParts[1] : 0;
            const pbwList = (note.pbw || '')
              .split(',')
              .map((v) => Number.parseFloat(v))
              .filter((v) => Number.isFinite(v) && v > 0);
            const pbyList = (note.pby || '').split(',').map((v) => Number.parseFloat(v));

            if (pbwList.length > 0) {
              let cursorSec = whenStart + pbsOffsetMs / 1000;
              src.detune.setValueAtTime(startTenths * 10, actualStart);
              for (let k = 0; k < pbwList.length; k++) {
                cursorSec += pbwList[k] / 1000;
                if (cursorSec > actualStart + totalDur) break;
                const pyTenths = Number.isFinite(pbyList[k]) ? pbyList[k] : 0;
                src.detune.linearRampToValueAtTime(pyTenths * 10, cursorSec);
              }
            }
          }

          let vbLfo: OscillatorNode | null = null;
          if (note.vbr && note.vbr.trim() && playDurSec >= 0.25) {
            const vParts = note.vbr.split(',').map((v) => Number.parseFloat(v));
            const lenPct = Number.isFinite(vParts[0]) ? Math.max(10, Math.min(100, vParts[0])) : 65;
            const periodMs = Number.isFinite(vParts[1]) ? Math.max(60, vParts[1]) : 165;
            const depthCents = Number.isFinite(vParts[2]) ? Math.max(5, vParts[2]) : 30;
            const totalNoteDur = Math.max(playDurSec, note.endSec - note.startSec);
            const vbrStartOffset = Math.max(
              0,
              totalNoteDur * (1 - lenPct / 100) - elapsedIntoNoteSec
            );
            const vbrStartTime = whenStart + vbrStartOffset;
            const vbrEndTime = actualStart + totalDur;
            if (vbrStartTime < vbrEndTime - 0.06) {
              vbLfo = ctx.createOscillator();
              const vbLfoGain = ctx.createGain();
              vbLfo.frequency.setValueAtTime(1000 / periodMs, vbrStartTime);
              vbLfoGain.gain.setValueAtTime(0, actualStart);
              vbLfoGain.gain.setValueAtTime(0, vbrStartTime);
              vbLfoGain.gain.linearRampToValueAtTime(
                depthCents,
                Math.min(vbrEndTime - 0.02, vbrStartTime + 0.09)
              );
              vbLfoGain.gain.linearRampToValueAtTime(0, vbrEndTime);
              vbLfo.connect(vbLfoGain);
              vbLfoGain.connect(src.detune);
              vbLfo.start(vbrStartTime);
              vbLfo.stop(vbrEndTime + 0.02);
            }
          }

          const vbFilter = ctx.createBiquadFilter();
          vbFilter.type = 'lowpass';
          vbFilter.frequency.setValueAtTime(7500, actualStart);

          const vbEnv = ctx.createGain();
          const overlapFade = Math.min(
            0.035,
            Math.max(0.008, (note.voiceOverlap ?? entry.overlapMs) / 1000)
          );
          const releaseFade = Math.min(0.055, totalDur * 0.22);
          const vbPeak = Math.min(1.35, 0.85 * dynScale);
          vbEnv.gain.setValueAtTime(0.0001, actualStart);
          vbEnv.gain.linearRampToValueAtTime(vbPeak, actualStart + overlapFade);
          vbEnv.gain.setValueAtTime(
            vbPeak,
            Math.max(actualStart + overlapFade, actualStart + totalDur - releaseFade)
          );
          vbEnv.gain.linearRampToValueAtTime(0.0001, actualStart + totalDur + 0.015);

          src.connect(vbFilter);
          vbFilter.connect(vbEnv);
          vbEnv.connect(dest);

          src.start(actualStart, startPos);
          src.stop(actualStart + totalDur + 0.025);
          activeGuideNodesRef.current.push(src);
          if (vbLfo) activeGuideNodesRef.current.push(vbLfo);
          return;
        }
        if (entry && !decoded) {
          void getOrDecodeVoiceSample(ctx, voicebank, entry);
        }
      }

      const osc1 = ctx.createOscillator();
      const osc2 = ctx.createOscillator();
      const subGain = ctx.createGain();
      const filter = ctx.createBiquadFilter();
      const env = ctx.createGain();

      if (tone === 'piano') {
        osc1.type = 'triangle';
        osc2.type = 'sine';
        osc2.frequency.setValueAtTime(baseFreq * 2, whenStart);
        subGain.gain.setValueAtTime(0.22, whenStart);
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(Math.min(4800, baseFreq * 5.2), whenStart);
        filter.frequency.exponentialRampToValueAtTime(
          Math.max(420, baseFreq * 2.1),
          whenStart + Math.min(playDurSec, 0.85)
        );
      } else {
        osc1.type = 'sawtooth';
        osc2.type = 'triangle';
        osc2.frequency.setValueAtTime(baseFreq, whenStart);
        subGain.gain.setValueAtTime(0.45, whenStart);
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(Math.min(3400, Math.max(900, baseFreq * 3.6)), whenStart);
        filter.Q.setValueAtTime(1.1, whenStart);
      }

      osc1.frequency.setValueAtTime(baseFreq, whenStart);

      // Apply Mode2 pitch bend contour (PBS / PBW / PBY) when playing from start
      if (elapsedIntoNoteSec < 0.02) {
        const pbsParts = (note.pbs || '-25;0').split(';').map((v) => Number.parseFloat(v));
        const offsetMs = Number.isFinite(pbsParts[0]) ? Math.max(0, pbsParts[0]) : 0;
        const startTenths = Number.isFinite(pbsParts[1]) ? pbsParts[1] : 0;
        const pbwList = (note.pbw || '')
          .split(',')
          .map((v) => Number.parseFloat(v))
          .filter((v) => Number.isFinite(v) && v > 0);
        const pbyList = (note.pby || '').split(',').map((v) => Number.parseFloat(v));

        if (pbwList.length > 0) {
          let cursorSec = whenStart + offsetMs / 1000;
          const startFreq = baseFreq * Math.pow(2, startTenths / 120);
          osc1.frequency.setValueAtTime(startFreq, whenStart);
          if (tone !== 'piano') {
            osc2.frequency.setValueAtTime(startFreq, whenStart);
          } else {
            osc2.frequency.setValueAtTime(startFreq * 2, whenStart);
          }
          for (let k = 0; k < pbwList.length; k++) {
            cursorSec += pbwList[k] / 1000;
            if (cursorSec > whenStart + playDurSec) break;
            const pyTenths = Number.isFinite(pbyList[k]) ? pbyList[k] : 0;
            const targetFreq = baseFreq * Math.pow(2, pyTenths / 120);
            osc1.frequency.linearRampToValueAtTime(targetFreq, cursorSec);
            osc2.frequency.linearRampToValueAtTime(
              tone === 'piano' ? targetFreq * 2 : targetFreq,
              cursorSec
            );
          }
        }
      }

      // Apply organic Vibrato (VBR) on sustained notes
      let lfoOsc: OscillatorNode | null = null;
      let lfoGain: GainNode | null = null;
      if (note.vbr && note.vbr.trim() && playDurSec >= 0.25) {
        const vParts = note.vbr.split(',').map((v) => Number.parseFloat(v));
        const lenPct = Number.isFinite(vParts[0]) ? Math.max(10, Math.min(100, vParts[0])) : 65;
        const periodMs = Number.isFinite(vParts[1]) ? Math.max(60, vParts[1]) : 165;
        const depthCents = Number.isFinite(vParts[2]) ? Math.max(5, vParts[2]) : 30;
        const totalNoteDur = Math.max(playDurSec, note.endSec - note.startSec);
        const vbrStartOffset = Math.max(0, totalNoteDur * (1 - lenPct / 100) - elapsedIntoNoteSec);
        const vbrStartTime = whenStart + vbrStartOffset;
        const vbrEndTime = whenStart + playDurSec;
        if (vbrStartTime < vbrEndTime - 0.06) {
          lfoOsc = ctx.createOscillator();
          lfoGain = ctx.createGain();
          lfoOsc.frequency.setValueAtTime(1000 / periodMs, vbrStartTime);
          const ampHz = baseFreq * (Math.pow(2, depthCents / 1200) - 1);
          lfoGain.gain.setValueAtTime(0, whenStart);
          lfoGain.gain.setValueAtTime(0, vbrStartTime);
          lfoGain.gain.linearRampToValueAtTime(
            ampHz,
            Math.min(vbrEndTime - 0.02, vbrStartTime + 0.09)
          );
          lfoGain.gain.linearRampToValueAtTime(0, vbrEndTime);
          lfoOsc.connect(lfoGain);
          lfoGain.connect(osc1.frequency);
          lfoOsc.start(vbrStartTime);
          lfoOsc.stop(vbrEndTime + 0.02);
        }
      }

      // Envelope following exact short vs. long note length
      const peakAmp = (tone === 'piano' ? 0.24 : 0.19) * dynScale;
      const attack = tone === 'piano' ? 0.008 : Math.min(0.024, playDurSec * 0.15);
      const release = Math.min(0.045, playDurSec * 0.22);
      const releaseStart = Math.max(whenStart + attack, whenStart + playDurSec - release);

      env.gain.setValueAtTime(0.0001, whenStart);
      env.gain.linearRampToValueAtTime(peakAmp, whenStart + attack);
      if (tone === 'piano') {
        env.gain.exponentialRampToValueAtTime(
          Math.max(0.015, peakAmp * 0.42),
          releaseStart
        );
      } else {
        env.gain.setValueAtTime(peakAmp * 0.88, releaseStart);
      }
      env.gain.linearRampToValueAtTime(0.0001, whenStart + playDurSec + 0.015);

      osc1.connect(filter);
      osc2.connect(subGain);
      subGain.connect(filter);
      filter.connect(env);
      env.connect(dest);

      osc1.start(whenStart);
      osc2.start(whenStart);
      const stopAt = whenStart + playDurSec + 0.03;
      osc1.stop(stopAt);
      osc2.stop(stopAt);

      activeGuideNodesRef.current.push(osc1, osc2);
      if (lfoOsc) activeGuideNodesRef.current.push(lfoOsc);
    },
    [voicebank]
  );

  const handlePreviewNote = useCallback(
    async (note: UstNote) => {
      if (isPlaying) return;
      if (!audioCtxRef.current) {
        audioCtxRef.current = new AudioContext();
      }
      const ctx = audioCtxRef.current;
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      if (noteGuideTone === 'voicebank' && voicebank) {
        const entry = resolveOtoForNote(voicebank, note);
        if (entry) {
          await getOrDecodeVoiceSample(ctx, voicebank, entry);
        }
      }
      const g = ctx.createGain();
      g.gain.value = Math.max(0.25, noteGuideVolume);
      g.connect(ctx.destination);
      const previewDur = Math.max(0.12, Math.min(0.45, note.endSec - note.startSec));
      scheduleGuideNote(ctx, g, note, ctx.currentTime, previewDur, 0, noteGuideTone);
    },
    [isPlaying, noteGuideTone, noteGuideVolume, scheduleGuideNote, voicebank]
  );

  const triggerMetronomeClick = useCallback((isDownbeat: boolean) => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = isDownbeat ? 1100 : 780;
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.045);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.05);
  }, []);

  const startPlaybackFrom = useCallback(
    async (startSec: number) => {
      if (!audioBuffer && notes.length === 0) return;
      stopAudioEngine();

      if (!audioCtxRef.current) {
        audioCtxRef.current = new AudioContext();
      }
      const ctx = audioCtxRef.current;
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

      if (noteGuideTone === 'voicebank' && voicebank && notes.length > 0) {
        await predecodeVoicebankForNotes(ctx, voicebank, notes);
      }

      const effectiveMode: PlaybackCompareMode =
        !audioBuffer && notes.length > 0
          ? 'notes'
          : audioBuffer && notes.length === 0
          ? 'original'
          : playbackCompareMode;

      // Setup master Reference Audio Gain & Note Guide Gain
      const audioMaster = ctx.createGain();
      audioMaster.gain.value =
        effectiveMode === 'notes' ? 0 : Math.max(0, Math.min(1, originalVolume));
      audioMaster.connect(ctx.destination);
      masterAudioGainRef.current = audioMaster;

      const guideMaster = ctx.createGain();
      guideMaster.gain.value =
        effectiveMode === 'original' ? 0 : Math.max(0, Math.min(1, noteGuideVolume));
      guideMaster.connect(ctx.destination);
      masterGuideGainRef.current = guideMaster;

      const maxNotesEnd = notes.reduce((acc, n) => Math.max(acc, n.endSec), 0);
      const totalPlayDuration = Math.max(audioBuffer?.duration || 0, maxNotesEnd, durationSec);
      const clampedStart = Math.max(0, Math.min(Math.max(0.1, totalPlayDuration - 0.05), startSec));

      if (audioBuffer && clampedStart < audioBuffer.duration - 0.03) {
        const source = ctx.createBufferSource();
        source.buffer = audioBuffer;

        if (monitorMode === 'mix') {
          source.connect(audioMaster);
        } else if (monitorMode === 'vocal' && audioBuffer.numberOfChannels >= 2) {
          const hp = ctx.createBiquadFilter();
          hp.type = 'highpass';
          hp.frequency.value = 115;
          const lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.value = 4000;
          const splitter = ctx.createChannelSplitter(2);
          const centerMix = ctx.createGain();
          centerMix.gain.value = 0.6;
          source.connect(splitter);
          splitter.connect(centerMix, 0);
          splitter.connect(centerMix, 1);
          centerMix.connect(hp);
          hp.connect(lp);
          lp.connect(audioMaster);
        } else if (monitorMode === 'inst' && audioBuffer.numberOfChannels >= 2) {
          const splitter = ctx.createChannelSplitter(2);
          const inv = ctx.createGain();
          inv.gain.value = -1;
          const sideSum = ctx.createGain();
          sideSum.gain.value = 0.85;
          source.connect(splitter);
          splitter.connect(sideSum, 0);
          splitter.connect(inv, 1);
          inv.connect(sideSum);
          sideSum.connect(audioMaster);

          const monoSum = ctx.createGain();
          monoSum.gain.value = 0.5;
          splitter.connect(monoSum, 0);
          splitter.connect(monoSum, 1);

          const bassLp = ctx.createBiquadFilter();
          bassLp.type = 'lowpass';
          bassLp.frequency.value = 120;
          monoSum.connect(bassLp);
          bassLp.connect(audioMaster);

          const airHp = ctx.createBiquadFilter();
          airHp.type = 'highpass';
          airHp.frequency.value = 5200;
          monoSum.connect(airHp);
          airHp.connect(audioMaster);
        } else if (monitorMode === 'inst') {
          const bassLp = ctx.createBiquadFilter();
          bassLp.type = 'lowpass';
          bassLp.frequency.value = 220;
          const airHp = ctx.createBiquadFilter();
          airHp.type = 'highpass';
          airHp.frequency.value = 3400;
          source.connect(bassLp);
          source.connect(airHp);
          bassLp.connect(audioMaster);
          airHp.connect(audioMaster);
        } else {
          const hp = ctx.createBiquadFilter();
          hp.type = 'highpass';
          hp.frequency.value = 115;
          const lp = ctx.createBiquadFilter();
          lp.type = 'lowpass';
          lp.frequency.value = 3800;
          source.connect(hp);
          hp.connect(lp);
          lp.connect(audioMaster);
        }

        source.start(0, clampedStart);
        sourceNodeRef.current = source;
      }

      playStartCtxTimeRef.current = ctx.currentTime;
      playStartOffsetRef.current = clampedStart;
      lastMetroBeatRef.current = Math.floor((clampedStart * bpm) / 60);
      scheduledNoteIdsRef.current.clear();
      setIsPlaying(true);

      const sortedPlayNotes = [...notes].sort((a, b) => a.startSec - b.startSec);

      // Immediately play any sustained note already crossing clampedStart
      for (const n of sortedPlayNotes) {
        if (n.startSec < clampedStart && n.endSec > clampedStart + 0.03) {
          scheduledNoteIdsRef.current.add(n.id);
          scheduleGuideNote(
            ctx,
            guideMaster,
            n,
            ctx.currentTime,
            n.endSec - clampedStart,
            clampedStart - n.startSec,
            noteGuideTone
          );
        }
      }

      const loopSecObj = loopSection
        ? sections.find((s) => s.id === selectedSectionId) || null
        : null;

      const tick = () => {
        const nowCtx = ctx.currentTime;
        const current = playStartOffsetRef.current + (nowCtx - playStartCtxTimeRef.current);

        if (loopSecObj && current >= loopSecObj.endSec) {
          startPlaybackFrom(loopSecObj.startSec);
          return;
        }

        if (current >= totalPlayDuration) {
          setPlayheadSec(0);
          stopAudioEngine();
          return;
        }

        // Lookahead scheduler (140ms window) for exact note starts and durations
        const lookaheadEnd = current + 0.14;
        for (const n of sortedPlayNotes) {
          if (scheduledNoteIdsRef.current.has(n.id)) continue;
          if (n.startSec >= current - 0.02 && n.startSec <= lookaheadEnd) {
            if (loopSecObj && n.startSec >= loopSecObj.endSec) continue;
            scheduledNoteIdsRef.current.add(n.id);
            const delaySec = Math.max(0, n.startSec - current);
            const dur = Math.max(0.03, n.endSec - n.startSec);
            scheduleGuideNote(ctx, guideMaster, n, nowCtx + delaySec, dur, 0, noteGuideTone);
          }
        }

        if (metronomeEnabled) {
          const beatIdx = Math.floor((current * bpm) / 60);
          if (beatIdx > lastMetroBeatRef.current) {
            lastMetroBeatRef.current = beatIdx;
            const beatsPerBar = timeSignature === '3/4' ? 3 : timeSignature === '6/8' ? 6 : 4;
            triggerMetronomeClick(beatIdx % beatsPerBar === 0);
          }
        }

        setPlayheadSec(current);
        rafRef.current = requestAnimationFrame(tick);
      };

      rafRef.current = requestAnimationFrame(tick);
    },
    [
      audioBuffer,
      bpm,
      durationSec,
      loopSection,
      metronomeEnabled,
      monitorMode,
      noteGuideTone,
      noteGuideVolume,
      notes,
      originalVolume,
      playbackCompareMode,
      scheduleGuideNote,
      sections,
      selectedSectionId,
      stopAudioEngine,
      timeSignature,
      triggerMetronomeClick,
      voicebank,
    ]
  );

  const handleTogglePlay = useCallback(() => {
    if (!audioBuffer && notes.length === 0) return;
    if (isPlaying) {
      stopAudioEngine();
    } else {
      startPlaybackFrom(playheadSec);
    }
  }, [audioBuffer, isPlaying, notes.length, playheadSec, startPlaybackFrom, stopAudioEngine]);

  const handleStop = useCallback(() => {
    stopAudioEngine();
    setPlayheadSec(0);
  }, [stopAudioEngine]);

  const handleSeek = useCallback(
    (sec: number) => {
      setPlayheadSec(sec);
      if (isPlaying) {
        startPlaybackFrom(sec);
      }
    },
    [isPlaying, startPlaybackFrom]
  );

  useEffect(() => {
    if (isPlaying) {
      startPlaybackFrom(playheadSec);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monitorMode, loopSection, metronomeEnabled, noteGuideTone]);

  useEffect(() => {
    return () => stopAudioEngine();
  }, [stopAudioEngine]);

  // Handle Audio File Upload & Browser Decode
  const handleAudioFileSelect = async (file: File) => {
    stopAudioEngine();
    setAudioFile(file);
    setPlayheadSec(0);
    if (projectName === 'Untitled UST Project') {
      const baseName = file.name.replace(/\.[^.]+$/, '');
      setProjectName(baseName || 'Untitled UST Project');
    }

    try {
      const arrayBuf = await file.arrayBuffer();
      if (!audioCtxRef.current) {
        audioCtxRef.current = new AudioContext();
      }
      const decoded = await audioCtxRef.current.decodeAudioData(arrayBuf.slice(0));
      setAudioBuffer(decoded);
      setDurationSec(Number(decoded.duration.toFixed(3)));
      if (!hasUserEditedSections) {
        setSections(createDefaultSections(decoded.duration));
      }
      showToast(
        'info',
        t('toastAudioLoaded', { name: file.name, sec: decoded.duration.toFixed(1) })
      );
    } catch {
      setAudioBuffer(null);
      showToast('info', t('toastAudioSelectedLimit', { name: file.name }));
    }
  };

  // Voicebank (.zip) Upload & Clear
  const voicebankInfo = useMemo(() => {
    if (!voicebank) return null;
    return {
      name: voicebank.name,
      otoCount: voicebank.otoCount,
      wavCount: voicebank.wavCount,
      matchedCount: countVoicebankMatchedNotes(voicebank, notes),
    };
  }, [voicebank, notes]);

  const handleUploadVoicebankZip = useCallback(
    async (file: File) => {
      setIsLoadingVoicebank(true);
      try {
        const loaded = await loadVoicebankFromZip(file);
        setVoicebank(loaded);
        let matched = countVoicebankMatchedNotes(loaded, notes);
        if (notes.length > 0) {
          if (!audioCtxRef.current) {
            audioCtxRef.current = new AudioContext();
          }
          matched = await predecodeVoicebankForNotes(audioCtxRef.current, loaded, notes);
        }
        setNoteGuideTone('voicebank');
        if (!audioBuffer && notes.length > 0) {
          setPlaybackCompareMode('notes');
        } else if (playbackCompareMode === 'original') {
          setPlaybackCompareMode('compare');
        }
        const matchedPart =
          notes.length > 0
            ? t('toastVoicebankMatchedPart', { matched, total: notes.length })
            : '';
        showToast(
          'info',
          t('toastVoicebankLoaded', {
            name: loaded.name,
            wav: loaded.wavCount,
            oto: loaded.otoCount,
            matchedPart,
          })
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast('error', t('toastVoicebankFail', { msg }));
      } finally {
        setIsLoadingVoicebank(false);
      }
    },
    [audioBuffer, notes, playbackCompareMode, showToast, t]
  );

  const handleClearVoicebank = useCallback(() => {
    setVoicebank(null);
    setNoteGuideTone((prev) => (prev === 'voicebank' ? 'synth' : prev));
    showToast('info', t('toastVoicebankCleared'));
  }, [showToast, t]);

  const convertLyricsText = useCallback(
    async (textToConvert: string, silent = false): Promise<LyricSyllableToken[] | null> => {
      if (!textToConvert.trim()) {
        if (!silent) showToast('error', t('toastEnterLyrics'));
        return null;
      }
      setIsConvertingLyrics(true);
      setPhoneticNotice(null);
      try {
        const res = await fetch('/api/ai/lyrics-phonetics', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            rawLyrics: textToConvert,
            language,
            aliasMode,
            customDictionary,
          }),
        });
        const data = await parseApiJson<{
          tokens?: LyricSyllableToken[];
          usedGemini?: boolean;
          warning?: string;
        }>(res, t('errPhoneticFail'), t);
        const nextTokens = data.tokens || [];
        setSyllables(nextTokens);
        lastConvertedSigRef.current = `${language}|${aliasMode}|${textToConvert.trim()}`;
        if (data.warning) {
          setPhoneticNotice(data.warning);
        }
        if (!silent) {
          showToast('info', t('toastPhoneticDone', { count: nextTokens.length }));
        }
        return nextTokens;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!silent) showToast('error', msg);
        return null;
      } finally {
        setIsConvertingLyrics(false);
      }
    },
    [aliasMode, customDictionary, language, showToast, t]
  );

  // Run Server DSP Audio Analysis (FFmpeg + YIN F0 + Spectral Flux BPM + Gemini Placement)
  const executeAudioAnalysis = async (preserveManualEdits: boolean) => {
    if (!audioFile) {
      showToast('error', t('toastUploadAudioFirst'));
      return;
    }

    setIsAnalyzing(true);
    try {
      let uploadFile: File = audioFile;
      if (audioBuffer) {
        const compactWav = audioBufferToCompactWavFile(audioBuffer, audioFile.name);
        if (compactWav.size <= 25 * 1024 * 1024) {
          uploadFile = compactWav;
        }
      }

      const form = new FormData();
      form.append('audio', uploadFile);
      form.append('settings', JSON.stringify(analysisSettings));
      form.append('hasUserLyrics', rawLyrics.trim() ? 'true' : 'false');
      form.append('rawLyrics', rawLyrics);
      form.append('language', language);
      form.append('aliasMode', aliasMode);
      form.append('tuningStyle', tuningStyle);
      form.append('customDictionary', JSON.stringify(customDictionary));
      if (hasUserEditedSections) {
        form.append('existingSections', JSON.stringify(sections));
      }

      const res = await fetch('/api/analyze-audio', {
        method: 'POST',
        body: form,
      });

      const data = await parseApiJson<AudioAnalysisResult>(res, t('errAnalyzeAudio'), t);

      commitHistorySnapshot();
      setAnalysisResult(data);
      setDurationSec(data.durationSec);
      setBpm(data.detectedBpm);
      setTimeSignature(data.timeSignature);

      const nextSections =
        !hasUserEditedSections && data.suggestedSections.length > 0
          ? data.suggestedSections
          : sections;

      if (!hasUserEditedSections && data.suggestedSections.length > 0) {
        setSections(data.suggestedSections);
        setSelectedSectionId(
          data.suggestedSections[1]?.id || data.suggestedSections[0]?.id || null
        );
      }

      let lyricSource = rawLyrics.trim();
      let autoTranscribed = false;
      if (!lyricSource && data.melodyInsight?.suggestedLyrics) {
        lyricSource = data.melodyInsight.suggestedLyrics;
        setRawLyrics(lyricSource);
        autoTranscribed = true;
      }

      if (data.syllables && data.syllables.length > 0) {
        setSyllables(data.syllables);
        lastConvertedSigRef.current = `${language}|${aliasMode}|${lyricSource}`;
      }

      let finalNotes: UstNote[];
      let protectedCount = 0;
      let alignedTokensCount = data.syllables?.length || 0;

      if (!preserveManualEdits && data.jointAnalyzed) {
        finalNotes = data.notes;
        setAlignmentWarnings(data.alignmentWarnings || []);
      } else {
        if (preserveManualEdits) {
          const protectedNotes = notes.filter((n) => n.userModified);
          protectedCount = protectedNotes.length;
          const nonOverlappingFresh = data.notes.filter(
            (fn) =>
              !protectedNotes.some(
                (pn) => fn.startSec < pn.endSec - 0.01 && fn.endSec > pn.startSec + 0.01
              )
          );
          finalNotes = [...protectedNotes, ...nonOverlappingFresh].sort(
            (a, b) => a.startSec - b.startSec
          );
        } else {
          finalNotes = data.notes;
        }

        if (finalNotes.length > 0 && (lyricSource || (data.syllables && data.syllables.length > 0) || syllables.length > 0)) {
          const sig = `${language}|${aliasMode}|${lyricSource}`;
          let activeTokens =
            data.syllables && data.syllables.length > 0 ? data.syllables : syllables;
          if (lyricSource && (activeTokens.length === 0 || lastConvertedSigRef.current !== sig)) {
            const converted = await convertLyricsText(lyricSource, true);
            if (converted) activeTokens = converted;
          }
          if (activeTokens.length > 0) {
            try {
              const alignRes = await fetch('/api/ai/align-notes', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  notes: finalNotes,
                  sections: nextSections,
                  syllables: activeTokens,
                  language,
                  aliasMode,
                  tuningStyle,
                  preserveManualEdits,
                  bpm: data.detectedBpm,
                  pitchContour: data.pitchContour,
                }),
              });
              const alignData = await parseApiJson<{
                notes?: UstNote[];
                warnings?: AlignmentWarning[];
              }>(alignRes, t('errAlignNotes'), t);
              if (alignData.notes && alignData.notes.length > 0) {
                finalNotes = alignData.notes;
                setAlignmentWarnings(alignData.warnings || []);
                alignedTokensCount = activeTokens.length;
              }
            } catch {
              // Keep joint DSP/Gemini notes if fallback alignment fails
            }
          }
        }
      }

      setNotes(finalNotes);
      setSelectedNoteIds([]);

      if (finalNotes.length === 0) {
        showToast(
          'info',
          t('toastNoVocalDetected', { bpm: data.detectedBpm.toFixed(1) })
        );
      } else if (preserveManualEdits) {
        showToast(
          'info',
          t('toastJointProtectedDone', {
            protectedCount,
            total: finalNotes.length,
            suffix: alignedTokensCount > 0 ? t('toastSuffixAligned') : t('toastSuffixTuned'),
          })
        );
      } else {
        const suffix =
          alignedTokensCount > 0
            ? autoTranscribed
              ? t('toastSuffixTranscribed', { count: alignedTokensCount })
              : t('toastSuffixLyricsApplied', { count: alignedTokensCount })
            : t('toastSuffixAutoTuned');
        showToast(
          'info',
          t('toastJointDone', {
            bpm: data.detectedBpm.toFixed(1),
            total: finalNotes.length,
            suffix,
          })
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast('error', msg);
    } finally {
      setIsAnalyzing(false);
    }
  };

  const handleRunAudioAnalysis = () => {
    if (!audioFile) {
      showToast('error', t('toastUploadAudioFirst'));
      return;
    }
    const protectedCount = notes.filter((n) => n.userModified).length;
    if (protectedCount > 0) {
      setOverwriteConfirm({ action: 'analyze', protectedCount });
      return;
    }
    void executeAudioAnalysis(false);
  };

  // Convert Lyrics to Syllables & Multilingual Phonetics
  const handleConvertLyrics = async (): Promise<LyricSyllableToken[] | null> => {
    return convertLyricsText(rawLyrics, false);
  };

  // Section-Aware AI Note + Lyric Alignment (1 character/syllable per note)
  const executeAlignLyrics = async (preserveManualEdits: boolean) => {
    let activeTokens = syllables;
    const currentSig = `${language}|${aliasMode}|${rawLyrics.trim()}`;
    if (rawLyrics.trim() && (activeTokens.length === 0 || lastConvertedSigRef.current !== currentSig)) {
      const converted = await convertLyricsText(rawLyrics, false);
      if (converted) activeTokens = converted;
    }

    if (notes.length === 0) {
      showToast('error', t('toastAnalyzeOrAddNotesFirst'));
      return;
    }

    setIsAligning(true);
    try {
      const res = await fetch('/api/ai/align-notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notes,
          sections,
          syllables: activeTokens,
          language,
          aliasMode,
          tuningStyle,
          preserveManualEdits,
          bpm,
          pitchContour: analysisResult?.pitchContour,
          autoAddLyricNotes: analysisSettings.autoAddLyricNotes ?? true,
        }),
      });

      const data = await parseApiJson<{
        notes?: UstNote[];
        warnings?: AlignmentWarning[];
        usedGemini?: boolean;
      }>(res, t('errAlignFail'), t);

      commitHistorySnapshot();
      setNotes(data.notes || []);
      setAlignmentWarnings(data.warnings || []);
      showToast(
        'info',
        preserveManualEdits ? t('toastAlignProtected') : t('toastAlignAll')
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast('error', msg);
    } finally {
      setIsAligning(false);
    }
  };

  const handleAlignLyrics = () => {
    if (notes.length === 0) {
      showToast('error', t('toastAnalyzeOrAddNotesFirst'));
      return;
    }
    const protectedCount = notes.filter((n) => n.userModified).length;
    if (protectedCount > 0) {
      setOverwriteConfirm({ action: 'align', protectedCount });
      return;
    }
    void executeAlignLyrics(true);
  };

  // AI Self-Review & Proposed Correction Approval
  const handleRunSelfReview = async () => {
    if (notes.length === 0) {
      showToast('error', t('toastNoNotesToAudit'));
      return;
    }
    setIsAuditing(true);
    try {
      const res = await fetch('/api/ai/tuning-audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notes,
          sections,
          syllables,
          language,
          aliasMode,
          tuningStyle,
          bpm,
          applyAutoFix: true,
          preserveManualEdits: true,
        }),
      });

      const data = await parseApiJson<{
        issues?: TuningAuditIssue[];
        correctedNotes?: UstNote[];
        proposedDiffs?: ProposedNoteEdit[];
        reviewSummary?: string;
      }>(res, t('errSelfReviewFail'), t);

      setSelfReviewData({
        isOpen: true,
        summary: data.reviewSummary || t('toastSelfReviewDone'),
        issues: data.issues || [],
        diffs: data.proposedDiffs || [],
        correctedNotes: data.correctedNotes || notes,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast('error', msg);
    } finally {
      setIsAuditing(false);
    }
  };

  const handleApproveSelfReview = () => {
    if (!selfReviewData) return;
    commitHistorySnapshot();
    setNotes(selfReviewData.correctedNotes);
    setSelfReviewData(null);
    showToast('info', t('toastSelfReviewApproved'));
  };

  // TopBar Combined AI Analysis Action
  const handleRunTopAiAnalysis = async () => {
    if (!audioFile) {
      showToast('error', t('toastUploadFromLeftFirst'));
      return;
    }
    handleRunAudioAnalysis();
  };

  // Syllable Split & Merge Handlers
  const handleSplitSyllable = (id: string) => {
    const idx = syllables.findIndex((s) => s.id === id);
    if (idx < 0) return;
    const tok = syllables[idx];
    const chars = Array.from(tok.text.trim());
    let first: LyricSyllableToken;
    let second: LyricSyllableToken;

    if (chars.length >= 2) {
      const half = Math.ceil(chars.length / 2);
      const t1 = chars.slice(0, half).join('');
      const t2 = chars.slice(half).join('');
      const pHalf = Math.ceil(tok.pronunciation.length / 2);
      const p1 = tok.pronunciation.slice(0, pHalf) || t1;
      const p2 = tok.pronunciation.slice(pHalf) || t2;
      first = { ...tok, text: t1, pronunciation: p1, alias: p1 };
      second = {
        ...tok,
        id: `${tok.id}-sp-${Date.now()}`,
        text: t2,
        pronunciation: p2,
        alias: aliasMode === 'VCV' ? `- ${p2}` : p2,
      };
    } else {
      first = tok;
      second = {
        ...tok,
        id: `${tok.id}-sp-${Date.now()}`,
        text: '-',
        pronunciation: '-',
        alias: aliasMode === 'VCV' ? '- -' : '-',
      };
    }

    const next = [...syllables];
    next.splice(idx, 1, first, second);
    setSyllables(next);
  };

  const handleMergeSyllableWithNext = (id: string) => {
    const idx = syllables.findIndex((s) => s.id === id);
    if (idx < 0 || idx >= syllables.length - 1) return;
    const cur = syllables[idx];
    const nxt = syllables[idx + 1];
    const mergedText = nxt.text === '-' ? cur.text : `${cur.text}${nxt.text}`;
    const mergedPron =
      nxt.pronunciation === '-'
        ? cur.pronunciation
        : `${cur.pronunciation}${nxt.pronunciation}`;
    const mergedAlias =
      nxt.alias === '-' || nxt.alias === '- -' ? cur.alias : `${cur.alias}${nxt.alias}`;

    const merged: LyricSyllableToken = {
      ...cur,
      text: mergedText,
      pronunciation: mergedPron,
      alias: mergedAlias,
    };
    const next = [...syllables];
    next.splice(idx, 2, merged);
    setSyllables(next);
  };

  // Section Management Handlers (User overrides prioritized)
  const handleUpdateSection = (sectionId: string, patch: Partial<MusicSection>) => {
    commitHistorySnapshot();
    setHasUserEditedSections(true);
    setSections((prev) =>
      prev.map((s) => (s.id === sectionId ? { ...s, ...patch } : s))
    );
  };

  const handleResizeBoundary = useCallback(
    (leftId: string, rightId: string | null, newTimeSec: number) => {
      setHasUserEditedSections(true);
      setSections((prev) => {
        const left = prev.find((s) => s.id === leftId);
        if (!left) return prev;
        const right = rightId ? prev.find((s) => s.id === rightId) : null;
        const minLeftEnd = left.startSec + 0.5;
        const maxLeftEnd = right ? right.endSec - 0.5 : Math.max(durationSec, newTimeSec);
        const clamped = Number(
          Math.max(minLeftEnd, Math.min(maxLeftEnd, newTimeSec)).toFixed(2)
        );
        return prev.map((s) => {
          if (s.id === leftId) return { ...s, endSec: clamped };
          if (right && s.id === right.id) return { ...s, startSec: clamped };
          return s;
        });
      });
    },
    [durationSec]
  );

  const handleAddSection = () => {
    commitHistorySnapshot();
    setHasUserEditedSections(true);
    const last = sections[sections.length - 1];
    const startSec = last ? last.endSec : 0;
    const endSec = Number((startSec + 10).toFixed(2));
    if (endSec > durationSec) {
      setDurationSec(endSec);
    }
    const newSec: MusicSection = {
      id: `sec-${Date.now()}`,
      name: `SECTION ${sections.length + 1}`,
      category: 'verse',
      startSec,
      endSec,
      color: SECTION_CATEGORY_META.verse.color,
      allowVocals: true,
    };
    setSections([...sections, newSec]);
    setSelectedSectionId(newSec.id);
  };

  const handleSplitSection = (sectionId: string) => {
    const idx = sections.findIndex((s) => s.id === sectionId);
    if (idx < 0) return;
    const target = sections[idx];
    if (target.endSec - target.startSec < 1.0) return;
    commitHistorySnapshot();
    setHasUserEditedSections(true);

    const splitAt =
      playheadSec > target.startSec + 0.4 && playheadSec < target.endSec - 0.4
        ? Number(playheadSec.toFixed(2))
        : Number(((target.startSec + target.endSec) / 2).toFixed(2));

    const first: MusicSection = { ...target, endSec: splitAt };
    const second: MusicSection = {
      ...target,
      id: `sec-${Date.now()}`,
      name: `${target.name} B`,
      startSec: splitAt,
    };

    const next = [...sections];
    next.splice(idx, 1, first, second);
    setSections(next);
    setSelectedSectionId(second.id);
  };

  const handleMergeWithNext = (sectionId: string) => {
    const idx = sections.findIndex((s) => s.id === sectionId);
    if (idx < 0 || idx >= sections.length - 1) return;
    commitHistorySnapshot();
    setHasUserEditedSections(true);
    const merged: MusicSection = {
      ...sections[idx],
      endSec: sections[idx + 1].endSec,
    };
    const next = [...sections];
    next.splice(idx, 2, merged);
    setSections(next);
  };

  const handleDeleteSection = (sectionId: string) => {
    if (sections.length <= 1) return;
    commitHistorySnapshot();
    setHasUserEditedSections(true);
    const next = sections.filter((s) => s.id !== sectionId);
    setSections(next);
    if (selectedSectionId === sectionId) {
      setSelectedSectionId(next[0]?.id || null);
    }
  };

  const handleResetSections = () => {
    commitHistorySnapshot();
    setHasUserEditedSections(false);
    const fresh = createDefaultSections(durationSec);
    setSections(fresh);
    setSelectedSectionId(fresh[1]?.id || fresh[0]?.id || null);
  };

  // Note Inspector, Phrase & Clipboard Handlers
  const handleUpdateNote = (noteId: string, patch: Partial<UstNote>) => {
    commitHistorySnapshot();
    setNotes((prev) =>
      prev.map((n) => {
        if (n.id !== noteId) return n;
        const merged = { ...n, ...patch };
        if (patch.midi !== undefined) {
          merged.frequencyHz = Number(midiToFreq(patch.midi).toFixed(2));
        }
        return merged;
      })
    );
  };

  const handleRestoreOriginalNote = (noteId: string) => {
    const target = notes.find((n) => n.id === noteId);
    if (!target) return;
    commitHistorySnapshot();
    setNotes((prev) =>
      prev.map((n) => {
        if (n.id !== noteId) return n;
        const restoredMidi = n.originalMidi ?? n.midi;
        return {
          ...n,
          midi: restoredMidi,
          startSec: n.originalStartSec ?? n.startSec,
          endSec: n.originalEndSec ?? n.endSec,
          frequencyHz: Number(midiToFreq(restoredMidi).toFixed(2)),
          userModified: false,
        };
      })
    );
    showToast('info', t('toastRestoredOriginal'));
  };

  const handleDeleteSelectedNotes = useCallback(() => {
    if (selectedNoteIds.length === 0) return;
    commitHistorySnapshot();
    const delSet = new Set(selectedNoteIds);
    setNotes((prev) => prev.filter((n) => !delSet.has(n.id)));
    setSelectedNoteIds([]);
  }, [commitHistorySnapshot, selectedNoteIds]);

  const handleDuplicateSelectedNotes = useCallback(() => {
    if (selectedNoteIds.length === 0) return;
    const sel = notes
      .filter((n) => selectedNoteIds.includes(n.id))
      .sort((a, b) => a.startSec - b.startSec);
    if (sel.length === 0) return;
    const minStart = sel[0].startSec;
    const maxEnd = Math.max(...sel.map((n) => n.endSec));
    const offset = maxEnd - minStart + 0.05;

    commitHistorySnapshot();
    const clones = sel.map((n, idx) => ({
      ...n,
      id: `note-dup-${Date.now()}-${idx}`,
      startSec: Number((n.startSec + offset).toFixed(4)),
      endSec: Number((n.endSec + offset).toFixed(4)),
      userModified: true,
    }));
    setNotes((prev) => [...prev, ...clones]);
    setSelectedNoteIds(clones.map((c) => c.id));
  }, [commitHistorySnapshot, notes, selectedNoteIds]);

  const handleSplitNote = (noteId: string) => {
    const target = notes.find((n) => n.id === noteId);
    if (!target || target.endSec - target.startSec < 0.08) return;
    commitHistorySnapshot();
    const mid = Number(((target.startSec + target.endSec) / 2).toFixed(4));
    const left: UstNote = { ...target, endSec: mid, userModified: true };
    const right: UstNote = {
      ...target,
      id: `${target.id}-split-${Date.now()}`,
      startSec: mid,
      lyric: '-',
      pronunciation: '-',
      alias: aliasMode === 'VCV' ? '- -' : '-',
      userModified: true,
    };
    setNotes((prev) => prev.flatMap((n) => (n.id === noteId ? [left, right] : [n])));
    setSelectedNoteIds([left.id, right.id]);
  };

  const handleMergeWithNextNote = (noteId: string) => {
    const sorted = [...notes].sort((a, b) => a.startSec - b.startSec);
    const idx = sorted.findIndex((n) => n.id === noteId);
    if (idx < 0 || idx >= sorted.length - 1) return;
    const cur = sorted[idx];
    const nxt = sorted[idx + 1];
    commitHistorySnapshot();
    const merged: UstNote = {
      ...cur,
      endSec: Math.max(cur.endSec, nxt.endSec),
      userModified: true,
    };
    const nextList = sorted.filter((n) => n.id !== nxt.id).map((n) => (n.id === cur.id ? merged : n));
    setNotes(nextList);
    setSelectedNoteIds([merged.id]);
  };

  const handleShiftLyrics = (direction: 'left' | 'right') => {
    if (selectedNoteIds.length === 0) return;
    const sorted = [...notes].sort((a, b) => a.startSec - b.startSec);
    const anchorIdx = sorted.findIndex((n) => selectedNoteIds.includes(n.id));
    if (anchorIdx < 0) return;

    commitHistorySnapshot();
    const startIdx = direction === 'left' ? Math.max(0, anchorIdx - 1) : anchorIdx;
    const cloned = sorted.map((n) => ({ ...n }));

    if (direction === 'left') {
      for (let i = startIdx; i < cloned.length - 1; i++) {
        cloned[i].lyric = cloned[i + 1].lyric;
        cloned[i].pronunciation = cloned[i + 1].pronunciation;
        cloned[i].alias = cloned[i + 1].alias;
        cloned[i].phonemeError = cloned[i + 1].phonemeError;
        cloned[i].userModified = true;
      }
      const last = cloned[cloned.length - 1];
      last.lyric = '-';
      last.pronunciation = '-';
      last.alias = aliasMode === 'VCV' ? '- -' : '-';
      last.phonemeError = undefined;
      last.userModified = true;
    } else {
      for (let i = cloned.length - 1; i > startIdx; i--) {
        cloned[i].lyric = cloned[i - 1].lyric;
        cloned[i].pronunciation = cloned[i - 1].pronunciation;
        cloned[i].alias = cloned[i - 1].alias;
        cloned[i].phonemeError = cloned[i - 1].phonemeError;
        cloned[i].userModified = true;
      }
      const first = cloned[startIdx];
      first.lyric = '-';
      first.pronunciation = '-';
      first.alias = aliasMode === 'VCV' ? '- -' : '-';
      first.phonemeError = undefined;
      first.userModified = true;
    }

    setNotes(cloned);
  };

  const handleDistributeNoteChars = async (noteId: string, customText?: string) => {
    const sorted = [...notes].sort((a, b) => a.startSec - b.startSec);
    const startIdx = sorted.findIndex((n) => n.id === noteId);
    if (startIdx < 0) return;

    const sourceText = (customText ?? sorted[startIdx].lyric).trim();
    const compactChars = Array.from(sourceText.replace(/\s+/g, ''));
    if (compactChars.length <= 1) return;

    let tokens: Array<{ text: string; pronunciation: string; alias: string }> = [];
    try {
      const res = await fetch('/api/ai/lyrics-phonetics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rawLyrics: sourceText,
          language,
          aliasMode,
          customDictionary,
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as { tokens?: LyricSyllableToken[] };
        if (data.tokens && data.tokens.length > 0) {
          tokens = data.tokens.map((t) => ({
            text: t.text,
            pronunciation: t.pronunciation,
            alias: t.alias,
          }));
        }
      }
    } catch {
      // Fallback below
    }

    if (tokens.length === 0) {
      tokens = compactChars.map((ch, idx) => ({
        text: ch,
        pronunciation: ch,
        alias: aliasMode === 'VCV' && idx === 0 ? `- ${ch}` : ch,
      }));
    }

    commitHistorySnapshot();
    const updated = sorted.map((n) => ({ ...n }));
    let applied = 0;
    for (let k = 0; k < tokens.length && startIdx + k < updated.length; k++) {
      updated[startIdx + k].lyric = tokens[k].text;
      updated[startIdx + k].pronunciation = tokens[k].pronunciation;
      updated[startIdx + k].alias = tokens[k].alias;
      updated[startIdx + k].phonemeError = undefined;
      updated[startIdx + k].userModified = true;
      applied++;
    }
    setNotes(updated);
    showToast('info', t('toastDistributedChars', { count: applied }));
  };

  const handleSelectPhrase = () => {
    if (selectedNoteIds.length === 0) return;
    const sorted = [...notes].sort((a, b) => a.startSec - b.startSec);
    const anchor = sorted.find((n) => selectedNoteIds.includes(n.id));
    if (!anchor) return;

    if (anchor.phraseId) {
      const samePhrase = sorted.filter((n) => n.phraseId === anchor.phraseId).map((n) => n.id);
      if (samePhrase.length > 0) {
        setSelectedNoteIds(samePhrase);
        return;
      }
    }

    const idx = sorted.findIndex((n) => n.id === anchor.id);
    let left = idx;
    while (left > 0 && sorted[left].startSec - sorted[left - 1].endSec < 0.35) {
      left--;
    }
    let right = idx;
    while (right < sorted.length - 1 && sorted[right + 1].startSec - sorted[right].endSec < 0.35) {
      right++;
    }
    setSelectedNoteIds(sorted.slice(left, right + 1).map((n) => n.id));
  };

  // Global Keyboard Shortcuts (Undo, Redo, Copy, Paste, Delete, Spacebar Play)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (isInput) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
        if (selectedNoteIds.length > 0) {
          e.preventDefault();
          const copied = notes.filter((n) => selectedNoteIds.includes(n.id));
          setClipboardNotes(copied);
          showToast('info', t('toastCopiedNotes', { count: copied.length }));
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
        if (clipboardNotes.length > 0) {
          e.preventDefault();
          const sorted = [...clipboardNotes].sort((a, b) => a.startSec - b.startSec);
          const baseStart = sorted[0].startSec;
          commitHistorySnapshot();
          const pasted = sorted.map((n, idx) => {
            const rel = n.startSec - baseStart;
            const dur = n.endSec - n.startSec;
            const ns = Number((playheadSec + rel).toFixed(4));
            return {
              ...n,
              id: `note-paste-${Date.now()}-${idx}`,
              startSec: ns,
              endSec: Number((ns + dur).toFixed(4)),
              userModified: true,
            };
          });
          setNotes((prev) => [...prev, ...pasted]);
          setSelectedNoteIds(pasted.map((p) => p.id));
        }
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedNoteIds.length > 0) {
          e.preventDefault();
          handleDeleteSelectedNotes();
        }
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        handleTogglePlay();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    clipboardNotes,
    commitHistorySnapshot,
    handleDeleteSelectedNotes,
    handleRedo,
    handleTogglePlay,
    handleUndo,
    notes,
    playheadSec,
    selectedNoteIds,
    showToast,
  ]);

  // Project Save / Load / New (.ustproj.json and .ust round-trip)
  const handleNewProject = () => {
    stopAudioEngine();
    setProjectName('Untitled UST Project');
    setAudioFile(null);
    setAudioBuffer(null);
    setAnalysisResult(null);
    setBpm(120);
    setDurationSec(96);
    setSections(createDefaultSections(96));
    setHasUserEditedSections(false);
    setNotes([]);
    setSelectedNoteIds([]);
    setRawLyrics('');
    setSyllables([]);
    setAlignmentWarnings([]);
    setHistoryPast([]);
    setHistoryFuture([]);
    setPlayheadSec(0);
    showToast('info', t('toastNewProjectDone'));
  };

  const handleSaveProject = () => {
    const project: UstProjectFile = {
      version: '1.1.0',
      name: projectName,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      audioFileName: audioFile?.name || null,
      durationSec,
      bpm,
      timeSignature,
      language,
      aliasMode,
      tuningStyle,
      rawLyrics,
      syllables,
      customDictionary,
      sections,
      notes,
      analysisSettings,
    };

    const blob = new Blob([JSON.stringify(project, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const safeName = (projectName || 'project').replace(/[^a-zA-Z0-9가-힣_-]/g, '_');
    a.download = `${safeName}.ustproj.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast('info', t('toastSavedProject', { name: safeName }));
  };

  const handleLoadProject = async (file: File) => {
    try {
      const text = await file.text();
      if (file.name.toLowerCase().endsWith('.ust')) {
        const parsed = parseUstContent(text);
        if (parsed.notes.length === 0) {
          throw new Error(t('errEmptyUstFile'));
        }
        commitHistorySnapshot();
        setProjectName(parsed.projectName || file.name.replace(/\.ust$/i, ''));
        setBpm(parsed.bpm);
        setDurationSec(parsed.durationSec);
        const defaultSecs = createDefaultSections(parsed.durationSec);
        setSections(defaultSecs);
        setHasUserEditedSections(false);
        setSelectedSectionId(defaultSecs[1]?.id || defaultSecs[0]?.id || null);
        setNotes(parsed.notes);
        setSelectedNoteIds([]);
        showToast(
          'info',
          t('toastUstLoaded', { count: parsed.notes.length, bpm: parsed.bpm })
        );
        return;
      }

      const data = JSON.parse(text) as UstProjectFile;
      if (!data || !Array.isArray(data.notes) || !Array.isArray(data.sections)) {
        throw new Error(t('errInvalidProjectFile'));
      }
      commitHistorySnapshot();
      setProjectName(data.name || 'Loaded Project');
      setDurationSec(data.durationSec || 96);
      setBpm(data.bpm || 120);
      setTimeSignature(data.timeSignature || '4/4');
      setLanguage(data.language || 'ko');
      setAliasMode(data.aliasMode || 'CV');
      if (data.tuningStyle) setTuningStyle(data.tuningStyle);
      setRawLyrics(data.rawLyrics || '');
      setSyllables(data.syllables || []);
      setCustomDictionary(data.customDictionary || []);
      setSections(data.sections);
      setHasUserEditedSections(true);
      setNotes(data.notes);
      setSelectedNoteIds([]);
      if (data.analysisSettings) setAnalysisSettings(data.analysisSettings);
      showToast(
        'info',
        t('toastProjectLoaded', { count: data.notes.length })
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast('error', t('errFileLoadFail', { msg }));
    }
  };

  // Dictionary application
  const handleApplyDictionary = () => {
    commitHistorySnapshot();
    const applyToItem = <
      T extends { text?: string; lyric?: string; pronunciation: string; alias: string },
    >(
      item: T
    ): T => {
      const key = (item.text ?? item.lyric ?? '').trim().toLowerCase();
      const hit = customDictionary.find(
        (d) =>
          (d.language === 'all' || d.language === language) &&
          d.source.trim().toLowerCase() === key
      );
      if (!hit) return item;
      return {
        ...item,
        pronunciation: hit.pronunciation,
        alias: hit.alias || hit.pronunciation,
      };
    };

    setSyllables((prev) => prev.map((s) => applyToItem(s)));
    setNotes((prev) => prev.map((n) => applyToItem(n)));
    showToast('info', t('toastDictApplied'));
  };

  const selectedNotes = useMemo(
    () => notes.filter((n) => selectedNoteIds.includes(n.id)),
    [notes, selectedNoteIds]
  );

  const selectedSection = useMemo(
    () => sections.find((s) => s.id === selectedSectionId) || null,
    [sections, selectedSectionId]
  );

  return (
    <div className="h-screen w-screen flex flex-col bg-[#0B0D14] text-slate-100 overflow-hidden">
      {/* Top Bar */}
      <TopBar
        projectName={projectName}
        onProjectNameChange={setProjectName}
        onNewProject={handleNewProject}
        onSaveProject={handleSaveProject}
        onLoadProject={handleLoadProject}
        onUndo={handleUndo}
        onRedo={handleRedo}
        canUndo={historyPast.length > 0}
        canRedo={historyFuture.length > 0}
        onRunAiAnalysis={handleRunTopAiAnalysis}
        isAnalyzing={isAnalyzing}
        hasAudio={Boolean(audioFile)}
        onOpenExport={() => setIsExportOpen(true)}
      />

      {/* Main 3-Column DAW Workspace */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        <LeftSidebar
          audioFile={audioFile}
          analysisResult={analysisResult}
          analysisSettings={analysisSettings}
          isAnalyzing={isAnalyzing}
          onAudioFileSelect={handleAudioFileSelect}
          onUpdateSettings={(patch) => {
            setAnalysisSettings((prev) => ({ ...prev, ...patch }));
            if (patch.timeSignature) setTimeSignature(patch.timeSignature);
            if (patch.manualBpm) setBpm(patch.manualBpm);
          }}
          onRunAudioAnalysis={handleRunAudioAnalysis}
          language={language}
          aliasMode={aliasMode}
          tuningStyle={tuningStyle}
          rawLyrics={rawLyrics}
          syllables={syllables}
          notes={notes}
          alignmentWarnings={alignmentWarnings}
          isConvertingLyrics={isConvertingLyrics}
          isAligning={isAligning}
          isAuditing={isAuditing}
          phoneticNotice={phoneticNotice}
          onLanguageChange={setLanguage}
          onAliasModeChange={setAliasMode}
          onTuningStyleChange={setTuningStyle}
          onRawLyricsChange={setRawLyrics}
          onConvertLyrics={handleConvertLyrics}
          onAlignLyrics={handleAlignLyrics}
          onRunSelfReview={handleRunSelfReview}
          onUpdateSyllable={(id, patch) =>
            setSyllables((prev) =>
              prev.map((t) =>
                t.id === id ? { ...t, ...patch, phonemeError: undefined } : t
              )
            )
          }
          onSplitSyllable={handleSplitSyllable}
          onMergeSyllableWithNext={handleMergeSyllableWithNext}
          onOpenDictionary={() => setIsDictionaryOpen(true)}
          voicebankInfo={voicebankInfo}
          isLoadingVoicebank={isLoadingVoicebank}
          onUploadVoicebankZip={(f) => void handleUploadVoicebankZip(f)}
          onClearVoicebank={handleClearVoicebank}
        />

        {/* Center: Upper Timeline + Lower Piano Roll */}
        <main className="flex-1 min-w-0 flex flex-col overflow-hidden">
          <TimelineWaveform
            durationSec={durationSec}
            bpm={bpm}
            timeSignature={timeSignature}
            bars={effectiveBars}
            beats={effectiveBeats}
            waveform={analysisResult?.waveform || []}
            sections={sections}
            selectedSectionId={selectedSectionId}
            playheadSec={playheadSec}
            isPlaying={isPlaying}
            hasAudio={Boolean(audioBuffer)}
            hasNotes={notes.length > 0}
            loopSection={loopSection}
            metronomeEnabled={metronomeEnabled}
            monitorMode={monitorMode}
            playbackCompareMode={playbackCompareMode}
            noteGuideTone={noteGuideTone}
            voicebankName={voicebank?.name || null}
            isLoadingVoicebank={isLoadingVoicebank}
            originalVolume={originalVolume}
            noteGuideVolume={noteGuideVolume}
            pxPerSec={pxPerSec}
            scrollLeft={scrollLeft}
            snapEnabled={snapEnabled}
            onScrollLeftChange={setScrollLeft}
            onZoomChange={setPxPerSec}
            onTogglePlay={handleTogglePlay}
            onStop={handleStop}
            onSeek={handleSeek}
            onToggleLoopSection={() => setLoopSection((v) => !v)}
            onToggleMetronome={() => setMetronomeEnabled((v) => !v)}
            onMonitorModeChange={setMonitorMode}
            onPlaybackCompareModeChange={setPlaybackCompareMode}
            onNoteGuideToneChange={setNoteGuideTone}
            onUploadVoicebankZip={(f) => void handleUploadVoicebankZip(f)}
            onOriginalVolumeChange={setOriginalVolume}
            onNoteGuideVolumeChange={setNoteGuideVolume}
            onToggleSnap={() => setSnapEnabled((v) => !v)}
            onSelectSection={setSelectedSectionId}
            onUpdateSection={handleUpdateSection}
            onResizeBoundary={handleResizeBoundary}
            onAddSection={handleAddSection}
            onSplitSection={handleSplitSection}
            onMergeWithNext={handleMergeWithNext}
            onDeleteSection={handleDeleteSection}
            onResetSections={handleResetSections}
          />

          <PianoRoll
            notes={notes}
            pitchContour={analysisResult?.pitchContour}
            sections={sections}
            selectedNoteIds={selectedNoteIds}
            bpm={bpm}
            durationSec={durationSec}
            playheadSec={playheadSec}
            bars={effectiveBars}
            beats={effectiveBeats}
            pxPerSec={pxPerSec}
            scrollLeft={scrollLeft}
            snapEnabled={snapEnabled}
            quantizeGrid={analysisSettings.quantizeGrid}
            onScrollLeftChange={setScrollLeft}
            onSelectNotes={setSelectedNoteIds}
            onChangeNotes={handleChangeNotes}
            onCommitHistorySnapshot={commitHistorySnapshot}
            onZoomChange={setPxPerSec}
            onQuantizeGridChange={(grid) =>
              setAnalysisSettings((prev) => ({ ...prev, quantizeGrid: grid }))
            }
            onToggleSnap={() => setSnapEnabled((v) => !v)}
            onSelectPhrase={handleSelectPhrase}
            onShiftLyrics={handleShiftLyrics}
            onSplitSelectedNote={() => {
              if (selectedNoteIds.length === 1) handleSplitNote(selectedNoteIds[0]);
            }}
            onMergeSelectedWithNext={() => {
              if (selectedNoteIds.length === 1) handleMergeWithNextNote(selectedNoteIds[0]);
            }}
            onDistributeNoteLyric={(id, text) => void handleDistributeNoteChars(id, text)}
            onPreviewNote={(n) => void handlePreviewNote(n)}
          />
        </main>

        {/* Right Inspector */}
        <RightInspector
          selectedNotes={selectedNotes}
          selectedSection={selectedSection}
          allNotes={notes}
          bpm={bpm}
          durationSec={durationSec}
          validationIssues={validationIssues}
          onUpdateNote={handleUpdateNote}
          onRestoreOriginalNote={handleRestoreOriginalNote}
          onDeleteSelectedNotes={handleDeleteSelectedNotes}
          onDuplicateSelectedNotes={handleDuplicateSelectedNotes}
          onSplitNote={handleSplitNote}
          onMergeWithNextNote={handleMergeWithNextNote}
          onShiftLyrics={handleShiftLyrics}
          onDistributeNoteChars={(id) => void handleDistributeNoteChars(id)}
          onSelectPhrase={handleSelectPhrase}
          onUpdateSection={handleUpdateSection}
          onOpenExport={() => setIsExportOpen(true)}
        />
      </div>

      {/* Modals */}
      <DictionaryModal
        isOpen={isDictionaryOpen}
        onClose={() => setIsDictionaryOpen(false)}
        entries={customDictionary}
        onAddEntry={(entry) =>
          setCustomDictionary((prev) => [
            ...prev,
            { ...entry, id: `dict-${Date.now()}` },
          ])
        }
        onDeleteEntry={(id) =>
          setCustomDictionary((prev) => prev.filter((e) => e.id !== id))
        }
        onApplyToCurrent={handleApplyDictionary}
      />

      <UstExportModal
        isOpen={isExportOpen}
        onClose={() => setIsExportOpen(false)}
        projectName={projectName}
        bpm={bpm}
        timeSignature={timeSignature}
        notes={notes}
        sections={sections}
        onFixIssues={() => {
          commitHistorySnapshot();
          setNotes((prev) => fixOverlappingAndInvalidNotes(prev, bpm));
          showToast('info', t('toastFixedOverlaps'));
        }}
      />

      <OverwriteConfirmModal
        isOpen={Boolean(overwriteConfirm)}
        protectedCount={overwriteConfirm?.protectedCount || 0}
        actionLabel={
          overwriteConfirm?.action === 'analyze'
            ? t('overwriteActionAnalyze')
            : t('overwriteActionAlign')
        }
        onPreserveAndRun={() => {
          const action = overwriteConfirm?.action;
          setOverwriteConfirm(null);
          if (action === 'analyze') void executeAudioAnalysis(true);
          else if (action === 'align') void executeAlignLyrics(true);
        }}
        onOverwriteAll={() => {
          const action = overwriteConfirm?.action;
          setOverwriteConfirm(null);
          if (action === 'analyze') void executeAudioAnalysis(false);
          else if (action === 'align') void executeAlignLyrics(false);
        }}
        onCancel={() => setOverwriteConfirm(null)}
      />

      <SelfReviewModal
        isOpen={Boolean(selfReviewData?.isOpen)}
        onClose={() => setSelfReviewData(null)}
        summary={selfReviewData?.summary || ''}
        issues={selfReviewData?.issues || []}
        diffs={selfReviewData?.diffs || []}
        onApproveAndApply={handleApproveSelfReview}
      />

      {/* Non-blocking Toast */}
      {toast && (
        <div
          className={`fixed bottom-4 right-4 z-50 max-w-md px-4 py-3 rounded-lg border shadow-xl flex items-center gap-2.5 text-xs ${
            toast.type === 'error'
              ? 'bg-rose-950/95 border-rose-700/70 text-rose-100'
              : 'bg-[#171D2E] border-violet-500/50 text-slate-100'
          }`}
        >
          {toast.type === 'error' ? (
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
          ) : (
            <CheckCircle2 className="w-4 h-4 text-violet-400 shrink-0" />
          )}
          <span className="flex-1 leading-relaxed">{toast.text}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="text-slate-400 hover:text-white"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
