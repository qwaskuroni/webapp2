import React, {useEffect, useRef, useState} from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  FileAudio,
  Mic,
  Pause,
  Play,
  Plus,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import {
  deleteAudioBlob,
  probeAudioDuration,
  saveAudioBlob,
} from '../services/mediaStorage';
import type {WelcomeConfig, WelcomeMessageItem} from '../types/chat';

interface AutoReplySetupCardProps {
  title: string;
  subtitle: string;
  config: WelcomeConfig;
  storagePrefix: string;
  loadState?: 'loading' | 'loaded' | 'error';
  onSave: (next: WelcomeConfig) => Promise<WelcomeConfig>;
}

function formatDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function createItemId(prefix: string): string {
  const raw =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return `${prefix}_${raw.replace(/[^a-zA-Z0-9_-]/g, '')}`;
}

const AdminAudioPreview: React.FC<{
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
        onClick={togglePlay}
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
          {formatDuration(durationSec)} · Audio recording
        </p>
      </div>
    </div>
  );
};

export const AutoReplySetupCard: React.FC<AutoReplySetupCardProps> = ({
  title,
  subtitle,
  config,
  storagePrefix,
  loadState = 'loaded',
  onSave,
}) => {
  const [draftConfig, setDraftConfig] = useState<WelcomeConfig>(config);
  const [hasUnsavedText, setHasUnsavedText] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [audioError, setAudioError] = useState<string | null>(null);

  const [isRecording, setIsRecording] = useState(false);
  const [recordingSec, setRecordingSec] = useState(0);

  const audioFileInputRef = useRef<HTMLInputElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recordStartRef = useRef<number>(0);
  const recordTimerRef = useRef<number | null>(null);
  const saveOnStopRef = useRef<boolean>(false);

  const draftConfigRef = useRef<WelcomeConfig>(config);

  useEffect(() => {
    draftConfigRef.current = draftConfig;
  }, [draftConfig]);

  useEffect(() => {
    setDraftConfig(config);
    draftConfigRef.current = config;
    setHasUnsavedText(false);
  }, [config]);

  useEffect(() => {
    return () => {
      if (recordTimerRef.current) {
        window.clearInterval(recordTimerRef.current);
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  const persistConfig = async (next: WelcomeConfig) => {
    if (loadState !== 'loaded') return;
    setDraftConfig(next);
    setIsSaving(true);
    setAudioError(null);
    try {
      const saved = await onSave(next);
      setDraftConfig(saved);
      setHasUnsavedText(false);
      setJustSaved(true);
      window.setTimeout(() => setJustSaved(false), 1800);
    } catch (err) {
      setAudioError(
        err instanceof Error ? err.message : 'Failed to save to Hosting server.',
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggle = () => {
    if (loadState !== 'loaded') return;
    void persistConfig({
      ...draftConfig,
      enabled: !draftConfig.enabled,
    });
  };

  const handleAddText = () => {
    const nextItem: WelcomeMessageItem = {
      id: createItemId(storagePrefix),
      type: 'text',
      text: '',
    };
    setDraftConfig((prev) => ({
      ...prev,
      messages: [...prev.messages, nextItem],
    }));
    setHasUnsavedText(true);
  };

  const handleAudioFilesSelected = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setAudioError(null);

    const addedItems: WelcomeMessageItem[] = [];
    for (const file of Array.from(files)) {
      if (!file.type.startsWith('audio/')) {
        setAudioError('Please select a valid audio file (MP3, WAV, M4A, OGG).');
        continue;
      }
      const storageId = createItemId(`${storagePrefix}_aud`);
      const url = await saveAudioBlob(storageId, file);
      const durationSec = await probeAudioDuration(url);

      addedItems.push({
        id: createItemId(storagePrefix),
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
      await persistConfig({
        ...draftConfig,
        messages: [...draftConfig.messages, ...addedItems],
      });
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
    setIsRecording(false);
    setRecordingSec(0);
  };

  const startRecording = async () => {
    setAudioError(null);
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      setAudioError('Voice recording is not supported in this browser.');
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
          const storageId = createItemId(`${storagePrefix}_rec`);
          void saveAudioBlob(storageId, blob).then((url) => {
            const newItem: WelcomeMessageItem = {
              id: createItemId(storagePrefix),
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
              messages: [...latest.messages, newItem],
            });
          });
        }
      };

      recordStartRef.current = Date.now();
      setRecordingSec(0);
      setIsRecording(true);
      recorder.start();

      recordTimerRef.current = window.setInterval(() => {
        setRecordingSec((prev) => prev + 1);
      }, 1000);
    } catch {
      cleanupRecording();
      setAudioError('Microphone permission is required to record audio.');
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

  const handleUpdateText = (id: string, text: string) => {
    setDraftConfig((prev) => ({
      ...prev,
      messages: prev.messages.map((item) =>
        item.id === id ? {...item, text} : item,
      ),
    }));
    setHasUnsavedText(true);
  };

  const handleRemove = (itemToRemove: WelcomeMessageItem) => {
    if (itemToRemove.type === 'audio' && itemToRemove.audio?.storageId) {
      void deleteAudioBlob(itemToRemove.audio.storageId);
    }
    void persistConfig({
      ...draftConfig,
      messages: draftConfig.messages.filter(
        (item) => item.id !== itemToRemove.id,
      ),
    });
  };

  const handleMove = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= draftConfig.messages.length) return;
    const copy = [...draftConfig.messages];
    const [moved] = copy.splice(index, 1);
    copy.splice(target, 0, moved);
    void persistConfig({
      ...draftConfig,
      messages: copy,
    });
  };

  const activeCount = draftConfig.messages.filter((item) =>
    item.type === 'audio'
      ? Boolean(item.audio?.storageId)
      : item.text.trim().length > 0,
  ).length;

  return (
    <div>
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

      <div className="px-4 py-3.5 border-b border-white/[0.08] flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-[#F3F5F8]">{title}</h3>
          <p className="mt-0.5 text-xs text-[#9CA3AF]">
            <span className="tabular-nums">{activeCount}</span> saved on
            Hosting · {subtitle}
          </p>
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={draftConfig.enabled}
          aria-label={`Enable ${title}`}
          onClick={handleToggle}
          className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/70 ${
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

      <div className="p-4 space-y-3">
        {audioError && (
          <div className="rounded-xl bg-amber-500/12 border border-amber-500/25 px-3 py-2 text-xs text-amber-200">
            {audioError}
          </div>
        )}

        {loadState === 'loading' ? (
          <p className="text-sm text-[#9CA3AF] py-3 text-center">
            Loading saved items from Hosting...
          </p>
        ) : loadState === 'error' ? (
          <p className="text-sm text-rose-300 py-3 text-center">
            Could not load saved items from Hosting. Check the error banner
            above and tap Retry before editing.
          </p>
        ) : draftConfig.messages.length === 0 ? (
          <p className="text-sm text-[#9CA3AF] py-3 text-center">
            No text or audio saved yet. Add 1, 2, 3, 4 or more text messages or
            voice recordings below.
          </p>
        ) : (
          <div className="space-y-3">
            {draftConfig.messages.map((item, index) => (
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
                        ? `Audio ${index + 1}`
                        : `Message ${index + 1}`}
                    </span>
                  </span>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => handleMove(index, -1)}
                      disabled={index === 0}
                      aria-label={`Move item ${index + 1} up`}
                      className="min-h-[36px] min-w-[36px] rounded-lg flex items-center justify-center text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.06] disabled:opacity-30 disabled:pointer-events-none transition-colors"
                    >
                      <ArrowUp className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleMove(index, 1)}
                      disabled={index === draftConfig.messages.length - 1}
                      aria-label={`Move item ${index + 1} down`}
                      className="min-h-[36px] min-w-[36px] rounded-lg flex items-center justify-center text-[#9CA3AF] hover:text-[#F3F5F8] hover:bg-white/[0.06] disabled:opacity-30 disabled:pointer-events-none transition-colors"
                    >
                      <ArrowDown className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRemove(item)}
                      aria-label={`Delete item ${index + 1}`}
                      className="min-h-[36px] min-w-[36px] rounded-lg flex items-center justify-center text-[#9CA3AF] hover:text-rose-400 hover:bg-white/[0.06] transition-colors"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {item.type === 'audio' && item.audio ? (
                  <AdminAudioPreview
                    url={item.audio.url}
                    fileName={item.audio.fileName}
                    durationSec={item.audio.durationSec}
                  />
                ) : (
                  <>
                    <label
                      htmlFor={`seq-msg-${item.id}`}
                      className="sr-only"
                    >
                      Message {index + 1}
                    </label>
                    <textarea
                      id={`seq-msg-${item.id}`}
                      rows={2}
                      value={item.text}
                      onChange={(e) =>
                        handleUpdateText(item.id, e.target.value)
                      }
                      placeholder={`Write message #${index + 1}...`}
                      className="w-full rounded-xl bg-[#11141B] border border-white/[0.08] px-3 py-2 text-sm text-[#F3F5F8] placeholder:text-[#6B7280] focus:outline-none focus:border-emerald-500/50 resize-y"
                    />
                  </>
                )}
              </div>
            ))}
          </div>
        )}

        {isRecording && (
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

        <div className="pt-1 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleAddText}
              disabled={loadState !== 'loaded'}
              className="min-h-[44px] px-3.5 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] disabled:opacity-40 disabled:pointer-events-none text-xs sm:text-sm font-medium text-[#F3F5F8] flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-4 h-4" />
              <span>Add Text</span>
            </button>

            <button
              type="button"
              onClick={() => audioFileInputRef.current?.click()}
              disabled={loadState !== 'loaded'}
              className="min-h-[44px] px-3.5 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] disabled:opacity-40 disabled:pointer-events-none text-xs sm:text-sm font-medium text-[#F3F5F8] flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-4 h-4 text-[#0099FF]" />
              <span>Upload Audio</span>
            </button>

            {!isRecording && (
              <button
                type="button"
                onClick={() => void startRecording()}
                disabled={loadState !== 'loaded'}
                className="min-h-[44px] px-3.5 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] disabled:opacity-40 disabled:pointer-events-none text-xs sm:text-sm font-medium text-[#F3F5F8] flex items-center gap-1.5 transition-colors whitespace-nowrap shrink-0"
              >
                <Mic className="w-4 h-4 text-emerald-400" />
                <span>Record Audio</span>
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => void persistConfig(draftConfig)}
            disabled={isSaving || loadState !== 'loaded'}
            className={`min-h-[44px] px-4 rounded-xl disabled:opacity-40 disabled:pointer-events-none text-xs sm:text-sm font-semibold text-white flex items-center gap-2 transition-colors whitespace-nowrap shrink-0 ${
              hasUnsavedText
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
                  : hasUnsavedText
                    ? 'Save Changes'
                    : 'Save Setup'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
