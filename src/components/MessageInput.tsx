import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  Ban,
  Camera,
  CirclePlus,
  FileText,
  Image as ImageIcon,
  Mic,
  SendHorizontal,
  Smile,
  Trash2,
  X,
} from 'lucide-react';
import {AnimatePresence, motion} from 'motion/react';
import {saveAudioBlob} from '../services/mediaStorage';
import type {ChatAttachment, SendMessagePayload} from '../types/chat';
import {unlockNotificationAudio} from '../utils/liveNotifications';

interface MessageInputProps {
  onSend: (payload: SendMessagePayload) => Promise<boolean>;
  isSending: boolean;
  isBlocked?: boolean;
}

const EMOJI_LIST = [
  '😀', '😂', '🥹', '😍', '🥰', '😎', '🤔', '🙏',
  '👍', '👏', '🔥', '❤️', '✨', '🎉', '👌', '🤝',
  '😊', '😅', '😢', '😮', '💯', '✅', '💬', '📌',
];

function createAttachmentId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve) => {
    if (file.size > 1_500_000) {
      resolve(URL.createObjectURL(file));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        resolve(URL.createObjectURL(file));
      }
    };
    reader.onerror = () => resolve(URL.createObjectURL(file));
    reader.readAsDataURL(file);
  });
}

