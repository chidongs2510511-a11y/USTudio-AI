import React from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Copy,
  Lock,
  Merge,
  Minus,
  Plus,
  RotateCcw,
  Scissors,
  Trash2,
  Unlock,
} from 'lucide-react';
import type { MusicSection, UstNote, UstValidationIssue } from '../types/ust';
import { midiToFreq, midiToNoteName, secToTicks } from '../utils/musicTheory';
import { useI18n } from '../i18n';

interface RightInspectorProps {
  selectedNotes: UstNote[];
  selectedSection: MusicSection | null;
  allNotes: UstNote[];
  bpm: number;
  durationSec: number;
  validationIssues: UstValidationIssue[];
  onUpdateNote: (noteId: string, patch: Partial<UstNote>) => void;
  onRestoreOriginalNote: (noteId: string) => void;
  onDeleteSelectedNotes: () => void;
  onDuplicateSelectedNotes: () => void;
  onSplitNote: (noteId: string) => void;
  onMergeWithNextNote: (noteId: string) => void;
  onShiftLyrics: (direction: 'left' | 'right') => void;
  onDistributeNoteChars?: (noteId: string) => void;
  onSelectPhrase: () => void;
  onUpdateSection: (sectionId: string, patch: Partial<MusicSection>) => void;
  onOpenExport: () => void;
}

