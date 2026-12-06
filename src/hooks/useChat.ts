import {useCallback, useEffect, useState} from 'react';
import {getMessagingService} from '../services/messagingService';
import type {
  ChatMessage,
  ConversationSummary,
  SendMessagePayload,
} from '../types/chat';

export function useChat() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [conversation, setConversation] =
    useState<ConversationSummary | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSending, setIsSending] = useState<boolean>(false);
  const [isRemoteTyping, setIsRemoteTyping] = useState<boolean>(false);

  useEffect(() => {
    const service = getMessagingService();
    let active = true;

    const unsubscribe = service.subscribe((updated) => {
      if (active) {
        setMessages(updated);
        setIsLoading(false);
      }
    });

    const unsubscribeConv = service.subscribeCustomerConversation((conv) => {
      if (active) {
        setConversation(conv);
      }
    });

    const unsubscribeTyping = service.subscribeTyping
      ? service.subscribeTyping((typing) => {
          if (active) {
            setIsRemoteTyping(typing);
          }
        })
      : () => {};

    return () => {
      active = false;
      unsubscribe();
      unsubscribeConv();
      unsubscribeTyping();
    };
  }, []);

  const sendMessage = useCallback(
    async (payload: string | SendMessagePayload): Promise<boolean> => {
      if (conversation?.blocked) return false;

      const normalized: SendMessagePayload =
        typeof payload === 'string' ? {text: payload} : payload;

      const hasText = Boolean(normalized.text?.trim());
      const hasAttachments = Boolean(normalized.attachments?.length);
      const hasAudio = Boolean(normalized.audio);

      if (!hasText && !hasAttachments && !hasAudio) return false;

      setIsSending(true);
      try {
        const service = getMessagingService();
        await service.sendMessage(normalized);
        return true;
      } catch {
        return false;
      } finally {
        setIsSending(false);
      }
    },
    [conversation?.blocked],
  );

  const submitCode = useCallback(async (code: string): Promise<void> => {
    const service = getMessagingService();
    await service.submitCustomerCode(code);
  }, []);

  return {
    messages,
    conversation,
    isLoading,
    isSending,
    isRemoteTyping,
    sendMessage,
    submitCode,
  };
}
