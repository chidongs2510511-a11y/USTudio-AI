import React, { useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  ChevronDown,
  ChevronRight,
  FileAudio,
  Languages,
  Merge,
  ShieldCheck,
  Sliders,
  Sparkles,
  Split,
  Upload,
  Wand2,
} from 'lucide-react';
import type {
  AliasMode,
  AlignmentWarning,
  AnalysisSettings,
  AudioAnalysisResult,
  LyricLanguage,
  LyricSyllableToken,
  QuantizeGrid,
  TimeSignature,
  TuningStyle,
  UstNote,
} from '../types/ust';
import { useI18n } from '../i18n';

interface LeftSidebarProps {
  audioFile: File | null;
  analysisResult: AudioAnalysisResult | null;
  analysisSettings: AnalysisSettings;
  isAnalyzing: boolean;
  onAudioFileSelect: (file: File) => void;
  onUpdateSettings: (patch: Partial<AnalysisSettings>) => void;
  onRunAudioAnalysis: () => void;

  language: LyricLanguage;
  aliasMode: AliasMode;
  tuningStyle: TuningStyle;
  rawLyrics: string;
  syllables: LyricSyllableToken[];
  notes: UstNote[];
  alignmentWarnings: AlignmentWarning[];
  isConvertingLyrics: boolean;
  isAligning: boolean;
  isAuditing: boolean;
  phoneticNotice: string | null;
  onLanguageChange: (lang: LyricLanguage) => void;
  onAliasModeChange: (mode: AliasMode) => void;
  onTuningStyleChange: (style: TuningStyle) => void;
  onRawLyricsChange: (text: string) => void;
  onConvertLyrics: () => void;
  onAlignLyrics: () => void;
  onRunSelfReview: () => void;
  onUpdateSyllable: (id: string, patch: Partial<LyricSyllableToken>) => void;
  onSplitSyllable: (id: string) => void;
  onMergeSyllableWithNext: (id: string) => void;
  onOpenDictionary: () => void;
  voicebankInfo: {
    name: string;
    otoCount: number;
    wavCount: number;
    matchedCount: number;
  } | null;
  isLoadingVoicebank: boolean;
  onUploadVoicebankZip: (file: File) => void;
  onClearVoicebank: () => void;
}

const LANGUAGE_OPTIONS: Array<{ value: LyricLanguage; label: string }> = [
  { value: 'ko', label: '한국어 (Korean)' },
  { value: 'ja', label: '일본어 (日本語)' },
  { value: 'en', label: '영어 (English)' },
  { value: 'zh-CN', label: '중국어 간체 (简体中文)' },
  { value: 'zh-TW', label: '중국어 번체 (繁體中文)' },
  { value: 'es', label: '스페인어 (Español)' },
];

const TUNING_STYLE_OPTIONS: Array<{ value: TuningStyle; label: string; desc: string }> = [
  { value: 'pro', label: '전문가 조교', desc: '발음·타이밍·프레이즈·피치곡선·비브라토 종합 보정' },
  { value: 'natural', label: '자연스러운 조교', desc: '발음 연결과 부드러운 타이밍 중심' },
  { value: 'detailed', label: '섬세한 조교', desc: '자음/모음 PreUtterance·Overlap 미세 조정' },
  { value: 'accurate', label: '정확한 조교', desc: '원곡 멜로디와 리듬을 최대한 그대로 유지' },
];

const QUICK_TAGS = [
  '[VERSE 1]',
  '[PRE-CHORUS 1]',
  '[CHORUS 1]',
  '[VERSE 2]',
  '[CHORUS 2]',
  '[BRIDGE]',
  '[FINAL CHORUS]',
];