function formatTimer(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export const MessageInput: React.FC<MessageInputProps> = ({
  onSend,
  isSending,
  isBlocked = false,
}) => {
  const [value, setValue] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [showPlusMenu, setShowPlusMenu] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composerRef = useRef<HTMLElement | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordingStartRef = useRef<number>(0);
  const recordingTimerRef = useRef<number | null>(null);
  const shouldSendRecordingRef = useRef<boolean>(false);

  // Close popovers on outside tap
  useEffect(() => {
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        composerRef.current &&
        !composerRef.current.contains(event.target as Node)
      ) {
        setShowEmojiPicker(false);
        setShowPlusMenu(false);
      }
    };
    document.addEventListener('pointerdown', handleOutsideClick);
    return () => document.removeEventListener('pointerdown', handleOutsideClick);
  }, []);

  // Cleanup active recorder on unmount
  useEffect(() => {
    return () => {
      if (recordingTimerRef.current) {
        window.clearInterval(recordingTimerRef.current);
      }
      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  const resetTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
  }, []);

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setValue(e.target.value);
    const el = e.target;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  };

  const insertEmoji = (emoji: string) => {
    const el = textareaRef.current;
    if (!el) {
      setValue((prev) => prev + emoji);
      return;
    }
    const start = el.selectionStart ?? value.length;
    const end = el.selectionEnd ?? value.length;
    const next = value.slice(0, start) + emoji + value.slice(end);
    setValue(next);

    window.requestAnimationFrame(() => {
      el.focus();
      const cursor = start + emoji.length;
      el.setSelectionRange(cursor, cursor);
    });
  };

  const handleFilesSelected = async (
    filesList: FileList | null,
    forceKind?: 'image' | 'file',
  ) => {
    if (!filesList || filesList.length === 0) return;

    const nextItems: ChatAttachment[] = [];
    for (const file of Array.from(filesList)) {
      const isImage =
        forceKind === 'image' || file.type.startsWith('image/');
      const url = await readFileAsDataUrl(file);
      nextItems.push({
        id: createAttachmentId(),
        kind: isImage ? 'image' : 'file',
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        size: file.size,
        url,
      });
    }

    setAttachments((prev) => [...prev, ...nextItems]);
    setShowPlusMenu(false);
    setShowEmojiPicker(false);
    setNotice(null);
  };

  const removeAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((item) => item.id !== id));
  };

  const cleanupRecordingResources = useCallback(() => {
    if (recordingTimerRef.current) {
      window.clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    mediaStreamRef.current = null;
    mediaRecorderRef.current = null;
    setIsRecording(false);
    setRecordingSeconds(0);
  }, []);

  const startVoiceRecording = async () => {
    setNotice(null);
    setShowEmojiPicker(false);
    setShowPlusMenu(false);

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === 'undefined'
    ) {
      setNotice('Voice recording is not supported in this browser.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({audio: true});
      mediaStreamRef.current = stream;
      audioChunksRef.current = [];
      shouldSendRecordingRef.current = false;

      const recorder = new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      recorder.onstop = () => {
        const shouldSend = shouldSendRecordingRef.current;
        const elapsedSec = Math.max(
          1,
          Math.round((Date.now() - recordingStartRef.current) / 1000),
        );
        const mimeType = recorder.mimeType || 'audio/webm';
        const blob = new Blob(audioChunksRef.current, {type: mimeType});
        audioChunksRef.current = [];
        cleanupRecordingResources();

        if (shouldSend && blob.size > 0) {
          const storageId = `voice_${createAttachmentId()}`;
          void saveAudioBlob(storageId, blob).then((url) => {
            void onSend({
              audio: {
                url,
                mimeType,
                durationSec: elapsedSec,
                storageId,
              },
            });
          });
        }
      };

      recordingStartRef.current = Date.now();
      setRecordingSeconds(0);
      setIsRecording(true);
      recorder.start();

      recordingTimerRef.current = window.setInterval(() => {
        setRecordingSeconds((prev) => prev + 1);
      }, 1000);
    } catch {
      cleanupRecordingResources();
      setNotice('Microphone permission is required for voice messages.');
    }
  };

  const cancelVoiceRecording = () => {
    shouldSendRecordingRef.current = false;
    if (
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== 'inactive'
    ) {
      mediaRecorderRef.current.stop();
    } else {
      cleanupRecordingResources();
    }
  };

  const finishAndSendVoiceRecording = () => {
    unlockNotificationAudio();
    shouldSendRecordingRef.current = true;
    if (
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== 'inactive'
    ) {
      mediaRecorderRef.current.stop();
    } else {
      cleanupRecordingResources();
    }
  };

  const submitMessage = useCallback(async () => {
    unlockNotificationAudio();
    if (isRecording) {
      finishAndSendVoiceRecording();
      return;
    }

    const trimmed = value.trim();
    if ((!trimmed && attachments.length === 0) || isSending) return;

    const currentAttachments = attachments;
    setValue('');
    setAttachments([]);
    setShowEmojiPicker(false);
    setShowPlusMenu(false);
    resetTextareaHeight();

    const sent = await onSend({
      text: trimmed || undefined,
      attachments: currentAttachments.length > 0 ? currentAttachments : undefined,
    });

    if (!sent) {
      setValue(trimmed);
      setAttachments(currentAttachments);
    }

    textareaRef.current?.focus();
  }, [
    isRecording,
    value,
    attachments,
    isSending,
    onSend,
    resetTextareaHeight,
  ]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitMessage();
    }
  };

  useEffect(() => {
    if (!isBlocked) return;
    setShowEmojiPicker(false);
    setShowPlusMenu(false);
    shouldSendRecordingRef.current = false;
    if (
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== 'inactive'
    ) {
      mediaRecorderRef.current.stop();
    } else {
      cleanupRecordingResources();
    }
  }, [isBlocked, cleanupRecordingResources]);

  const hasContentToSend = value.trim().length > 0 || attachments.length > 0;
  const showSendButton = hasContentToSend || isRecording;

  if (isBlocked) {
    return (
      <footer
        ref={composerRef}
        className="shrink-0 z-20 relative bg-[#0B0D11]/95 backdrop-blur-md px-3 sm:px-5 pt-2 pb-[calc(4.25rem+env(safe-area-inset-bottom))]"
      >
        <div
          role="status"
          className="min-h-[46px] rounded-[24px] bg-rose-500/10 border border-rose-500/25 px-4 py-2.5 flex items-center justify-center gap-2 text-center"
        >
          <Ban className="w-4 h-4 text-rose-400 shrink-0" />
          <span className="text-xs sm:text-sm font-medium text-rose-200">
            You can no longer send messages in this conversation.
          </span>
        </div>
      </footer>
    );
  }

  return (
    <footer
      ref={composerRef}
      className="shrink-0 z-20 relative bg-[#0B0D11]/95 backdrop-blur-md px-3 sm:px-5 pt-2 pb-[calc(4.25rem+env(safe-area-inset-bottom))]"
    >
      {/* Hidden native pickers */}
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          void handleFilesSelected(e.target.files, 'image');
          e.target.value = '';
        }}
      />
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(e) => {
          void handleFilesSelected(e.target.files, 'image');
          e.target.value = '';
        }}
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          void handleFilesSelected(e.target.files);
          e.target.value = '';
        }}
      />

      {/* Emoji Picker Popover */}
      <AnimatePresence>
        {showEmojiPicker && (
          <motion.div
            initial={{opacity: 0, y: 8, scale: 0.97}}
            animate={{opacity: 1, y: 0, scale: 1}}
            exit={{opacity: 0, y: 6, scale: 0.97}}
            transition={{duration: 0.15, ease: [0.16, 1, 0.3, 1]}}
            className="absolute left-3 sm:left-5 bottom-[calc(100%+0.25rem)] z-30 w-[272px] rounded-2xl bg-[#1A1D24] border border-white/[0.1] shadow-2xl shadow-black/60 p-2.5"
          >
            <div className="grid grid-cols-6 gap-1">
              {EMOJI_LIST.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  onClick={() => insertEmoji(emoji)}
                  className="h-10 w-10 rounded-xl hover:bg-white/[0.08] active:scale-90 flex items-center justify-center text-xl transition-transform"
                >
                  {emoji}
                </button>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Plus Attachment Popover */}
      <AnimatePresence>
        {showPlusMenu && (
          <motion.div
            initial={{opacity: 0, y: 8, scale: 0.97}}
            animate={{opacity: 1, y: 0, scale: 1}}
            exit={{opacity: 0, y: 6, scale: 0.97}}
            transition={{duration: 0.15, ease: [0.16, 1, 0.3, 1]}}
            className="absolute right-14 sm:right-16 bottom-[calc(100%+0.25rem)] z-30 w-48 rounded-2xl bg-[#1A1D24] border border-white/[0.1] shadow-2xl shadow-black/60 p-1.5"
          >
            <button
              type="button"
              onClick={() => galleryInputRef.current?.click()}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-sm text-[#F3F5F8] hover:bg-white/[0.07] transition-colors"
            >
              <ImageIcon className="w-4 h-4 text-[#0099FF]" />
              <span>Photo & Gallery</span>
            </button>
            <button
              type="button"
              onClick={() => cameraInputRef.current?.click()}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-sm text-[#F3F5F8] hover:bg-white/[0.07] transition-colors"
            >
              <Camera className="w-4 h-4 text-emerald-400" />
              <span>Camera</span>
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-sm text-[#F3F5F8] hover:bg-white/[0.07] transition-colors"
            >
              <FileText className="w-4 h-4 text-amber-400" />
              <span>Document</span>
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Inline non-blocking notice */}
      {notice && (
        <div className="mb-2 flex items-center justify-between gap-2 rounded-xl bg-amber-500/12 border border-amber-500/25 px-3 py-1.5 text-xs text-amber-200">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Dismiss notice"
            className="p-1 hover:text-white"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Staged Attachment Preview Strip */}
      {attachments.length > 0 && (
        <div className="mb-2 flex items-center gap-2 overflow-x-auto pb-1">
          {attachments.map((att) => (
            <div
              key={att.id}
              className="relative shrink-0 rounded-xl bg-[#1F2229] border border-white/[0.09] overflow-hidden"
            >
              {att.kind === 'image' ? (
                <img
                  src={att.url}
                  alt={att.name}
                  className="w-16 h-16 object-cover block"
                />
              ) : (
                <div className="h-16 px-3 flex items-center gap-2 max-w-[160px]">
                  <FileText className="w-4 h-4 text-[#9CA3AF] shrink-0" />
                  <span className="text-xs text-[#F3F5F8] truncate">
                    {att.name}
                  </span>
                </div>
              )}
              <button
                type="button"
                onClick={() => removeAttachment(att.id)}
                aria-label={`Remove ${att.name}`}
                className="absolute top-1 right-1 w-5 h-5 rounded-full bg-black/75 text-white flex items-center justify-center hover:bg-black"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Screenshot-matched Pill Composer + Blue Circular Action Button */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submitMessage();
        }}
        className="flex items-end gap-2.5"
      >
        <div className="flex-1 min-w-0 min-h-[46px] rounded-[24px] bg-[#24272D] border border-white/[0.05] focus-within:border-white/[0.14] px-2 flex items-center gap-1 transition-colors">
          {isRecording ? (
            <div className="flex-1 flex items-center justify-between px-2 py-1.5">
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={cancelVoiceRecording}
                  aria-label="Cancel voice recording"
                  className="min-h-[38px] min-w-[38px] rounded-full flex items-center justify-center text-rose-400 hover:bg-white/[0.07] transition-colors"
                >
                  <Trash2 className="w-[18px] h-[18px]" />
                </button>
                <span className="w-2.5 h-2.5 rounded-full bg-rose-500 animate-pulse" />
                <span className="text-sm font-medium text-[#F3F5F8] tabular-nums">
                  {formatTimer(recordingSeconds)}
                </span>
              </div>
              <span className="text-xs text-[#9CA3AF] pr-2">
                Recording...
              </span>
            </div>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  setShowEmojiPicker((prev) => !prev);
                  setShowPlusMenu(false);
                }}
                aria-label="Insert emoji"
                className={`min-h-[40px] min-w-[40px] rounded-full flex items-center justify-center transition-colors shrink-0 ${
                  showEmojiPicker
                    ? 'text-[#F3F5F8] bg-white/[0.08]'
                    : 'text-[#9BA1AB] hover:text-[#F3F5F8]'
                }`}
              >
                <Smile className="w-[22px] h-[22px] stroke-[1.75]" />
              </button>

              <label htmlFor="chat-message-input" className="sr-only">
                Message
              </label>
              <textarea
                id="chat-message-input"
                ref={textareaRef}
                rows={1}
                value={value}
                onChange={handleInputChange}
                onKeyDown={handleKeyDown}
                placeholder="Message"
                enterKeyHint="send"
                autoComplete="off"
                className="flex-1 min-w-0 max-h-[120px] py-2.5 px-1 bg-transparent text-[15px] leading-[1.35] text-[#F3F5F8] placeholder:text-[#8C929D] resize-none focus:outline-none"
              />

              <button
                type="button"
                onClick={() => {
                  setShowEmojiPicker(false);
                  setShowPlusMenu(false);
                  galleryInputRef.current?.click();
                }}
                aria-label="Choose photo from gallery"
                className="min-h-[40px] min-w-[40px] rounded-full flex items-center justify-center text-[#9BA1AB] hover:text-[#F3F5F8] transition-colors shrink-0"
              >
                <ImageIcon className="w-[21px] h-[21px] stroke-[1.75]" />
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowPlusMenu((prev) => !prev);
                  setShowEmojiPicker(false);
                }}
                aria-label="More attachments"
                className={`min-h-[40px] min-w-[40px] rounded-full flex items-center justify-center transition-colors shrink-0 ${
                  showPlusMenu
                    ? 'text-[#F3F5F8] bg-white/[0.08]'
                    : 'text-[#9BA1AB] hover:text-[#F3F5F8]'
                }`}
              >
                <CirclePlus className="w-[21px] h-[21px] stroke-[1.75]" />
              </button>
            </>
          )}
        </div>

        {/* Bright blue circular action button: Mic when idle, Send when text/media/recording */}
        <button
          type={showSendButton ? 'submit' : 'button'}
          onClick={showSendButton ? undefined : () => void startVoiceRecording()}
          disabled={isSending}
          aria-label={showSendButton ? 'Send message' : 'Record voice message'}
          className="w-[46px] h-[46px] rounded-full bg-[#0099FF] hover:bg-[#19A5FF] active:scale-[0.94] text-white flex items-center justify-center shrink-0 shadow-md shadow-[#0099FF]/20 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0099FF]/70"
        >
          {showSendButton ? (
            <SendHorizontal className="w-5 h-5 stroke-[2.1] translate-x-[1px]" />
          ) : (
            <Mic className="w-5 h-5 stroke-[2.1]" />
          )}
        </button>
      </form>
    </footer>
  );
};
