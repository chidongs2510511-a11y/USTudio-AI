import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  AliasMode,
  AnalysisSettings,
  AudioAnalysisResult,
  LyricLanguage,
  LyricSyllableToken,
  MusicSection,
  PitchContourPoint,
  PronunciationDictEntry,
  TuningStyle,
  UstNote,
} from './src/types/ust.ts';
import {
  computeSpectralFlux,
  computeWaveformPeaks,
  detectYinPitchFrames,
  downsamplePitchContour,
  encodeCompactVocalWav,
  estimateBpmAndBeats,
  parseWavPcm16Channels,
  segmentF0ToNotes,
  separateVocalAndInstrumental,
  suggestSectionsFromAudio,
} from './server/dsp.ts';
import {
  alignLyricsToNotesWithSections,
  analyzeAudioPlacementWithGemini,
  auditAndCorrectTuning,
  convertLyricsWithGemini,
} from './server/gemini.ts';

const execFileAsync = promisify(execFile);

const ALLOWED_EXTS = new Set([
  '.mp3',
  '.wav',
  '.ogg',
  '.flac',
  '.m4a',
  '.aac',
  '.webm',
  '.opus',
  '.mp4',
  '.weba',
]);
const MAX_UPLOAD_BYTES = 45 * 1024 * 1024;

const uploadDir = path.join(os.tmpdir(), 'ai-ust-creator-uploads');

