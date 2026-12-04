import React, {useEffect, useMemo, useRef, useState} from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  FileAudio,
  ListFilter,
  Mic,
  Pause,
  Play,
  Plus,
  Search,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  deleteAudioBlob,
  probeAudioDuration,
  saveAudioBlob,
} from '../services/mediaStorage';
import type {
  KeywordRepliesConfig,
  KeywordReplyRule,
  WelcomeMessageItem,
} from '../types/chat';
import {
  getActiveRuleMessages,
  matchKeywordReplyRule,
  parseKeywordsInput,
} from '../utils/keywordMatcher';

interface KeywordRepliesPanelProps {
  config: KeywordRepliesConfig;
  loadState?: 'loading' | 'loaded' | 'error';
  onSave: (next: KeywordRepliesConfig) => Promise<KeywordRepliesConfig>;
}

function formatDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function createId(prefix: string): string {
  const raw =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return `${prefix}_${raw.replace(/[^a-zA-Z0-9_-]/g, '')}`;
}

function buildKeywordsMap(
  rules: KeywordReplyRule[],
): Record<string, string> {
  const map: Record<string, string> = {};
  for (const rule of rules) {
    map[rule.id] = (rule.keywords ?? []).join(', ');
  }
  return map;
}

const RuleAudioPreview: React.FC<{
  url?: string;
  fileName: string;
  durationSec: number;
}> = ({url, fileName, durationSec}) => {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    const onEnded = () => setIsPlaying(false);
    const onPause = () => setIsPlaying(false);
    el.addEventListener('ended', onEnded);
    el.addEventListener('pause', onPause);
    return () => {
      el.removeEventListener('ended', onEnded);
      el.removeEventListener('pause', onPause);
    };
  }, []);

  const togglePlay = async () => {
    const el = audioRef.current;
    if (!el || !url) return;
    if (isPlaying) {
      el.pause();
      setIsPlaying(false);
    } else {
      try {
        await el.play();
        setIsPlaying(true);
      } catch {
        setIsPlaying(false);
      }
    }
  };

  return (
    <div className="flex items-center gap-3 rounded-xl bg-[#11141B] border border-white/[0.08] px-3 py-2.5">
      {url && <audio ref={audioRef} src={url} preload="metadata" />}
      <button
        type="button"
        onClick={() => void togglePlay()}
        disabled={!url}
        aria-label={isPlaying ? 'Pause audio preview' : 'Play audio preview'}
        className="w-9 h-9 rounded-full bg-[#0099FF] hover:bg-[#19A5FF] disabled:opacity-40 text-white flex items-center justify-center shrink-0 transition-colors"
      >
        {isPlaying ? (
          <Pause className="w-4 h-4 fill-current" />
        ) : (
          <Play className="w-4 h-4 fill-current ml-0.5" />
        )}
      </button>

      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-[#F3F5F8] truncate">
          {fileName}
        </p>
        <p className="text-xs text-[#9CA3AF] tabular-nums">
          {formatDuration(durationSec)} · Audio reply
        </p>
      </div>
    </div>
  );
};