export const LeftSidebar: React.FC<LeftSidebarProps> = ({
  audioFile,
  analysisResult,
  analysisSettings,
  isAnalyzing,
  onAudioFileSelect,
  onUpdateSettings,
  onRunAudioAnalysis,
  language,
  aliasMode,
  tuningStyle,
  rawLyrics,
  syllables,
  notes,
  alignmentWarnings,
  isConvertingLyrics,
  isAligning,
  isAuditing,
  phoneticNotice,
  onLanguageChange,
  onAliasModeChange,
  onTuningStyleChange,
  onRawLyricsChange,
  onConvertLyrics,
  onAlignLyrics,
  onRunSelfReview,
  onUpdateSyllable,
  onSplitSyllable,
  onMergeSyllableWithNext,
  onOpenDictionary,
  voicebankInfo,
  isLoadingVoicebank,
  onUploadVoicebankZip,
  onClearVoicebank,
}) => {
  const { t } = useI18n();
  const [showAudioAdvanced, setShowAudioAdvanced] = useState(false);
  const [showSyllables, setShowSyllables] = useState(true);
  const [isDragging, setIsDragging] = useState(false);
  const [editingTokenId, setEditingTokenId] = useState<string | null>(null);
  const audioInputRef = useRef<HTMLInputElement>(null);
  const voicebankInputRef = useRef<HTMLInputElement>(null);

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    const f = e.dataTransfer.files?.[0];
    if (f) onAudioFileSelect(f);
  };

  const localizedTuningStyles: Array<{ value: TuningStyle; label: string; desc: string }> = [
    { value: 'pro', label: t('styleProLabel'), desc: t('styleProDesc') },
    { value: 'natural', label: t('styleNaturalLabel'), desc: t('styleNaturalDesc') },
    { value: 'detailed', label: t('styleDetailedLabel'), desc: t('styleDetailedDesc') },
    { value: 'accurate', label: t('styleAccurateLabel'), desc: t('styleAccurateDesc') },
  ];

  const activeStyleDesc =
    localizedTuningStyles.find((s) => s.value === tuningStyle)?.desc || '';

  return (
    <aside className="w-80 xl:w-[360px] shrink-0 bg-[#121622] border-r border-slate-800/80 flex flex-col h-full overflow-hidden">
      {/* Unified Header */}
      <div className="px-4 py-2.5 border-b border-slate-800/80 bg-[#0E121D] flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-violet-400" />
          <span className="text-xs font-semibold text-slate-100">{t('sidebarTitle')}</span>
        </div>
        <span className="text-[10px] font-mono text-slate-400">
          {audioFile ? t('audioLoaded') : t('audioWaiting')} ·{' '}
          {rawLyrics.trim() ? t('lyricsEntered') : t('lyricsAuto')} · {aliasMode}
        </span>
      </div>

      {/* Unified Scrollable Workspace */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
        {/* 1. Audio Upload & Collapsible DSP Settings */}
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-200">{t('step1Audio')}</span>
            <span className="text-[11px] text-slate-500">{t('audioFormats')}</span>
          </div>

          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={handleDrop}
            onClick={() => audioInputRef.current?.click()}
            className={`border border-dashed rounded-lg p-3 text-center cursor-pointer transition-colors ${
              isDragging
                ? 'border-violet-500 bg-violet-500/10'
                : 'border-slate-700/90 bg-[#0B0D14] hover:border-slate-600'
            }`}
          >
            <input
              ref={audioInputRef}
              type="file"
              accept="audio/*,.mp3,.wav,.ogg,.flac,.m4a"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onAudioFileSelect(f);
                e.target.value = '';
              }}
            />
            {audioFile ? (
              <div className="flex items-center gap-2.5 text-left">
                <FileAudio className="w-5 h-5 text-blue-400 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium text-slate-200 truncate">
                    {audioFile.name}
                  </div>
                  <div className="text-[11px] font-mono tabular-nums text-slate-500">
                    {(audioFile.size / (1024 * 1024)).toFixed(2)} MB · {t('clickToChange')}
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-1 py-1">
                <Upload className="w-4 h-4 text-slate-400 mx-auto" />
                <div className="text-xs font-medium text-slate-300">
                  {t('dropAudioTitle')}
                </div>
                <div className="text-[10px] text-slate-500">{t('dropAudioSub')}</div>
              </div>
            )}
          </div>

          {/* Compact Collapsible Audio DSP Options */}
          <div className="rounded-md bg-[#0B0D14] border border-slate-800/80">
            <button
              type="button"
              onClick={() => setShowAudioAdvanced((v) => !v)}
              className="w-full px-2.5 py-1.5 flex items-center justify-between text-[11px] text-slate-300 hover:text-white"
            >
              <span className="inline-flex items-center gap-1.5 font-medium">
                <Sliders className="w-3 h-3 text-blue-400" />
                <span>{t('audioDspSettings')}</span>
              </span>
              <span className="inline-flex items-center gap-1 font-mono text-[10px] text-slate-500">
                <span>
                  {analysisSettings.hasAccompaniment !== false ? t('sepBadge') : t('origBadge')} ·{' '}
                  {analysisSettings.autoAddLyricNotes !== false
                    ? t('addLyricNotesBadge')
                    : t('keepOrigBadge')}{' '}
                  · {analysisSettings.timeSignature} · {analysisSettings.quantizeGrid}
                </span>
                {showAudioAdvanced ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
              </span>
            </button>

            {showAudioAdvanced && (
              <div className="px-2.5 pb-2.5 pt-2 border-t border-slate-800/80 space-y-2.5">
                <label className="flex items-center justify-between text-[11px] text-slate-300 cursor-pointer">
                  <span>{t('hasAccompaniment')}</span>
                  <input
                    type="checkbox"
                    checked={analysisSettings.hasAccompaniment ?? true}
                    onChange={(e) =>
                      onUpdateSettings({
                        hasAccompaniment: e.target.checked,
                        vocalIsolation: e.target.checked ? true : analysisSettings.vocalIsolation,
                      })
                    }
                    className="accent-violet-500"
                  />
                </label>

                <label className="flex items-center justify-between text-[11px] text-slate-300 cursor-pointer">
                  <span>{t('vocalIsolationF0')}</span>
                  <input
                    type="checkbox"
                    checked={analysisSettings.vocalIsolation}
                    onChange={(e) => onUpdateSettings({ vocalIsolation: e.target.checked })}
                    className="accent-violet-500"
                  />
                </label>

                {analysisSettings.vocalIsolation &&
                  (analysisSettings.hasAccompaniment ?? true) && (
                    <div>
                      <div className="flex justify-between text-[10px] text-slate-400 mb-0.5">
                        <span>{t('sepStrength')}</span>
                        <span className="font-mono tabular-nums text-slate-200">
                          {Math.round((analysisSettings.separationStrength ?? 0.75) * 100)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min={0.2}
                        max={1.0}
                        step={0.05}
                        value={analysisSettings.separationStrength ?? 0.75}
                        onChange={(e) =>
                          onUpdateSettings({ separationStrength: Number(e.target.value) })
                        }
                        className="w-full accent-violet-500"
                      />
                    </div>
                  )}

                <div>
                  <div className="flex justify-between text-[10px] text-slate-400 mb-0.5">
                    <span>{t('yinSensitivity')}</span>
                    <span className="font-mono tabular-nums text-slate-200">
                      {Math.round(analysisSettings.sensitivity * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.15}
                    max={0.95}
                    step={0.05}
                    value={analysisSettings.sensitivity}
                    onChange={(e) => onUpdateSettings({ sensitivity: Number(e.target.value) })}
                    className="w-full accent-blue-500"
                  />
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[10px] text-slate-400 mb-0.5">{t('snapQuantize')}</label>
                    <select
                      value={analysisSettings.quantizeGrid}
                      onChange={(e) =>
                        onUpdateSettings({ quantizeGrid: e.target.value as QuantizeGrid })
                      }
                      className="w-full bg-[#121622] border border-slate-800 rounded px-2 py-1 text-[11px] text-slate-200"
                    >
                      <option value="1/32">1/32 {t('beatGridSuffix')}</option>
                      <option value="1/16">1/16 {t('beatGridSuffix')}</option>
                      <option value="1/8">1/8 {t('beatGridSuffix')}</option>
                      <option value="1/4">1/4 {t('beatGridSuffix')}</option>
                      <option value="none">{t('freeTiming')}</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] text-slate-400 mb-0.5">{t('meterLabel')}</label>
                    <select
                      value={analysisSettings.timeSignature}
                      onChange={(e) =>
                        onUpdateSettings({ timeSignature: e.target.value as TimeSignature })
                      }
                      className="w-full bg-[#121622] border border-slate-800 rounded px-2 py-1 text-[11px] text-slate-200"
                    >
                      <option value="4/4">4/4</option>
                      <option value="3/4">3/4</option>
                      <option value="6/8">6/8</option>
                    </select>
                  </div>
                </div>

                <label className="flex items-center justify-between text-[11px] text-slate-300 cursor-pointer pt-0.5">
                  <span>{t('autoAddLyricNotesLabel')}</span>
                  <input
                    type="checkbox"
                    checked={analysisSettings.autoAddLyricNotes ?? true}
                    onChange={(e) =>
                      onUpdateSettings({ autoAddLyricNotes: e.target.checked })
                    }
                    className="accent-violet-500"
                  />
                </label>

                <div>
                  <label className="block text-[10px] text-slate-400 mb-0.5">
                    {t('manualBpmLabel')}
                  </label>
                  <input
                    type="number"
                    min={40}
                    max={240}
                    placeholder={t('autoAnalyzePlaceholder')}
                    value={analysisSettings.manualBpm ?? ''}
                    onChange={(e) => {
                      const val = e.target.value.trim();
                      onUpdateSettings({
                        manualBpm: val ? Math.max(40, Math.min(240, Number(val))) : null,
                      });
                    }}
                    className="w-full bg-[#121622] border border-slate-800 rounded px-2 py-1 text-[11px] font-mono tabular-nums text-slate-200"
                  />
                </div>
              </div>
            )}
          </div>
        </section>

        {/* 2. Lyrics Input */}
        <section className="space-y-2.5 pt-3 border-t border-slate-800/80">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-200">{t('step2Lyrics')}</span>
            <button
              type="button"
              onClick={onOpenDictionary}
              className="inline-flex items-center gap-1 text-[11px] text-blue-400 hover:text-blue-300"
            >
              <BookOpen className="w-3 h-3" />
              <span>{t('pronunciationDict')}</span>
            </button>
          </div>

          <div>
            <label className="block text-[10px] font-medium text-slate-400 mb-1">
              {t('lyricLanguageLabel')}
            </label>
            <select
              value={language}
              onChange={(e) => onLanguageChange(e.target.value as LyricLanguage)}
              className="w-full bg-[#0B0D14] border border-slate-800 rounded px-2 py-1.5 text-xs text-slate-200"
            >
              {LANGUAGE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap gap-1">
              {QUICK_TAGS.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() =>
                    onRawLyricsChange(
                      rawLyrics.trim() ? `${rawLyrics.trimEnd()}\n${tag}\n` : `${tag}\n`
                    )
                  }
                  className="px-1.5 py-0.5 text-[10px] font-mono bg-[#0B0D14] hover:bg-slate-800 border border-slate-800 text-slate-400 hover:text-slate-200 rounded"
                >
                  {tag}
                </button>
              ))}
            </div>
            <textarea
              value={rawLyrics}
              onChange={(e) => onRawLyricsChange(e.target.value)}
              rows={5}
              placeholder={t('lyricsPlaceholder')}
              className="w-full bg-[#0B0D14] border border-slate-800 focus:border-violet-500 focus:outline-none rounded-md p-2.5 text-xs text-slate-100 leading-relaxed resize-y"
            />
          </div>
        </section>

        {/* 3. UTAU Tuning Settings */}
        <section className="space-y-2.5 pt-3 border-t border-slate-800/80">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-200">{t('step3Tuning')}</span>
            <span className="text-[10px] font-mono text-slate-500">{t('tuningSub')}</span>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-[10px] font-medium text-slate-400 mb-1">
                {t('utauNotation')}
              </label>
              <select
                value={aliasMode}
                onChange={(e) => onAliasModeChange(e.target.value as AliasMode)}
                className="w-full bg-[#0B0D14] border border-slate-800 rounded px-2 py-1.5 text-xs text-slate-200"
              >
                <option value="CV">{t('cvLabel')}</option>
                <option value="VCV">{t('vcvLabel')}</option>
                <option value="CVVC">{t('cvvcLabel')}</option>
                <option value="Romaji">{t('romajiLabel')}</option>
              </select>
            </div>
            <div>
              <label className="block text-[10px] font-medium text-slate-400 mb-1">
                {t('aiTuningStyle')}
              </label>
              <select
                value={tuningStyle}
                onChange={(e) => onTuningStyleChange(e.target.value as TuningStyle)}
                className="w-full bg-[#0B0D14] border border-slate-800 rounded px-2 py-1.5 text-xs text-slate-200"
              >
                {localizedTuningStyles.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <p className="text-[10px] text-slate-500">{activeStyleDesc}</p>
        </section>

        {/* 4. Unified Primary CTA + Fast Re-align / Audit */}
        <section className="space-y-2">
          <button
            type="button"
            onClick={onRunAudioAnalysis}
            disabled={!audioFile || isAnalyzing}
            className="w-full py-2.5 px-3 rounded-md bg-violet-600 hover:bg-violet-500 disabled:opacity-40 disabled:pointer-events-none text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 transition-colors shadow-sm"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>
              {isAnalyzing ? t('runningUnifiedCta') : t('runUnifiedCta')}
            </span>
          </button>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={onAlignLyrics}
              disabled={isAligning || notes.length === 0}
              className="py-1.5 px-2 rounded-md bg-[#1B2236] hover:bg-[#232C45] border border-slate-700 disabled:opacity-40 text-[11px] font-medium text-slate-100 inline-flex items-center justify-center gap-1 transition-colors whitespace-nowrap"
              title={t('realignTitle')}
            >
              <Wand2 className="w-3 h-3 text-violet-400" />
              <span>{isAligning ? t('realigningBtn') : t('realignLyricsBtn')}</span>
            </button>
            <button
              type="button"
              onClick={onRunSelfReview}
              disabled={notes.length === 0 || isAuditing}
              className="py-1.5 px-2 rounded-md bg-[#161B2B] hover:bg-slate-800 border border-blue-500/40 disabled:opacity-40 text-[11px] font-medium text-blue-200 inline-flex items-center justify-center gap-1 transition-colors whitespace-nowrap"
            >
              <ShieldCheck className="w-3 h-3 text-blue-400" />
              <span>{isAuditing ? t('selfReviewingBtn') : t('selfReviewBtn')}</span>
            </button>
          </div>
        </section>

        {/* Notices & Warnings */}
        {phoneticNotice && (
          <div className="p-2.5 rounded-md bg-amber-950/40 border border-amber-800/50 text-[11px] text-amber-200">
            {phoneticNotice}
          </div>
        )}

        {alignmentWarnings.length > 0 && (
          <div className="space-y-1.5">
            {alignmentWarnings.map((w, idx) => (
              <div
                key={`${w.sectionId}-${idx}`}
                className={`p-2 rounded-md border text-[11px] flex items-start gap-2 ${
                  w.type === 'deficit'
                    ? 'bg-rose-950/35 border-rose-800/50 text-rose-200'
                    : w.type === 'surplus'
                    ? 'bg-amber-950/35 border-amber-800/50 text-amber-200'
                    : 'bg-slate-900/70 border-slate-800 text-slate-300'
                }`}
              >
                <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{w.message}</span>
              </div>
            ))}
          </div>
        )}

        {/* 4. Unified Analysis Results */}
        {analysisResult && (
          <section className="pt-3 border-t border-slate-800/80 space-y-2">
            <span className="block text-xs font-semibold text-slate-200">{t('unifiedResultsTitle')}</span>
            <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] bg-[#0B0D14] border border-slate-800/80 rounded-md p-2.5">
              <div className="text-slate-400">{t('detectedBpm')}</div>
              <div className="text-right font-mono tabular-nums text-blue-300 font-medium">
                {analysisResult.detectedBpm.toFixed(1)} ({Math.round(analysisResult.bpmConfidence * 100)}%)
              </div>
              <div className="text-slate-400">{t('lengthBars')}</div>
              <div className="text-right font-mono tabular-nums text-slate-200">
                {analysisResult.durationSec.toFixed(1)}s · {analysisResult.bars.length} bars
              </div>
              <div className="text-slate-400">{t('placedNotes')}</div>
              <div className="text-right font-mono tabular-nums text-violet-300 font-medium">
                {notes.length} {t('notesUnit')}
                {analysisResult.melodyInsight?.addedLyricNotesCount
                  ? ` (+${analysisResult.melodyInsight.addedLyricNotesCount} ${t('addedLyricNotesUnit')})`
                  : ''}
              </div>
              <div className="text-slate-400">{t('vocalSepLabel')}</div>
              <div className="text-right font-mono tabular-nums text-cyan-300">
                {analysisResult.separationMethod === 'stereo-mid-side-stft'
                  ? 'Stereo STFT'
                  : analysisResult.separationMethod === 'formant-bandpass'
                  ? t('monoBand')
                  : analysisResult.separationMethod === 'mid-side-bandpass'
                  ? 'Mid-Side'
                  : t('origAudio')}
                {typeof analysisResult.vocalRatio === 'number'
                  ? ` (${Math.round(analysisResult.vocalRatio * 100)}%)`
                  : ''}
              </div>
              {analysisResult.melodyInsight?.detectedKey && (
                <>
                  <div className="text-slate-400">{t('keyRangeLabel')}</div>
                  <div className="text-right font-mono tabular-nums text-emerald-300">
                    {analysisResult.melodyInsight.detectedKey}
                    {analysisResult.melodyInsight.pitchRange
                      ? ` (${analysisResult.melodyInsight.pitchRange})`
                      : ''}
                  </div>
                </>
              )}
            </div>
            {(analysisResult.melodyInsight?.placementSummary ||
              analysisResult.melodyInsight?.lyricSyncSummary ||
              analysisResult.melodyInsight?.tuningSummary) && (
              <div className="bg-[#0B0D14] border border-slate-800/80 rounded-md p-2.5 text-[11px] text-slate-300 leading-relaxed space-y-1.5">
                {analysisResult.melodyInsight?.placementSummary && (
                  <p>{analysisResult.melodyInsight.placementSummary}</p>
                )}
                {analysisResult.melodyInsight?.lyricSyncSummary && (
                  <p className="text-violet-200/90 border-t border-slate-800/80 pt-1.5">
                    {analysisResult.melodyInsight.lyricSyncSummary}
                  </p>
                )}
                {analysisResult.melodyInsight?.tuningSummary && (
                  <p className="text-cyan-200/90 border-t border-slate-800/80 pt-1.5">
                    {analysisResult.melodyInsight.tuningSummary}
                  </p>
                )}
              </div>
            )}
          </section>
        )}

        {/* 5. UTAU Voicebank ZIP Preview Upload */}
        <section className="p-2.5 rounded-md bg-[#0B0D14] border border-slate-800/90 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-200">
              {t('voicebankPreviewTitle')}
            </span>
            <input
              ref={voicebankInputRef}
              type="file"
              accept=".zip,application/zip"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onUploadVoicebankZip(f);
                e.target.value = '';
              }}
            />
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={isLoadingVoicebank}
                onClick={() => voicebankInputRef.current?.click()}
                className="px-2 py-1 rounded bg-[#1B2236] hover:bg-[#232C45] border border-violet-500/40 text-[11px] font-medium text-violet-200 whitespace-nowrap"
              >
                {isLoadingVoicebank
                  ? t('loadingShort')
                  : voicebankInfo
                  ? t('changeShort')
                  : t('uploadZipShort')}
              </button>
              {voicebankInfo && (
                <button
                  type="button"
                  onClick={onClearVoicebank}
                  className="px-2 py-1 rounded bg-slate-900 hover:bg-slate-800 border border-slate-800 text-[11px] text-slate-400 hover:text-slate-200 whitespace-nowrap"
                >
                  {t('clearShort')}
                </button>
              )}
            </div>
          </div>
          {voicebankInfo ? (
            <div className="grid grid-cols-2 gap-y-1 text-[11px]">
              <span className="text-slate-400">{t('voiceNameLabel')}</span>
              <span className="text-right font-medium text-violet-200 truncate">
                {voicebankInfo.name}
              </span>
              <span className="text-slate-400">{t('samplesOtoLabel')}</span>
              <span className="text-right font-mono tabular-nums text-slate-300">
                {voicebankInfo.wavCount} wav · {voicebankInfo.otoCount} oto
              </span>
              {notes.length > 0 && (
                <>
                  <span className="text-slate-400">{t('matchedNotesLabel')}</span>
                  <span className="text-right font-mono tabular-nums text-emerald-300">
                    {voicebankInfo.matchedCount} / {notes.length}
                  </span>
                </>
              )}
            </div>
          ) : (
            <p className="text-[11px] text-slate-500 leading-relaxed">
              {t('voicebankHint')}
            </p>
          )}
        </section>

        {/* 6. Interactive Syllable Token Editor */}
        <section className="space-y-2 pt-2 border-t border-slate-800/80">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setShowSyllables((v) => !v)}
              className="inline-flex items-center gap-1 text-xs font-semibold text-slate-200 hover:text-white"
            >
              {showSyllables ? (
                <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
              )}
              <span>{t('syllablesTitle')} ({syllables.length})</span>
            </button>
            <button
              type="button"
              onClick={onConvertLyrics}
              disabled={!rawLyrics.trim() || isConvertingLyrics}
              className="inline-flex items-center gap-1 text-[11px] text-blue-400 hover:text-blue-300 disabled:opacity-40"
            >
              <Languages className="w-3 h-3" />
              <span>{isConvertingLyrics ? t('convertingBtn') : t('convertOnlyBtn')}</span>
            </button>
          </div>

          {showSyllables && (
            <>
              {syllables.length === 0 ? (
                <div className="p-2.5 rounded-md bg-[#0B0D14] border border-slate-800/80 text-[11px] text-slate-500">
                  {t('syllablesEmpty')}
                </div>
              ) : (
                <div className="space-y-1 max-h-48 overflow-y-auto pr-1">
                  {syllables.map((tok, i) => {
                    const isEditing = editingTokenId === tok.id;
                    return (
                      <div
                        key={tok.id}
                        className={`bg-[#0B0D14] border rounded px-2.5 py-1.5 text-xs ${
                          tok.phonemeError ? 'border-rose-600/70' : 'border-slate-800/80'
                        }`}
                      >
                        {isEditing ? (
                          <div className="space-y-1.5">
                            <div className="grid grid-cols-3 gap-1.5">
                              <input
                                type="text"
                                value={tok.text}
                                onChange={(e) =>
                                  onUpdateSyllable(tok.id, { text: e.target.value })
                                }
                                placeholder={t('syllablePlaceholder')}
                                className="bg-[#121622] border border-slate-700 rounded px-1.5 py-1 text-xs text-white"
                              />
                              <input
                                type="text"
                                value={tok.pronunciation}
                                onChange={(e) =>
                                  onUpdateSyllable(tok.id, { pronunciation: e.target.value })
                                }
                                placeholder={t('pronPlaceholder')}
                                className="bg-[#121622] border border-slate-700 rounded px-1.5 py-1 text-xs font-mono text-blue-200"
                              />
                              <input
                                type="text"
                                value={tok.alias}
                                onChange={(e) =>
                                  onUpdateSyllable(tok.id, { alias: e.target.value })
                                }
                                placeholder="Alias"
                                className="bg-[#121622] border border-slate-700 rounded px-1.5 py-1 text-xs font-mono text-violet-200"
                              />
                            </div>
                            <button
                              type="button"
                              onClick={() => setEditingTokenId(null)}
                              className="text-[11px] text-blue-400 hover:text-blue-300"
                            >
                              {t('doneShort')}
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center justify-between gap-2">
                            <div
                              onClick={() => setEditingTokenId(tok.id)}
                              className="flex items-center gap-2 min-w-0 flex-1 cursor-pointer"
                            >
                              <span className="text-[10px] font-mono tabular-nums text-slate-500 w-4">
                                {i + 1}
                              </span>
                              <span className="font-medium text-slate-100 truncate">
                                {tok.text}
                              </span>
                              <span className="font-mono text-[11px] text-blue-300 truncate">
                                {tok.pronunciation}
                              </span>
                              <span className="font-mono text-[11px] text-violet-300 truncate">
                                {tok.alias}
                              </span>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => onSplitSyllable(tok.id)}
                                title={t('splitSyllableTitle')}
                                className="p-1 text-slate-500 hover:text-slate-200"
                              >
                                <Split className="w-3 h-3" />
                              </button>
                              {i < syllables.length - 1 && (
                                <button
                                  type="button"
                                  onClick={() => onMergeSyllableWithNext(tok.id)}
                                  title={t('mergeSyllableTitle')}
                                  className="p-1 text-slate-500 hover:text-slate-200"
                                >
                                  <Merge className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                        {tok.phonemeError && (
                          <div className="mt-1 text-[10px] text-rose-300">
                            {tok.phonemeError}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </section>

        {/* 7. Live Tuning Preview Strip */}
        {notes.length > 0 && (
          <section className="space-y-1.5 pt-2 border-t border-slate-800/80">
            <span className="block text-xs font-semibold text-slate-200">
              {t('livePreviewTitle')} ({notes.length} {t('notesUnit')})
            </span>
            <div className="bg-[#0B0D14] border border-slate-800/80 rounded-md p-2 max-h-28 overflow-y-auto flex flex-wrap gap-1.5 text-[11px]">
              {notes.slice(0, 60).map((n) => (
                <span
                  key={n.id}
                  className={`px-1.5 py-0.5 rounded border font-mono ${
                    n.phonemeError
                      ? 'border-rose-600/70 text-rose-200 bg-rose-950/30'
                      : n.userModified
                      ? 'border-blue-500/50 text-blue-100 bg-blue-950/30'
                      : 'border-slate-800 text-slate-300 bg-[#121622]'
                  }`}
                  title={`${n.startSec.toFixed(2)}s · Pre ${n.preUtterance || 0}ms`}
                >
                  {n.lyric}
                  <span className="text-slate-500 ml-1">({n.alias})</span>
                </span>
              ))}
              {notes.length > 60 && (
                <span className="text-slate-500 self-center">
                  {t('moreNotesPrefix')}
                  {notes.length - 60}
                  {t('moreNotesSuffix')}
                </span>
              )}
            </div>
          </section>
        )}
      </div>
    </aside>
  );
};