export const RightInspector: React.FC<RightInspectorProps> = ({
  selectedNotes,
  selectedSection,
  allNotes,
  bpm,
  durationSec,
  validationIssues,
  onUpdateNote,
  onRestoreOriginalNote,
  onDeleteSelectedNotes,
  onDuplicateSelectedNotes,
  onSplitNote,
  onMergeWithNextNote,
  onShiftLyrics,
  onDistributeNoteChars,
  onSelectPhrase,
  onUpdateSection,
  onOpenExport,
}) => {
  const { t } = useI18n();
  const primaryNote = selectedNotes.length === 1 ? selectedNotes[0] : null;
  const errorCount = validationIssues.filter((i) => i.severity === 'error').length;
  const warnCount = validationIssues.filter((i) => i.severity === 'warning').length;
  const lyricedCount = allNotes.filter((n) => n.lyric && n.lyric !== 'la' && n.lyric !== '-').length;
  const coveragePct = allNotes.length > 0 ? Math.round((lyricedCount / allNotes.length) * 100) : 0;

  // Parse VBR string "length,period,depth,in,out,phase,pitch,0"
  const parseVbr = (vbrStr?: string) => {
    const parts = (vbrStr || '').split(',').map((v) => Number.parseFloat(v));
    return {
      enabled: Boolean(vbrStr && vbrStr.trim()),
      length: Number.isFinite(parts[0]) ? parts[0] : 65,
      period: Number.isFinite(parts[1]) ? parts[1] : 165,
      depth: Number.isFinite(parts[2]) ? parts[2] : 34,
    };
  };

  return (
    <aside className="w-72 xl:w-80 shrink-0 bg-[#121622] border-l border-slate-800/80 flex flex-col h-full overflow-y-auto">
      <div className="px-4 py-3 border-b border-slate-800/80 flex items-center justify-between">
        <h2 className="text-xs font-semibold tracking-wide text-slate-300">
          {t('inspectorTitle')}
        </h2>
        <span className="text-[11px] font-mono tabular-nums text-slate-500">
          {selectedNotes.length > 0
            ? `${selectedNotes.length}${t('selectedCountSuffix')}`
            : selectedSection
            ? selectedSection.name
            : t('noSelection')}
        </span>
      </div>

      {primaryNote ? (
        <div className="p-4 space-y-4 border-b border-slate-800/80">
          {/* Quick Actions & Lock */}
          <div className="flex items-center justify-between gap-1">
            <button
              type="button"
              onClick={() =>
                onUpdateNote(primaryNote.id, { userModified: !primaryNote.userModified })
              }
              className={`inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] font-medium border transition-colors ${
                primaryNote.userModified
                  ? 'bg-blue-600/20 border-blue-500/50 text-blue-200'
                  : 'bg-[#0B0D14] border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
              title={t('protectTitle')}
            >
              {primaryNote.userModified ? (
                <>
                  <Lock className="w-3 h-3" />
                  <span>{t('protectedLabel')}</span>
                </>
              ) : (
                <>
                  <Unlock className="w-3 h-3" />
                  <span>{t('unprotectedLabel')}</span>
                </>
              )}
            </button>

            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={onSelectPhrase}
                title={t('selectSamePhraseTitle')}
                className="px-1.5 py-1 text-[10px] text-slate-300 hover:text-white hover:bg-slate-800 rounded"
              >
                {t('phraseBtn')}
              </button>
              <button
                type="button"
                onClick={onDuplicateSelectedNotes}
                title={t('duplicateNoteTitle')}
                className="p-1.5 text-slate-400 hover:text-slate-100 hover:bg-slate-800 rounded"
              >
                <Copy className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => onSplitNote(primaryNote.id)}
                title={t('splitNoteTitle')}
                className="p-1.5 text-slate-400 hover:text-slate-100 hover:bg-slate-800 rounded"
              >
                <Scissors className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => onMergeWithNextNote(primaryNote.id)}
                title={t('mergeNoteTitle')}
                className="p-1.5 text-slate-400 hover:text-slate-100 hover:bg-slate-800 rounded"
              >
                <Merge className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={onDeleteSelectedNotes}
                title={t('deleteNoteTitle')}
                className="p-1.5 text-slate-400 hover:text-rose-400 hover:bg-slate-800 rounded"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          {primaryNote.phonemeError && (
            <div className="p-2 rounded bg-rose-950/40 border border-rose-700/60 text-[11px] text-rose-200 flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{primaryNote.phonemeError}</span>
            </div>
          )}

          {/* Pitch + Original Comparison */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label className="text-[11px] font-medium text-slate-400">
                {t('pitchFieldLabel')}
              </label>
              {primaryNote.originalMidi !== undefined &&
                primaryNote.originalMidi !== primaryNote.midi && (
                  <button
                    type="button"
                    onClick={() => onRestoreOriginalNote(primaryNote.id)}
                    className="inline-flex items-center gap-1 text-[10px] text-amber-300 hover:text-amber-200"
                  >
                    <RotateCcw className="w-2.5 h-2.5" />
                    <span>
                      {t('restoreOrigPrefix')}
                      {midiToNoteName(primaryNote.originalMidi)}
                      {t('restoreOrigSuffix')}
                    </span>
                  </button>
                )}
            </div>
            <div className="flex items-center justify-between bg-[#0B0D14] border border-slate-800 rounded-md px-2.5 py-2">
              <div>
                <div className="text-sm font-semibold font-mono text-violet-300 tabular-nums">
                  {midiToNoteName(primaryNote.midi)}
                  <span className="ml-2 text-xs text-slate-500">MIDI {primaryNote.midi}</span>
                </div>
                <div className="text-[11px] font-mono text-slate-500 tabular-nums">
                  {midiToFreq(primaryNote.midi).toFixed(1)} Hz
                  {primaryNote.originalMidi !== undefined && (
                    <span className="ml-2 text-slate-600">
                      {t('origNotePrefix')}
                      {midiToNoteName(primaryNote.originalMidi)})
                    </span>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() =>
                    onUpdateNote(primaryNote.id, {
                      midi: Math.max(24, primaryNote.midi - 1),
                      userModified: true,
                    })
                  }
                  className="p-1 bg-slate-800/80 hover:bg-slate-700 text-slate-200 rounded"
                  title={t('semiDownTitle')}
                >
                  <Minus className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onUpdateNote(primaryNote.id, {
                      midi: Math.min(107, primaryNote.midi + 1),
                      userModified: true,
                    })
                  }
                  className="p-1 bg-slate-800/80 hover:bg-slate-700 text-slate-200 rounded"
                  title={t('semiUpTitle')}
                >
                  <Plus className="w-3 h-3" />
                </button>
              </div>
            </div>
          </div>

          {/* Lyric, Pronunciation, Alias + Shift Left/Right */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-slate-400">
                {t('lyricShiftHeader')}
              </span>
              <div className="flex items-center gap-1">
                {onDistributeNoteChars && Array.from(primaryNote.lyric.trim()).length > 1 && (
                  <button
                    type="button"
                    onClick={() => onDistributeNoteChars(primaryNote.id)}
                    className="px-1.5 py-0.5 rounded bg-blue-600/20 border border-blue-500/50 hover:bg-blue-600/30 text-[10px] font-medium text-blue-200 whitespace-nowrap"
                    title={t('distributeCharsTitle')}
                  >
                    {t('distributeCharsBtn')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onShiftLyrics('left')}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#0B0D14] border border-slate-800 hover:border-slate-700 text-[10px] text-slate-300"
                  title={t('lyricLeftTitle')}
                >
                  <ArrowLeft className="w-3 h-3" />
                  <span>{t('shiftPrev')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onShiftLyrics('right')}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#0B0D14] border border-slate-800 hover:border-slate-700 text-[10px] text-slate-300"
                  title={t('lyricRightTitle')}
                >
                  <span>{t('shiftNext')}</span>
                  <ArrowRight className="w-3 h-3" />
                </button>
              </div>
            </div>

            <div>
              <label className="block text-[10px] text-slate-500 mb-0.5">
                {t('displayLyricLabel')}
              </label>
              <input
                type="text"
                value={primaryNote.lyric}
                onChange={(e) =>
                  onUpdateNote(primaryNote.id, { lyric: e.target.value, userModified: true })
                }
                className="w-full bg-[#0B0D14] border border-slate-800 focus:border-violet-500 focus:outline-none rounded-md px-2.5 py-1.5 text-xs text-slate-100"
              />
            </div>
            <div>
              <label className="block text-[10px] text-slate-500 mb-0.5">
                {t('phonemeLabel')}
              </label>
              <input
                type="text"
                value={primaryNote.pronunciation}
                onChange={(e) =>
                  onUpdateNote(primaryNote.id, {
                    pronunciation: e.target.value,
                    userModified: true,
                    phonemeError: undefined,
                  })
                }
                className="w-full bg-[#0B0D14] border border-slate-800 focus:border-blue-500 focus:outline-none rounded-md px-2.5 py-1.5 text-xs font-mono text-slate-200"
              />
            </div>
            <div>
              <label className="block text-[10px] text-slate-500 mb-0.5">
                {t('utauAliasLabel')}
              </label>
              <input
                type="text"
                value={primaryNote.alias}
                onChange={(e) =>
                  onUpdateNote(primaryNote.id, {
                    alias: e.target.value,
                    userModified: true,
                    phonemeError: undefined,
                  })
                }
                className="w-full bg-[#0B0D14] border border-slate-800 focus:border-violet-500 focus:outline-none rounded-md px-2.5 py-1.5 text-xs font-mono text-violet-200"
              />
            </div>
          </div>

          {/* Timing */}
          <div className="space-y-1.5">
            <label className="block text-[11px] font-medium text-slate-400">
              {t('timingHeader')}
            </label>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <span className="block text-[10px] text-slate-500 mb-0.5">
                  {t('startSecLabel')}
                </span>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={Number(primaryNote.startSec.toFixed(3))}
                  onChange={(e) => {
                    const val = Math.max(0, Number(e.target.value));
                    if (Number.isFinite(val)) {
                      onUpdateNote(primaryNote.id, {
                        startSec: val,
                        endSec: Math.max(val + 0.05, primaryNote.endSec),
                        userModified: true,
                      });
                    }
                  }}
                  className="w-full bg-[#0B0D14] border border-slate-800 rounded px-2 py-1 text-xs font-mono tabular-nums text-slate-200"
                />
              </div>
              <div>
                <span className="block text-[10px] text-slate-500 mb-0.5">
                  {t('endSecLabel')}
                </span>
                <input
                  type="number"
                  step="0.01"
                  min={primaryNote.startSec + 0.04}
                  value={Number(primaryNote.endSec.toFixed(3))}
                  onChange={(e) => {
                    const val = Math.max(primaryNote.startSec + 0.04, Number(e.target.value));
                    if (Number.isFinite(val)) {
                      onUpdateNote(primaryNote.id, { endSec: val, userModified: true });
                    }
                  }}
                  className="w-full bg-[#0B0D14] border border-slate-800 rounded px-2 py-1 text-xs font-mono tabular-nums text-slate-200"
                />
              </div>
            </div>
            {(() => {
              const dur = Math.max(0.01, primaryNote.endSec - primaryNote.startSec);
              const beatsDur = (dur * bpm) / 60;
              const lengthLabel =
                dur < 0.14
                  ? t('lenStaccato')
                  : dur < 0.25
                  ? t('lenShort')
                  : dur < 0.5
                  ? t('lenMedium')
                  : t('lenSustained');
              const badgeColor =
                dur < 0.14
                  ? 'text-amber-300'
                  : dur >= 0.5
                  ? 'text-cyan-300'
                  : 'text-slate-300';
              return (
                <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-400 bg-[#0B0D14] border border-slate-800/70 rounded px-2.5 py-1.5">
                  <span>
                    {dur.toFixed(3)}s · {beatsDur.toFixed(2)}{t('beatsSuffix')}
                  </span>
                  <span className={badgeColor}>{lengthLabel}</span>
                </div>
              );
            })()}
          </div>

          {/* Consonant/Vowel Timing & Mode2 Pitch Curve & Vibrato */}
          <div className="space-y-2.5 pt-2 border-t border-slate-800/60">
            <span className="block text-[11px] font-semibold text-slate-300">
              {t('tuningCurveHeader')}
            </span>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <span className="block text-[10px] text-slate-500 mb-0.5">PreUtterance (ms)</span>
                <input
                  type="number"
                  value={primaryNote.preUtterance ?? 0}
                  onChange={(e) =>
                    onUpdateNote(primaryNote.id, {
                      preUtterance: Number(e.target.value) || 0,
                      userModified: true,
                    })
                  }
                  className="w-full bg-[#0B0D14] border border-slate-800 rounded px-2 py-1 text-xs font-mono tabular-nums text-slate-200"
                />
              </div>
              <div>
                <span className="block text-[10px] text-slate-500 mb-0.5">VoiceOverlap (ms)</span>
                <input
                  type="number"
                  value={primaryNote.voiceOverlap ?? 0}
                  onChange={(e) =>
                    onUpdateNote(primaryNote.id, {
                      voiceOverlap: Number(e.target.value) || 0,
                      userModified: true,
                    })
                  }
                  className="w-full bg-[#0B0D14] border border-slate-800 rounded px-2 py-1 text-xs font-mono tabular-nums text-slate-200"
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-1.5">
              <div>
                <span className="block text-[10px] text-slate-500 mb-0.5">PBS</span>
                <input
                  type="text"
                  value={primaryNote.pbs || '-25;0'}
                  onChange={(e) =>
                    onUpdateNote(primaryNote.id, { pbs: e.target.value, userModified: true })
                  }
                  className="w-full bg-[#0B0D14] border border-slate-800 rounded px-1.5 py-1 text-[11px] font-mono text-blue-200"
                />
              </div>
              <div>
                <span className="block text-[10px] text-slate-500 mb-0.5">PBW</span>
                <input
                  type="text"
                  value={primaryNote.pbw || '50'}
                  onChange={(e) =>
                    onUpdateNote(primaryNote.id, { pbw: e.target.value, userModified: true })
                  }
                  className="w-full bg-[#0B0D14] border border-slate-800 rounded px-1.5 py-1 text-[11px] font-mono text-blue-200"
                />
              </div>
              <div>
                <span className="block text-[10px] text-slate-500 mb-0.5">PBY</span>
                <input
                  type="text"
                  value={primaryNote.pby || '0'}
                  onChange={(e) =>
                    onUpdateNote(primaryNote.id, { pby: e.target.value, userModified: true })
                  }
                  className="w-full bg-[#0B0D14] border border-slate-800 rounded px-1.5 py-1 text-[11px] font-mono text-blue-200"
                />
              </div>
            </div>

            {/* Vibrato VBR Editor */}
            {(() => {
              const vbr = parseVbr(primaryNote.vbr);
              return (
                <div className="bg-[#0B0D14] border border-slate-800 rounded p-2 space-y-2">
                  <label className="flex items-center justify-between text-[11px] text-slate-300 cursor-pointer">
                    <span>{t('vbrLabel')}</span>
                    <input
                      type="checkbox"
                      checked={vbr.enabled}
                      onChange={(e) =>
                        onUpdateNote(primaryNote.id, {
                          vbr: e.target.checked ? '65,165,34,22,25,0,0,0' : '',
                          userModified: true,
                        })
                      }
                      className="accent-violet-500"
                    />
                  </label>
                  {vbr.enabled && (
                    <div className="grid grid-cols-3 gap-1.5">
                      <div>
                        <span className="block text-[9px] text-slate-500">{t('vbrLenPct')}</span>
                        <input
                          type="number"
                          min={10}
                          max={100}
                          value={vbr.length}
                          onChange={(e) =>
                            onUpdateNote(primaryNote.id, {
                              vbr: `${Number(e.target.value) || 65},${vbr.period},${vbr.depth},22,25,0,0,0`,
                              userModified: true,
                            })
                          }
                          className="w-full bg-[#121622] border border-slate-700 rounded px-1.5 py-0.5 text-[11px] font-mono tabular-nums text-slate-200"
                        />
                      </div>
                      <div>
                        <span className="block text-[9px] text-slate-500">{t('vbrPeriodMs')}</span>
                        <input
                          type="number"
                          min={60}
                          max={350}
                          value={vbr.period}
                          onChange={(e) =>
                            onUpdateNote(primaryNote.id, {
                              vbr: `${vbr.length},${Number(e.target.value) || 165},${vbr.depth},22,25,0,0,0`,
                              userModified: true,
                            })
                          }
                          className="w-full bg-[#121622] border border-slate-700 rounded px-1.5 py-0.5 text-[11px] font-mono tabular-nums text-slate-200"
                        />
                      </div>
                      <div>
                        <span className="block text-[9px] text-slate-500">{t('vbrDepthCent')}</span>
                        <input
                          type="number"
                          min={5}
                          max={120}
                          value={vbr.depth}
                          onChange={(e) =>
                            onUpdateNote(primaryNote.id, {
                              vbr: `${vbr.length},${vbr.period},${Number(e.target.value) || 34},22,25,0,0,0`,
                              userModified: true,
                            })
                          }
                          className="w-full bg-[#121622] border border-slate-700 rounded px-1.5 py-0.5 text-[11px] font-mono tabular-nums text-slate-200"
                        />
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}

            <div className="grid grid-cols-3 gap-2">
              <div>
                <span className="block text-[10px] text-slate-500 mb-0.5">Velocity</span>
                <input
                  type="number"
                  min={0}
                  max={200}
                  value={primaryNote.velocity}
                  onChange={(e) =>
                    onUpdateNote(primaryNote.id, {
                      velocity: Math.max(0, Math.min(200, Number(e.target.value) || 100)),
                      userModified: true,
                    })
                  }
                  className="w-full bg-[#0B0D14] border border-slate-800 rounded px-2 py-1 text-xs font-mono tabular-nums text-slate-200"
                />
              </div>
              <div>
                <span className="block text-[10px] text-slate-500 mb-0.5">Intensity</span>
                <input
                  type="number"
                  min={0}
                  max={200}
                  value={primaryNote.intensity}
                  onChange={(e) =>
                    onUpdateNote(primaryNote.id, {
                      intensity: Math.max(0, Math.min(200, Number(e.target.value) || 100)),
                      userModified: true,
                    })
                  }
                  className="w-full bg-[#0B0D14] border border-slate-800 rounded px-2 py-1 text-xs font-mono tabular-nums text-slate-200"
                />
              </div>
              <div>
                <span className="block text-[10px] text-slate-500 mb-0.5">Modulation</span>
                <input
                  type="number"
                  min={0}
                  max={200}
                  value={primaryNote.modulation}
                  onChange={(e) =>
                    onUpdateNote(primaryNote.id, {
                      modulation: Math.max(0, Math.min(200, Number(e.target.value) || 0)),
                      userModified: true,
                    })
                  }
                  className="w-full bg-[#0B0D14] border border-slate-800 rounded px-2 py-1 text-xs font-mono tabular-nums text-slate-200"
                />
              </div>
            </div>
            <div>
              <span className="block text-[10px] text-slate-500 mb-0.5">{t('flagsOptLabel')}</span>
              <input
                type="text"
                value={primaryNote.flags || ''}
                onChange={(e) =>
                  onUpdateNote(primaryNote.id, { flags: e.target.value, userModified: true })
                }
                placeholder={t('flagsPlaceholder')}
                className="w-full bg-[#0B0D14] border border-slate-800 rounded px-2 py-1 text-xs font-mono text-slate-200"
              />
            </div>
          </div>
        </div>
      ) : selectedNotes.length > 1 ? (
        <div className="p-4 space-y-3 border-b border-slate-800/80">
          <div className="text-xs font-semibold text-slate-200">
            {t('multiEditTitle')} ({selectedNotes.length})
          </div>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => {
                for (const n of selectedNotes) {
                  onUpdateNote(n.id, { midi: Math.min(107, n.midi + 1), userModified: true });
                }
              }}
              className="px-2.5 py-1.5 text-xs bg-slate-800 hover:bg-slate-700 text-slate-200 rounded"
            >
              {t('semiPlus1')}
            </button>
            <button
              type="button"
              onClick={() => {
                for (const n of selectedNotes) {
                  onUpdateNote(n.id, { midi: Math.max(24, n.midi - 1), userModified: true });
                }
              }}
              className="px-2.5 py-1.5 text-xs bg-slate-800 hover:bg-slate-700 text-slate-200 rounded"
            >
              {t('semiMinus1')}
            </button>
            <button
              type="button"
              onClick={() => {
                for (const n of selectedNotes) {
                  onUpdateNote(n.id, {
                    vbr: n.vbr ? '' : '65,165,34,22,25,0,0,0',
                    userModified: true,
                  });
                }
              }}
              className="px-2.5 py-1.5 text-xs bg-slate-800 hover:bg-slate-700 text-slate-200 rounded"
            >
              {t('toggleVbrBtn')}
            </button>
            <button
              type="button"
              onClick={onDuplicateSelectedNotes}
              className="px-2.5 py-1.5 text-xs bg-slate-800 hover:bg-slate-700 text-slate-200 rounded"
            >
              {t('duplicateSelBtn')}
            </button>
            <button
              type="button"
              onClick={onDeleteSelectedNotes}
              className="px-2.5 py-1.5 text-xs bg-rose-950/70 hover:bg-rose-900/70 text-rose-200 border border-rose-800/50 rounded"
            >
              {t('deleteSelBtn')}
            </button>
          </div>
        </div>
      ) : (
        <div className="p-4 border-b border-slate-800/80 text-xs text-slate-400">
          {t('inspectorEmptyHint')}
        </div>
      )}

      {selectedSection && (
        <div className="p-4 space-y-3 border-b border-slate-800/80">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-200">{t('selectedSectionInfo')}</span>
            <span
              className="w-2.5 h-2.5 rounded-sm"
              style={{ backgroundColor: selectedSection.color }}
            />
          </div>
          <div className="space-y-2">
            <div>
              <span className="block text-[10px] text-slate-500 mb-0.5">
                {t('sectionNameLabel')}
              </span>
              <input
                type="text"
                value={selectedSection.name}
                onChange={(e) => onUpdateSection(selectedSection.id, { name: e.target.value })}
                className="w-full bg-[#0B0D14] border border-slate-800 rounded px-2 py-1 text-xs text-slate-200"
              />
            </div>
            <label className="flex items-center justify-between gap-2 text-xs text-slate-300 cursor-pointer pt-1">
              <span>{t('allowSectionVocals')}</span>
              <input
                type="checkbox"
                checked={selectedSection.allowVocals}
                onChange={(e) =>
                  onUpdateSection(selectedSection.id, { allowVocals: e.target.checked })
                }
                className="accent-violet-500 rounded"
              />
            </label>
            <div className="text-[11px] font-mono tabular-nums text-slate-500 flex justify-between">
              <span>{selectedSection.startSec.toFixed(2)}s</span>
              <span>~</span>
              <span>{selectedSection.endSec.toFixed(2)}s</span>
            </div>
          </div>
        </div>
      )}

      <div className="p-4 space-y-3">
        <span className="block text-xs font-semibold text-slate-200">{t('ustSummaryTitle')}</span>
        <div className="space-y-2 text-xs">
          <div className="flex justify-between text-slate-400">
            <span>{t('totalNotesCount')}</span>
            <span className="font-mono tabular-nums text-slate-200">{allNotes.length}</span>
          </div>
          <div className="flex justify-between text-slate-400">
            <span>{t('projectBpmLabel')}</span>
            <span className="font-mono tabular-nums text-slate-200">{bpm.toFixed(1)}</span>
          </div>
          <div className="flex justify-between text-slate-400">
            <span>{t('totalDurationLabel')}</span>
            <span className="font-mono tabular-nums text-slate-200">{durationSec.toFixed(2)}s</span>
          </div>
          <div className="flex justify-between text-slate-400">
            <span>{t('lyricCoverageLabel')}</span>
            <span className="font-mono tabular-nums text-slate-200">{coveragePct}%</span>
          </div>
        </div>

        <button
          type="button"
          onClick={onOpenExport}
          className="w-full mt-2 px-3 py-2 rounded-md border border-slate-800 bg-[#0B0D14] hover:border-slate-700 flex items-center justify-between text-xs transition-colors"
        >
          {errorCount > 0 ? (
            <span className="inline-flex items-center gap-1.5 text-rose-400 font-medium">
              <AlertTriangle className="w-3.5 h-3.5" />
              {t('errorsWarningsText', { e: errorCount, w: warnCount })}
            </span>
          ) : warnCount > 0 ? (
            <span className="inline-flex items-center gap-1.5 text-amber-400 font-medium">
              <AlertTriangle className="w-3.5 h-3.5" />
              {t('warningsCheckText', { w: warnCount })}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-emerald-400 font-medium">
              <CheckCircle2 className="w-3.5 h-3.5" />
              {t('ustReadyText')}
            </span>
          )}
          <span className="text-slate-400">{t('inspectBtn')}</span>
        </button>
      </div>
    </aside>
  );
};