const storage = multer.diskStorage({
  destination: async (_req, _file, cb) => {
    try {
      await fs.mkdir(uploadDir, { recursive: true });
      cb(null, uploadDir);
    } catch (err) {
      cb(err as Error, uploadDir);
    }
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const safeExt = ALLOWED_EXTS.has(ext) ? ext : '.bin';
    cb(null, `${crypto.randomUUID()}${safeExt}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_BYTES },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = (file.mimetype || '').toLowerCase();
    const isAudioMime =
      !mime ||
      mime.startsWith('audio/') ||
      mime === 'video/mp4' ||
      mime === 'video/webm' ||
      mime === 'application/ogg' ||
      mime === 'application/octet-stream';
    if (!ALLOWED_EXTS.has(ext) && !mime.startsWith('audio/')) {
      cb(new Error('MP3, WAV, OGG, FLAC, M4A 오디오 파일만 업로드할 수 있습니다.'));
      return;
    }
    if (!isAudioMime && !ALLOWED_EXTS.has(ext)) {
      cb(new Error('지원되지 않는 오디오 형식입니다.'));
      return;
    }
    cb(null, true);
  },
});

async function safeUnlink(filePath: string | null) {
  if (!filePath) return;
  try {
    await fs.unlink(filePath);
  } catch {
    // ignore cleanup error
  }
}

async function probeAudioChannels(inputPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'a:0',
      '-show_entries',
      'stream=channels',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      inputPath,
    ]);
    const ch = Number.parseInt(stdout.trim(), 10);
    return Number.isFinite(ch) && ch > 0 ? ch : 1;
  } catch {
    return 1;
  }
}

async function createApp() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  app.get('/api/health', (_req, res) => {
    const hasKey = Boolean(
      process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'
    );
    res.json({
      ok: true,
      geminiConfigured: hasKey,
    });
  });

  app.post('/api/analyze-audio', upload.single('audio'), async (req, res) => {
    const uploadedPath = req.file?.path ? path.resolve(req.file.path) : null;
    if (!uploadedPath || !uploadedPath.startsWith(path.resolve(uploadDir) + path.sep)) {
      res.status(400).json({ error: '유효한 오디오 파일이 전달되지 않았습니다.' });
      return;
    }

    const jobId = crypto.randomUUID();
    const mixWavPath = path.join(uploadDir, `${jobId}-mix.wav`);

    try {
      const rawSettings = typeof req.body?.settings === 'string' ? JSON.parse(req.body.settings) : {};
      const settings: AnalysisSettings = {
        vocalIsolation: rawSettings.vocalIsolation !== false,
        hasAccompaniment: rawSettings.hasAccompaniment !== false,
        separationStrength: Math.max(
          0.2,
          Math.min(1.0, Number(rawSettings.separationStrength) || 0.75)
        ),
        sensitivity: Math.max(0.1, Math.min(1.0, Number(rawSettings.sensitivity) || 0.65)),
        quantizeGrid: ['1/32', '1/16', '1/8', '1/4', 'none'].includes(rawSettings.quantizeGrid)
          ? rawSettings.quantizeGrid
          : '1/16',
        minNoteDurationMs: Math.max(70, Math.min(400, Number(rawSettings.minNoteDurationMs) || 100)),
        autoAddLyricNotes: rawSettings.autoAddLyricNotes !== false,
        timeSignature: ['4/4', '3/4', '6/8'].includes(rawSettings.timeSignature)
          ? rawSettings.timeSignature
          : '4/4',
        manualBpm:
          rawSettings.manualBpm && Number(rawSettings.manualBpm) >= 40 && Number(rawSettings.manualBpm) <= 240
            ? Number(rawSettings.manualBpm)
            : null,
      };
      const rawLyrics = typeof req.body?.rawLyrics === 'string' ? req.body.rawLyrics : '';
      const hasUserLyrics = req.body?.hasUserLyrics === 'true' || Boolean(rawLyrics.trim());

      const existingSections: MusicSection[] =
        typeof req.body?.existingSections === 'string'
          ? JSON.parse(req.body.existingSections)
          : [];

      const ext = path.extname(req.file?.originalname || '').toLowerCase();
      let mixData: ReturnType<typeof parseWavPcm16Channels> | null = null;
      let channels = 1;

      // Fast path: if uploaded file is already a valid 16-bit PCM WAV <= 24kHz, parse directly (preserving L/R)
      if (ext === '.wav') {
        try {
          const directBuf = await fs.readFile(uploadedPath);
          const parsed = parseWavPcm16Channels(directBuf);
          channels = parsed.channels;
          if (parsed.sampleRate >= 11025 && parsed.sampleRate <= 24000) {
            mixData = parsed;
          }
        } catch {
          mixData = null;
        }
      }

      if (!mixData) {
        channels = await probeAudioChannels(uploadedPath);
        const targetChannels = channels >= 2 ? '2' : '1';
        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-err_detect',
            'ignore_err',
            '-i',
            uploadedPath,
            '-vn',
            '-sn',
            '-dn',
            '-ac',
            targetChannels,
            '-ar',
            '22050',
            '-acodec',
            'pcm_s16le',
            mixWavPath,
          ],
          { maxBuffer: 16 * 1024 * 1024, timeout: 45000 }
        );

        const mixBuffer = await fs.readFile(mixWavPath);
        mixData = parseWavPcm16Channels(mixBuffer);
      }

      // 2) Vocal + Instrumental separation when accompaniment is included
      const shouldSeparate = settings.vocalIsolation && settings.hasAccompaniment !== false;
      let vocalSamples: Float32Array = mixData.mix;
      let instSamples: Float32Array | undefined;
      let separationMethod: AudioAnalysisResult['separationMethod'] = 'none';
      let vocalRatio: number | undefined;
      let instrumentalRatio: number | undefined;

      if (shouldSeparate) {
        const separated = separateVocalAndInstrumental(
          mixData.left,
          mixData.right,
          mixData.channels,
          mixData.sampleRate,
          settings.separationStrength ?? 0.75
        );
        vocalSamples = separated.vocal;
        instSamples = separated.instrumental;
        separationMethod = separated.method;
        vocalRatio = separated.vocalRatio;
        instrumentalRatio = separated.instrumentalRatio;
      }

      // 3) Spectral flux + BPM & beat grid
      const { flux, frameRate } = computeSpectralFlux(mixData.mix, mixData.sampleRate);
      const tempo = estimateBpmAndBeats(
        flux,
        frameRate,
        mixData.durationSec,
        settings.timeSignature,
        settings.manualBpm
      );

      // 4) Vocal flux & YIN F0 pitch detection on separated vocal stem
      const vocalFluxInfo = computeSpectralFlux(vocalSamples, mixData.sampleRate);
      const pitchFrames = detectYinPitchFrames(
        vocalSamples,
        mixData.sampleRate,
        settings.sensitivity
      );

      let notes = segmentF0ToNotes(
        pitchFrames,
        vocalFluxInfo.flux,
        vocalFluxInfo.frameRate,
        tempo.bpm,
        settings,
        hasUserLyrics
      );

      // 5) Suggest sections from track structure & vocal RMS, OR prioritize user-defined sections
      const suggestedSections = suggestSectionsFromAudio(
        mixData.durationSec,
        tempo.bars,
        vocalSamples,
        mixData.sampleRate
      );

      const activeSections =
        Array.isArray(existingSections) && existingSections.length > 0
          ? existingSections
          : suggestedSections;

      // Respect user section vocal rules before Gemini placement review
      if (activeSections.length > 0) {
        const sortedSecs = [...activeSections].sort((a, b) => a.startSec - b.startSec);
        notes = notes
          .map((n) => {
            const mid = (n.startSec + n.endSec) / 2;
            const sec = sortedSecs.find((s) => mid >= s.startSec - 0.02 && mid < s.endSec + 0.02);
            return { ...n, sectionId: sec?.id, secAllowVocals: sec ? sec.allowVocals : true };
          })
          .filter((n) => n.secAllowVocals)
          .map(({ secAllowVocals: _ignored, ...rest }) => rest as UstNote);
      }

      // 6) Pitch contour + Joint AI Song & Lyrics Analysis (audio + F0 + sections + lyrics)
      const pitchContour = downsamplePitchContour(pitchFrames);
      const compactVocalWav = encodeCompactVocalWav(vocalSamples, mixData.sampleRate, 105);
      const preferredLanguage: LyricLanguage =
        ['ko', 'en', 'ja', 'zh-CN', 'zh-TW', 'es'].includes(req.body?.language)
          ? (req.body.language as LyricLanguage)
          : 'ko';
      const aliasMode: AliasMode = ['CV', 'VCV', 'CVVC', 'Romaji'].includes(req.body?.aliasMode)
        ? (req.body.aliasMode as AliasMode)
        : 'CV';
      const tuningStyle: TuningStyle = ['natural', 'accurate', 'detailed', 'pro'].includes(
        req.body?.tuningStyle
      )
        ? (req.body.tuningStyle as TuningStyle)
        : 'pro';
      let customDictionary: PronunciationDictEntry[] = [];
      if (typeof req.body?.customDictionary === 'string') {
        try {
          const parsedDict = JSON.parse(req.body.customDictionary);
          if (Array.isArray(parsedDict)) customDictionary = parsedDict;
        } catch {
          customDictionary = [];
        }
      }

      const placement = await analyzeAudioPlacementWithGemini({
        notes,
        bpm: tempo.bpm,
        durationSec: mixData.durationSec,
        sections: activeSections,
        vocalWavBuffer: compactVocalWav,
        hasUserLyrics,
        rawLyrics,
        preferredLanguage,
        aliasMode,
        tuningStyle,
        customDictionary,
        pitchFrames,
        pitchContour,
        vocalFlux: vocalFluxInfo,
        autoAddLyricNotes: settings.autoAddLyricNotes !== false,
      });
      notes = placement.notes;

      const waveform = computeWaveformPeaks(mixData.mix, vocalSamples, instSamples, 1000);

      const result: AudioAnalysisResult = {
        durationSec: Number(mixData.durationSec.toFixed(3)),
        sampleRate: mixData.sampleRate,
        channels,
        detectedBpm: tempo.bpm,
        bpmConfidence: Number(tempo.confidence.toFixed(2)),
        timeSignature: settings.timeSignature,
        beats: tempo.beats,
        bars: tempo.bars,
        waveform,
        notes,
        suggestedSections,
        vocalSeparationApplied: shouldSeparate,
        separationMethod,
        vocalRatio,
        instrumentalRatio,
        pitchContour,
        melodyInsight: placement.melodyInsight,
        syllables: placement.syllables,
        alignmentWarnings: placement.alignmentWarnings,
        jointAnalyzed: placement.jointAnalyzed,
      };

      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: `음원 분석 실패: ${msg}` });
    } finally {
      await Promise.all([
        safeUnlink(uploadedPath),
        safeUnlink(mixWavPath),
      ]);
    }
  });

  app.post('/api/ai/lyrics-phonetics', async (req, res) => {
    try {
      const { rawLyrics, language, aliasMode, customDictionary } = req.body as {
        rawLyrics?: string;
        language?: LyricLanguage;
        aliasMode?: AliasMode;
        customDictionary?: PronunciationDictEntry[];
      };

      if (typeof rawLyrics !== 'string') {
        res.status(400).json({ error: '가사 텍스트가 필요합니다.' });
        return;
      }

      const result = await convertLyricsWithGemini({
        rawLyrics,
        language: language || 'ko',
        aliasMode: aliasMode || 'CV',
        customDictionary: Array.isArray(customDictionary) ? customDictionary : [],
      });

      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: `가사 음절/발음 변환 오류: ${msg}` });
    }
  });

  app.post('/api/ai/align-notes', async (req, res) => {
    try {
      const {
        notes,
        sections,
        syllables,
        language,
        aliasMode,
        tuningStyle,
        preserveManualEdits,
        bpm,
        pitchContour,
        autoAddLyricNotes,
      } = req.body as {
        notes?: UstNote[];
        sections?: MusicSection[];
        syllables?: LyricSyllableToken[];
        language?: LyricLanguage;
        aliasMode?: AliasMode;
        tuningStyle?: 'natural' | 'accurate' | 'detailed' | 'pro';
        preserveManualEdits?: boolean;
        bpm?: number;
        pitchContour?: PitchContourPoint[];
        autoAddLyricNotes?: boolean;
      };

      const result = await alignLyricsToNotesWithSections({
        notes: Array.isArray(notes) ? notes : [],
        sections: Array.isArray(sections) ? sections : [],
        syllables: Array.isArray(syllables) ? syllables : [],
        language: language || 'ko',
        aliasMode: aliasMode || 'CV',
        tuningStyle: tuningStyle || 'pro',
        preserveManualEdits: preserveManualEdits !== false,
        bpm: Number(bpm) || 120,
        pitchContour: Array.isArray(pitchContour) ? pitchContour : undefined,
        autoAddLyricNotes: autoAddLyricNotes !== false,
      });

      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: `음표-가사 배치 오류: ${msg}` });
    }
  });

  app.post('/api/ai/tuning-audit', async (req, res) => {
    try {
      const {
        notes,
        sections,
        syllables,
        language,
        aliasMode,
        tuningStyle,
        bpm,
        applyAutoFix,
        preserveManualEdits,
      } = req.body as {
        notes?: UstNote[];
        sections?: MusicSection[];
        syllables?: LyricSyllableToken[];
        language?: LyricLanguage;
        aliasMode?: AliasMode;
        tuningStyle?: 'natural' | 'accurate' | 'detailed' | 'pro';
        bpm?: number;
        applyAutoFix?: boolean;
        preserveManualEdits?: boolean;
      };

      const result = await auditAndCorrectTuning({
        notes: Array.isArray(notes) ? notes : [],
        sections: Array.isArray(sections) ? sections : [],
        syllables: Array.isArray(syllables) ? syllables : [],
        language: language || 'ko',
        aliasMode: aliasMode || 'CV',
        tuningStyle: tuningStyle || 'pro',
        bpm: Number(bpm) || 120,
        applyAutoFix: Boolean(applyAutoFix),
        preserveManualEdits: preserveManualEdits !== false,
      });

      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: `AI 조교 보정 오류: ${msg}` });
    }
  });

  // Always return structured JSON on upload/API errors instead of Express HTML error pages
  app.use(
    (
      err: Error & { code?: string; status?: number },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction
    ) => {
      if (err instanceof multer.MulterError) {
        const message =
          err.code === 'LIMIT_FILE_SIZE'
            ? '업로드 파일 크기가 허용 한도(45MB)를 초과했습니다.'
            : `오디오 파일 업로드 오류: ${err.message}`;
        res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: message });
        return;
      }
      res.status(err.status || 400).json({
        error: err.message || '요청 처리 중 서버 오류가 발생했습니다.',
      });
    }
  );

  // Vite middleware in development, static dist in production
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`AI UST Creator server running on http://0.0.0.0:${port}`);
  });
}

createApp().catch((err) => {
  console.error('Failed to start AI UST Creator server:', err);
  process.exit(1);
});