export const KeywordRepliesPanel: React.FC<KeywordRepliesPanelProps> = ({
  config,
  loadState = 'loaded',
  onSave,
}) => {
  const [draftConfig, setDraftConfig] = useState<KeywordRepliesConfig>(config);
  const [rawKeywordsMap, setRawKeywordsMap] = useState<Record<string, string>>(
    () => buildKeywordsMap(config.rules ?? []),
  );
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [testInput, setTestInput] = useState('');

  // Recording state scoped to a specific ruleId
  const [recordingRuleId, setRecordingRuleId] = useState<string | null>(null);
  const [recordingSec, setRecordingSec] = useState(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordStartRef = useRef<number>(0);
  const recordTimerRef = useRef<number | null>(null);
  const saveOnStopRef = useRef<boolean>(false);

  // Audio upload input scoped to a pending ruleId
  const audioUploadTargetRuleRef = useRef<string | null>(null);
  const audioFileInputRef = useRef<HTMLInputElement | null>(null);
  const draftConfigRef = useRef<KeywordRepliesConfig>(config);
  const rawKeywordsMapRef = useRef<Record<string, string>>(rawKeywordsMap);

  useEffect(() => {
    draftConfigRef.current = draftConfig;
  }, [draftConfig]);

  useEffect(() => {
    rawKeywordsMapRef.current = rawKeywordsMap;
  }, [rawKeywordsMap]);

  useEffect(() => {
    setDraftConfig(config);
    draftConfigRef.current = config;
    const nextMap = buildKeywordsMap(config.rules ?? []);
    setRawKeywordsMap(nextMap);
    rawKeywordsMapRef.current = nextMap;
    setHasUnsavedChanges(false);
  }, [config]);

  useEffect(() => {
    return () => {
      if (recordTimerRef.current) {
        window.clearInterval(recordTimerRef.current);
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  const normalizeRulesBeforeSave = (
    cfg: KeywordRepliesConfig,
    kwMap: Record<string, string>,
  ): KeywordRepliesConfig => {
    return {
      ...cfg,
      rules: (cfg.rules ?? []).map((rule) => {
        const rawText = kwMap[rule.id];
        const parsedKeywords =
          typeof rawText === 'string'
            ? parseKeywordsInput(rawText)
            : rule.keywords ?? [];
        return {
          ...rule,
          title: rule.title.trim(),
          keywords: parsedKeywords,
        };
      }),
    };
  };

  const persistConfig = async (
    next: KeywordRepliesConfig,
    kwMapOverride?: Record<string, string>,
  ) => {
    if (loadState !== 'loaded') return;
    const prepared = normalizeRulesBeforeSave(
      next,
      kwMapOverride ?? rawKeywordsMapRef.current,
    );
    setDraftConfig(prepared);
    setIsSaving(true);
    setActionError(null);
    try {
      const saved = await onSave(prepared);
      setDraftConfig(saved);
      const savedMap = buildKeywordsMap(saved.rules ?? []);
      setRawKeywordsMap(savedMap);
      rawKeywordsMapRef.current = savedMap;
      setHasUnsavedChanges(false);
      setJustSaved(true);
      window.setTimeout(() => setJustSaved(false), 1800);
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : 'Failed to save keyword rules to Hosting.',
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleGlobalToggle = () => {
    if (loadState !== 'loaded') return;
    void persistConfig({
      ...draftConfig,
      enabled: !draftConfig.enabled,
    });
  };

  const updateDraft = (
    updater: (prev: KeywordRepliesConfig) => KeywordRepliesConfig,
  ) => {
    setDraftConfig((prev) => {
      const next = updater(prev);
      draftConfigRef.current = next;
      return next;
    });
  };

  const handleAddRule = () => {
    if (loadState !== 'loaded') return;
    const newRuleId = createId('kwrule');
    const newRule: KeywordReplyRule = {
      id: newRuleId,
      enabled: true,
      title: '',
      keywords: [],
      messages: [
        {
          id: createId('kwm'),
          type: 'text',
          text: '',
        },
      ],
    };
    updateDraft((prev) => ({
      ...prev,
      rules: [newRule, ...(prev.rules ?? [])],
    }));
    setRawKeywordsMap((prev) => {
      const nextMap = {...prev, [newRuleId]: ''};
      rawKeywordsMapRef.current = nextMap;
      return nextMap;
    });
    setHasUnsavedChanges(true);
  };

  const handleDeleteRule = (ruleToDelete: KeywordReplyRule) => {
    for (const msg of ruleToDelete.messages ?? []) {
      if (msg.type === 'audio' && msg.audio?.storageId) {
        void deleteAudioBlob(msg.audio.storageId);
      }
    }
    const nextRules = (draftConfig.rules ?? []).filter(
      (r) => r.id !== ruleToDelete.id,
    );
    const nextMap = {...rawKeywordsMap};
    delete nextMap[ruleToDelete.id];
    setRawKeywordsMap(nextMap);
    rawKeywordsMapRef.current = nextMap;
    void persistConfig(
      {
        ...draftConfig,
        rules: nextRules,
      },
      nextMap,
    );
  };

  const handleMoveRule = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    const list = [...(draftConfig.rules ?? [])];
    if (target < 0 || target >= list.length) return;
    const [moved] = list.splice(index, 1);
    list.splice(target, 0, moved);
    updateDraft((prev) => ({...prev, rules: list}));
    setHasUnsavedChanges(true);
  };

  const handleToggleRuleEnabled = (ruleId: string) => {
    updateDraft((prev) => ({
      ...prev,
      rules: prev.rules.map((r) =>
        r.id === ruleId ? {...r, enabled: !r.enabled} : r,
      ),
    }));
    setHasUnsavedChanges(true);
  };

  const handleRuleTitleChange = (ruleId: string, title: string) => {
    updateDraft((prev) => ({
      ...prev,
      rules: prev.rules.map((r) => (r.id === ruleId ? {...r, title} : r)),
    }));
    setHasUnsavedChanges(true);
  };

  const handleRuleKeywordsChange = (ruleId: string, rawInput: string) => {
    const parsed = parseKeywordsInput(rawInput);
    setRawKeywordsMap((prev) => {
      const nextMap = {...prev, [ruleId]: rawInput};
      rawKeywordsMapRef.current = nextMap;
      return nextMap;
    });
    updateDraft((prev) => ({
      ...prev,
      rules: prev.rules.map((r) =>
        r.id === ruleId ? {...r, keywords: parsed} : r,
      ),
    }));
    setHasUnsavedChanges(true);
  };

  const handleAddTextMessage = (ruleId: string) => {
    const nextItem: WelcomeMessageItem = {
      id: createId('kwm'),
      type: 'text',
      text: '',
    };
    updateDraft((prev) => ({
      ...prev,
      rules: prev.rules.map((r) =>
        r.id === ruleId ? {...r, messages: [...r.messages, nextItem]} : r,
      ),
    }));
    setHasUnsavedChanges(true);
  };

  const handleUpdateTextMessage = (
    ruleId: string,
    msgId: string,
    text: string,
  ) => {
    updateDraft((prev) => ({
      ...prev,
      rules: prev.rules.map((r) =>
        r.id === ruleId
          ? {
              ...r,
              messages: r.messages.map((m) =>
                m.id === msgId ? {...m, text} : m,
              ),
            }
          : r,
      ),
    }));
    setHasUnsavedChanges(true);
  };

  const handleRemoveRuleMessage = (
    ruleId: string,
    item: WelcomeMessageItem,
  ) => {
    if (item.type === 'audio' && item.audio?.storageId) {
      void deleteAudioBlob(item.audio.storageId);
    }
    updateDraft((prev) => ({
      ...prev,
      rules: prev.rules.map((r) =>
        r.id === ruleId
          ? {...r, messages: r.messages.filter((m) => m.id !== item.id)}
          : r,
      ),
    }));
    setHasUnsavedChanges(true);
  };

  const handleMoveRuleMessage = (
    ruleId: string,
    index: number,
    direction: -1 | 1,
  ) => {
    updateDraft((prev) => ({
      ...prev,
      rules: prev.rules.map((r) => {
        if (r.id !== ruleId) return r;
        const target = index + direction;
        if (target < 0 || target >= r.messages.length) return r;
        const copy = [...r.messages];
        const [moved] = copy.splice(index, 1);
        copy.splice(target, 0, moved);
        return {...r, messages: copy};
      }),
    }));
    setHasUnsavedChanges(true);
  };

  const handleAudioFilesSelected = async (files: FileList | null) => {
    const targetRuleId = audioUploadTargetRuleRef.current;
    audioUploadTargetRuleRef.current = null;
    if (!targetRuleId || !files || files.length === 0) return;

    setActionError(null);
    const addedItems: WelcomeMessageItem[] = [];
    for (const file of Array.from(files)) {
      if (!file.type.startsWith('audio/')) {
        setActionError('Please select a valid audio file (MP3, WAV, M4A, OGG).');
        continue;
      }
      const storageId = createId('kw_aud');
      const url = await saveAudioBlob(storageId, file);
      const durationSec = await probeAudioDuration(url);
      addedItems.push({
        id: createId('kwm'),
        type: 'audio',
        text: '',
        audio: {
          storageId,
          fileName: file.name,
          mimeType: file.type || 'audio/mpeg',
          durationSec,
          url,
        },
      });
    }

    if (addedItems.length > 0) {
      const latest = draftConfigRef.current;
      const next: KeywordRepliesConfig = {
        ...latest,
        rules: latest.rules.map((r) =>
          r.id === targetRuleId
            ? {...r, messages: [...r.messages, ...addedItems]}
            : r,
        ),
      };
      await persistConfig(next);
    }
  };

  const cleanupRecording = () => {
    if (recordTimerRef.current) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    recorderRef.current = null;
    setRecordingRuleId(null);
    setRecordingSec(0);
  };

  const startRecordingForRule = async (ruleId: string) => {
    if (recordingRuleId) return;
    setActionError(null);
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      setActionError('Voice recording is not supported in this browser.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({audio: true});
      streamRef.current = stream;
      chunksRef.current = [];
      saveOnStopRef.current = false;

      const recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        const shouldSave = saveOnStopRef.current;
        const durationSec = Math.max(
          1,
          Math.round((Date.now() - recordStartRef.current) / 1000),
        );
        const mimeType = recorder.mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, {type: mimeType});
        chunksRef.current = [];
        cleanupRecording();

        if (shouldSave && blob.size > 0) {
          const storageId = createId('kw_rec');
          void saveAudioBlob(storageId, blob).then((url) => {
            const newItem: WelcomeMessageItem = {
              id: createId('kwm'),
              type: 'audio',
              text: '',
              audio: {
                storageId,
                fileName: `Voice recording (${formatDuration(durationSec)})`,
                mimeType,
                durationSec,
                url,
              },
            };
            const latest = draftConfigRef.current;
            void persistConfig({
              ...latest,
              rules: latest.rules.map((r) =>
                r.id === ruleId
                  ? {...r, messages: [...r.messages, newItem]}
                  : r,
              ),
            });
          });
        }
      };

      recordStartRef.current = Date.now();
      setRecordingSec(0);
      setRecordingRuleId(ruleId);
      recorder.start();

      recordTimerRef.current = window.setInterval(() => {
        setRecordingSec((prev) => prev + 1);
      }, 1000);
    } catch {
      cleanupRecording();
      setActionError('Microphone permission is required to record audio.');
    }
  };

  const stopAndSaveRecording = () => {
    saveOnStopRef.current = true;
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    } else {
      cleanupRecording();
    }
  };

  const cancelRecording = () => {
    saveOnStopRef.current = false;
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    } else {
      cleanupRecording();
    }
  };

  const activeRuleCount = useMemo(
    () =>
      (draftConfig.rules ?? []).filter(
        (r) =>
          r.enabled &&
          r.keywords.length > 0 &&
          getActiveRuleMessages(r).length > 0,
      ).length,
    [draftConfig.rules],
  );

  const testMatch = useMemo(() => {
    if (!testInput.trim()) return null;
    // Test with current rules even if global switch is off, then report state
    return matchKeywordReplyRule(testInput, {
      ...draftConfig,
      enabled: true,
    });
  }, [testInput, draftConfig]);

  return (
    <div className="space-y-4">
      <input
        ref={audioFileInputRef}
        type="file"
        accept="audio/*"
        multiple
        className="hidden"
        onChange={(e) => {
          void handleAudioFilesSelected(e.target.files);
          e.target.value = '';
        }}
      />

      {/* Main Header & Activation Rules Card */}
      <section className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden">
        <div className="px-4 py-4 border-b border-white/[0.08] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/15 border border-emerald-500/25 flex items-center justify-center text-emerald-400 shrink-0">
              <ListFilter className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-[#F3F5F8]">
                Keyword-Based Auto-Replies
              </h2>
              <p className="mt-0.5 text-xs text-[#9CA3AF] leading-relaxed">
                <span className="tabular-nums">{activeRuleCount}</span> active
                rules ·{' '}
                <span className="tabular-nums">
                  {draftConfig.rules.length}
                </span>{' '}
                total · Runs only after a customer completes stages 1–4, video
                call follow-ups &amp; code reply
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0 self-end sm:self-center">
            <span className="text-xs text-[#9CA3AF]">
              {draftConfig.enabled ? 'System ON' : 'System OFF'}
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={draftConfig.enabled}
              aria-label="Enable keyword-based auto-replies"
              disabled={loadState !== 'loaded'}
              onClick={handleGlobalToggle}
              className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full disabled:opacity-40 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/70 ${
                draftConfig.enabled ? 'bg-emerald-600' : 'bg-white/[0.14]'
              }`}
            >
              <span
                className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                  draftConfig.enabled ? 'translate-x-6' : 'translate-x-1'
                }`}
              />
            </button>
          </div>
        </div>

        {/* Action Toolbar & Live Keyword Matcher Tester */}
        <div className="p-4 space-y-3 bg-[#0E1117]/60">
          {!draftConfig.enabled && (
            <div className="rounded-xl bg-amber-500/12 border border-amber-500/25 px-3 py-2 text-xs text-amber-200">
              Keyword auto-replies are currently paused globally. Toggle System ON
              to allow automatic keyword replies.
            </div>
          )}

          {actionError && (
            <div className="rounded-xl bg-rose-500/12 border border-rose-500/25 px-3 py-2 text-xs text-rose-200">
              {actionError}
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <button
              type="button"
              onClick={handleAddRule}
              disabled={loadState !== 'loaded'}
              className="min-h-[44px] px-4 rounded-xl bg-white/[0.08] hover:bg-white/[0.14] disabled:opacity-40 text-xs sm:text-sm font-medium text-[#F3F5F8] flex items-center justify-center gap-2 transition-colors whitespace-nowrap"
            >
              <Plus className="w-4 h-4 text-[#0099FF]" />
              <span>Add Keyword Rule</span>
            </button>

            <button
              type="button"
              onClick={() => void persistConfig(draftConfig)}
              disabled={isSaving || loadState !== 'loaded'}
              className={`min-h-[44px] px-4 rounded-xl disabled:opacity-40 text-xs sm:text-sm font-semibold text-white flex items-center justify-center gap-2 transition-colors whitespace-nowrap ${
                hasUnsavedChanges
                  ? 'bg-[#0099FF] hover:bg-[#19A5FF]'
                  : 'bg-emerald-600 hover:bg-emerald-500'
              }`}
            >
              <Check className="w-4 h-4" />
              <span>
                {isSaving
                  ? 'Saving...'
                  : justSaved
                    ? 'Saved on Hosting'
                    : hasUnsavedChanges
                      ? 'Save Keyword Rules'
                      : 'Save Rules'}
              </span>
            </button>
          </div>

          {/* Live Match Tester */}
          <div className="rounded-xl bg-[#12151C] border border-white/[0.08] p-3 space-y-2">
            <div className="relative">
              <Search className="w-4 h-4 text-[#6B7280] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={testInput}
                onChange={(e) => setTestInput(e.target.value)}
                placeholder="Test customer message (e.g. ভাই এখন আমি ফ্রী কাজ করব)"
                aria-label="Test customer message against keyword rules"
                className="w-full min-h-[42px] rounded-xl bg-[#0B0D11] border border-white/[0.08] pl-9 pr-3 text-xs sm:text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
              />
            </div>

            {testInput.trim() && (
              <div className="text-xs px-1 space-y-1">
                {testMatch ? (
                  <p className="text-emerald-300">
                    Matches{' '}
                    <span className="font-semibold">
                      {testMatch.rule.title || 'Keyword Rule'}
                    </span>{' '}
                    via &ldquo;{testMatch.matchedKeyword}&rdquo; ·{' '}
                    <span className="tabular-nums">
                      {testMatch.activeMessages.length}
                    </span>{' '}
                    reply{' '}
                    {testMatch.activeMessages.length === 1 ? 'item' : 'items'}
                    {!draftConfig.enabled && ' (currently paused globally)'}
                    {hasUnsavedChanges &&
                      ' · Unsaved (tap Save Keyword Rules before testing in chat)'}
                  </p>
                ) : (
                  <p className="text-[#9CA3AF]">
                    No keyword matched — ensure keywords, a non-empty reply
                    message, and &ldquo;Active&rdquo; status are set.
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Rules List */}
      {loadState === 'loading' ? (
        <div className="rounded-2xl bg-[#12151C] border border-white/[0.08] p-6 text-center text-sm text-[#9CA3AF]">
          Loading saved keyword rules from Hosting...
        </div>
      ) : loadState === 'error' ? (
        <div className="rounded-2xl bg-[#12151C] border border-white/[0.08] p-6 text-center text-sm text-rose-300">
          Could not load keyword rules from Hosting. Tap Retry above before
          editing.
        </div>
      ) : draftConfig.rules.length === 0 ? (
        <div className="rounded-2xl bg-[#12151C] border border-dashed border-white/[0.14] p-8 text-center space-y-2">
          <p className="text-sm font-medium text-[#F3F5F8]">
            No keyword rules saved yet
          </p>
          <p className="text-xs text-[#9CA3AF] max-w-md mx-auto leading-relaxed">
            Tap &ldquo;Add Keyword Rule&rdquo; above, enter comma-separated
            keywords (like কাজ করব, কাজ করতে পারবেন এখন), and write or record the
            automatic reply.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {draftConfig.rules.map((rule, ruleIndex) => {
            const rawKeywords = rawKeywordsMap[rule.id] ?? rule.keywords.join(', ');
            const parsedKeywords = parseKeywordsInput(rawKeywords);
            const activeRuleMsgs = getActiveRuleMessages(rule);
            const isRuleRecording = recordingRuleId === rule.id;

            return (
              <section
                key={rule.id}
                className="rounded-2xl bg-[#12151C] border border-white/[0.08] overflow-hidden"
              >
                {/* Rule Header */}
                <div className="px-4 py-3 border-b border-white/[0.08] bg-[#141821] flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <span className="text-xs font-semibold text-[#9CA3AF] tabular-nums shrink-0">
                      Rule #{ruleIndex + 1}
                    </span>
                    <input
                      type="text"
                      maxLength={80}
                      value={rule.title}
                      onChange={(e) =>
                        handleRuleTitleChange(rule.id, e.target.value)
                      }
                      placeholder="Optional label (e.g. Work Availability)"
                      aria-label={`Rule ${ruleIndex + 1} label`}
                      className="min-w-0 flex-1 max-w-xs min-h-[38px] rounded-xl bg-[#0B0D11] border border-white/[0.08] px-3 text-xs sm:text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60"
                    />
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleToggleRuleEnabled(rule.id)}
                      aria-label={
                        rule.enabled ? 'Disable this rule' : 'Enable this rule'
                      }
                      className={`min-h-[38px] px-3 rounded-lg text-xs font-semibold transition-colors ${
                        rule.enabled
                          ? 'bg-emerald-600/20 text-emerald-300 hover:bg-emerald-600/30'
                          : 'bg-white/[0.07] text-[#9CA3AF] hover:text-[#F3F5F8]'
                      }`}
                    >
                      {rule.enabled ? 'Active' : 'Paused'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleMoveRule(ruleIndex, -1)}
                      disabled={ruleIndex === 0}
                      aria-label={`Move rule ${ruleIndex + 1} up`}
                      className="min-h-[38px] min-w-[38px] rounded-lg flex items-center justify-center text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.06] disabled:opacity-30 disabled:pointer-events-none transition-colors"
                    >
                      <ArrowUp className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleMoveRule(ruleIndex, 1)}
                      disabled={ruleIndex === draftConfig.rules.length - 1}
                      aria-label={`Move rule ${ruleIndex + 1} down`}
                      className="min-h-[38px] min-w-[38px] rounded-lg flex items-center justify-center text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.06] disabled:opacity-30 disabled:pointer-events-none transition-colors"
                    >
                      <ArrowDown className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteRule(rule)}
                      aria-label={`Delete rule ${ruleIndex + 1}`}
                      className="min-h-[38px] min-w-[38px] rounded-lg flex items-center justify-center text-[#9CA3AF] hover:text-rose-400 hover:bg-white/[0.06] transition-colors"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {/* Rule Body */}
                <div className="p-4 space-y-4">
                  {/* Keywords Input */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor={`kw-input-${rule.id}`}
                        className="text-xs font-medium text-[#D1D5DB]"
                      >
                        Trigger Keywords (comma or new line separated)
                      </label>
                      <span className="text-[11px] text-[#9CA3AF] tabular-nums">
                        {parsedKeywords.length} keywords
                      </span>
                    </div>
                    <textarea
                      id={`kw-input-${rule.id}`}
                      rows={2}
                      value={rawKeywords}
                      onChange={(e) =>
                        handleRuleKeywordsChange(rule.id, e.target.value)
                      }
                      placeholder="কাজ করব, কাজ করতে পারবেন এখন, এখন কি কাজ করা জাবে।"
                      className="w-full rounded-xl bg-[#0B0D11] border border-white/[0.08] px-3.5 py-2.5 text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-[#0099FF]/60 resize-y"
                    />
                    {parsedKeywords.length > 0 && (
                      <p className="text-[11px] text-[#9CA3AF] leading-relaxed">
                        Matches:{' '}
                        <span className="text-[#D1D5DB]">
                          {parsedKeywords.join(' · ')}
                        </span>
                      </p>
                    )}
                  </div>

                  {/* Reply Messages */}
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-[#D1D5DB]">
                        Auto-Reply Messages
                      </span>
                      <span className="text-[11px] text-[#9CA3AF] tabular-nums">
                        {activeRuleMsgs.length} ready
                      </span>
                    </div>

                    {rule.messages.length === 0 ? (
                      <p className="text-xs text-[#9CA3AF] py-2">
                        Add at least one text message or voice reply below.
                      </p>
                    ) : (
                      <div className="space-y-2.5">
                        {rule.messages.map((item, msgIndex) => (
                          <div
                            key={item.id}
                            className="rounded-xl bg-[#181C25] border border-white/[0.08] p-3 space-y-2"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-medium text-[#9CA3AF] tabular-nums flex items-center gap-1.5">
                                {item.type === 'audio' && (
                                  <FileAudio className="w-3.5 h-3.5 text-[#0099FF]" />
                                )}
                                <span>
                                  {item.type === 'audio'
                                    ? `Audio ${msgIndex + 1}`
                                    : `Reply ${msgIndex + 1}`}
                                </span>
                              </span>

                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleMoveRuleMessage(
                                      rule.id,
                                      msgIndex,
                                      -1,
                                    )
                                  }
                                  disabled={msgIndex === 0}
                                  aria-label={`Move reply ${msgIndex + 1} up`}
                                  className="min-h-[34px] min-w-[34px] rounded-lg flex items-center justify-center text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.06] disabled:opacity-30 disabled:pointer-events-none transition-colors"
                                >
                                  <ArrowUp className="w-4 h-4" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleMoveRuleMessage(rule.id, msgIndex, 1)
                                  }
                                  disabled={
                                    msgIndex === rule.messages.length - 1
                                  }
                                  aria-label={`Move reply ${msgIndex + 1} down`}
                                  className="min-h-[34px] min-w-[34px] rounded-lg flex items-center justify-center text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.06] disabled:opacity-30 disabled:pointer-events-none transition-colors"
                                >
                                  <ArrowDown className="w-4 h-4" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleRemoveRuleMessage(rule.id, item)
                                  }
                                  aria-label={`Remove reply ${msgIndex + 1}`}
                                  className="min-h-[34px] min-w-[34px] rounded-lg flex items-center justify-center text-[#9CA3AF] hover:text-rose-400 hover:bg-white/[0.06] transition-colors"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              </div>
                            </div>

                            {item.type === 'audio' && item.audio ? (
                              <RuleAudioPreview
                                url={item.audio.url}
                                fileName={item.audio.fileName}
                                durationSec={item.audio.durationSec}
                              />
                            ) : (
                              <textarea
                                rows={2}
                                value={item.text}
                                onChange={(e) =>
                                  handleUpdateTextMessage(
                                    rule.id,
                                    item.id,
                                    e.target.value,
                                  )
                                }
                                placeholder="হ্যা এখন কাজ করা জাবে।"
                                aria-label={`Rule ${ruleIndex + 1} reply text ${msgIndex + 1}`}
                                className="w-full rounded-xl bg-[#11141B] border border-white/[0.08] px-3 py-2 text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-emerald-500/50 resize-y"
                              />
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {isRuleRecording && (
                      <div className="rounded-xl bg-[#181C25] border border-rose-500/30 px-3.5 py-2.5 flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2.5">
                          <span className="w-2.5 h-2.5 rounded-full bg-rose-500 animate-pulse" />
                          <span className="text-sm font-medium text-[#F3F5F8] tabular-nums">
                            Recording {formatDuration(recordingSec)}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={cancelRecording}
                            className="min-h-[38px] px-3 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-xs font-medium text-[#D1D5DB]"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={stopAndSaveRecording}
                            className="min-h-[38px] px-3 rounded-lg bg-[#0099FF] hover:bg-[#19A5FF] text-xs font-semibold text-white flex items-center gap-1.5"
                          >
                            <Square className="w-3.5 h-3.5 fill-current" />
                            <span>Save Audio</span>
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="pt-1 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleAddTextMessage(rule.id)}
                        className="min-h-[40px] px-3 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] text-xs font-medium text-[#F3F5F8] flex items-center gap-1.5 transition-colors whitespace-nowrap"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Add Text</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          audioUploadTargetRuleRef.current = rule.id;
                          audioFileInputRef.current?.click();
                        }}
                        className="min-h-[40px] px-3 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] text-xs font-medium text-[#F3F5F8] flex items-center gap-1.5 transition-colors whitespace-nowrap"
                      >
                        <Upload className="w-3.5 h-3.5 text-[#0099FF]" />
                        <span>Upload Audio</span>
                      </button>

                      {!recordingRuleId && (
                        <button
                          type="button"
                          onClick={() => void startRecordingForRule(rule.id)}
                          className="min-h-[40px] px-3 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] text-xs font-medium text-[#F3F5F8] flex items-center gap-1.5 transition-colors whitespace-nowrap"
                        >
                          <Mic className="w-3.5 h-3.5 text-emerald-400" />
                          <span>Record Audio</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </section>
            );
          })}

          {draftConfig.rules.length > 0 && (
            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() => void persistConfig(draftConfig)}
                disabled={isSaving || loadState !== 'loaded'}
                className={`min-h-[44px] px-5 rounded-xl disabled:opacity-40 text-xs sm:text-sm font-semibold text-white flex items-center justify-center gap-2 transition-colors whitespace-nowrap ${
                  hasUnsavedChanges
                    ? 'bg-[#0099FF] hover:bg-[#19A5FF]'
                    : 'bg-emerald-600 hover:bg-emerald-500'
                }`}
              >
                <Check className="w-4 h-4" />
                <span>
                  {isSaving
                    ? 'Saving...'
                    : justSaved
                      ? 'Saved on Hosting'
                      : hasUnsavedChanges
                        ? 'Save Keyword Rules'
                        : 'Save Rules'}
                </span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
