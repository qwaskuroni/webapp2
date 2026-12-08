export type MessageSender = 'customer' | 'remote';

export type MessageStatus = 'sending' | 'sent' | 'delivered' | 'seen' | 'queued';

export interface ChatAttachment {
  id: string;
  kind: 'image' | 'file';
  name: string;
  mimeType: string;
  size: number;
  url: string;
}

export interface ChatAudio {
  url: string;
  mimeType: string;
  durationSec: number;
  storageId?: string;
  fileName?: string;
}

export type CodeApplicationStatus = 'none' | 'pending' | 'approved' | 'rejected';

export type CallLogType = 'video' | 'audio';
export type CallLogOutcome = 'completed' | 'missed' | 'cancelled';

export interface ChatMessage {
  id: string;
  text: string;
  sender: MessageSender;
  timestamp: number;
  status: MessageStatus;
  attachments?: ChatAttachment[];
  audio?: ChatAudio;
  messageKind?: 'standard' | 'codePrompt' | 'callLog';
  callType?: CallLogType;
  callDurationSec?: number;
  callOutcome?: CallLogOutcome;
}

export interface SendMessagePayload {
  text?: string;
  attachments?: ChatAttachment[];
  audio?: ChatAudio;
}

export interface WelcomeAudioData {
  storageId: string;
  fileName: string;
  mimeType: string;
  durationSec: number;
  url?: string;
}

export interface WelcomeMessageItem {
  id: string;
  type: 'text' | 'audio';
  text: string;
  audio?: WelcomeAudioData;
}

export interface WelcomeConfig {
  enabled: boolean;
  messages: WelcomeMessageItem[];
}

export interface KeywordReplyRule {
  id: string;
  enabled: boolean;
  title: string;
  keywords: string[];
  messages: WelcomeMessageItem[];
  updatedAt?: number;
}

export interface KeywordRepliesConfig {
  enabled: boolean;
  rules: KeywordReplyRule[];
  updatedAt?: number;
}

export interface AdminFcmStatus {
  configured: boolean;
  source: string;
  projectId: string;
  phpExtensions?: {
    openssl: boolean;
    curl: boolean;
  };
  nodeRuntime?: boolean;
  registeredDevicesCount: number;
  registeredAdminDevicesCount?: number;
  linkedConversationsCount: number;
}

export interface AdminApiKeyInfo {
  id: string;
  label: string;
  keyPrefix: string;
  createdAt: number;
  lastUsedAt?: number;
  createdByEmail: string;
}

export interface CreatedAdminApiKey {
  ok: boolean;
  rawKey: string;
  key: AdminApiKeyInfo;
}

export interface AdminApiKeysState {
  keys: AdminApiKeyInfo[];
  allowedOrigins: string[];
  serverOrigin: string;
}

export interface CustomCustomerCall {
  videoId: string;
  videoFileName: string;
  videoMimeType: string;
  durationMin: number;
  videoUrl?: string;
}

export interface ConversationSummary {
  sessionId: string;
  customerLabel: string;
  lastMessageText: string;
  lastSender: 'customer' | 'remote' | 'welcome';
  messageCount: number;
  unreadByAdmin: number;
  blocked?: boolean;
  blockedAt?: number;
  activeCallType?: CallLogType;
  activeCallPhase?: 'ringing' | 'connecting' | 'connected';
  activeCallStartedAt?: number;
  activeCallUpdatedAt?: number;
  welcomeSent: boolean;
  secondReplySent: boolean;
  thirdReplySent: boolean;
  fourthReplySent: boolean;
  welcomeCallUsed: boolean;
  codePromptSent: boolean;
  postCodeReplySent: boolean;
  submittedCode: string;
  codeStatus: CodeApplicationStatus;
  codeSubmittedAt?: number;
  customCallVideoId: string;
  customCallVideoFileName: string;
  customCallVideoMimeType: string;
  customCallDurationMin: number;
  customCallUsed: boolean;
  customCallApprovedAt?: number;
  lastCallType?: CallLogType;
  lastCallDurationSec?: number;
  lastCallOutcome?: CallLogOutcome;
  lastCallAt?: number;
  updatedAt: number;
}

export type UnsubscribeFn = () => void;

export type SequenceKey =
  | 'welcome'
  | 'secondReply'
  | 'thirdReply'
  | 'fourthReply'
  | 'afterCall'
  | 'repeatCall'
  | 'codePrompt'
  | 'postCodeReply';

export interface WelcomeCallConfig {
  enabled: boolean;
  videoId: string;
  videoFileName: string;
  videoMimeType: string;
  videoDurationSec: number;
  callDurationSec: number;
  ringDurationSec: number;
  videoUrl?: string;
  updatedAt?: number;
}

export interface VideoGalleryItem {
  videoId: string;
  title: string;
  fileName: string;
  mimeType: string;
  durationSec: number;
  sizeBytes: number;
  thumbnailDataUrl?: string;
  createdAt: number;
  updatedAt: number;
}

export type PwaInstallPlatform =
  | 'android-chrome'
  | 'ios-safari'
  | 'ios-other'
  | 'other';

export type PwaInstallSource = 'appinstalled' | 'standalone-launch';

export interface PwaInstallRecord {
  installId: string;
  platform: PwaInstallPlatform;
  source: PwaInstallSource;
  createdAt: number;
  updatedAt: number;
}

export interface BrandProfile {
  displayName: string;
  appName: string;
  logoDataUrl: string;
  appIconDataUrl: string;
  updatedAt?: number;
}

export interface AndroidApkConfig {
  available: boolean;
  enabled: boolean;
  fileId: string;
  fileName: string;
  appName: string;
  version: string;
  releaseNote: string;
  sizeBytes: number;
  downloadCount: number;
  uploadedAt: number;
  updatedAt: number;
  downloadUrl: string;
}

export interface HostingStorageStats {
  backend: string;
  runtime: string;
  retention: string;
  autoDelete24h: boolean;
  conversationsCount: number;
  messagesCount: number;
  mediaFilesCount: number;
  totalMediaBytes: number;
  totalDataBytes: number;
  galleryCount: number;
  installsCount: number;
}

/**
 * Clean messaging service contract backed by self-hosted server storage.
 */
export interface MessagingService {
  getCustomerSessionId(): string;
  getMessages(): Promise<ChatMessage[]>;
  sendMessage(payload: string | SendMessagePayload): Promise<ChatMessage>;
  subscribe(listener: (messages: ChatMessage[]) => void): UnsubscribeFn;
  subscribeTyping?(listener: (isTyping: boolean) => void): UnsubscribeFn;
  subscribeCustomerConversation(
    listener: (conversation: ConversationSummary | null) => void,
  ): UnsubscribeFn;
  submitCustomerCode(code: string): Promise<void>;
  getActiveCustomCall(): Promise<CustomCustomerCall | null>;
  markCustomCallUsed(): Promise<void>;
  approveCustomerCustomCall(
    sessionId: string,
    config: CustomCustomerCall,
  ): Promise<void>;
  revokeCustomerCustomCall(sessionId: string): Promise<void>;
  rejectCustomerCode(sessionId: string): Promise<void>;
  logCustomerCall(
    callType: CallLogType,
    durationSec: number,
    outcome: CallLogOutcome,
  ): Promise<void>;
  getSequenceConfig(
    key: SequenceKey,
    resolveAudioUrls?: boolean,
    forceRefresh?: boolean,
  ): Promise<WelcomeConfig>;
  saveSequenceConfig(
    key: SequenceKey,
    config: WelcomeConfig,
  ): Promise<WelcomeConfig>;
  getWelcomeConfig(): Promise<WelcomeConfig>;
  saveWelcomeConfig(config: WelcomeConfig): Promise<WelcomeConfig>;
  getSecondReplyConfig(): Promise<WelcomeConfig>;
  saveSecondReplyConfig(config: WelcomeConfig): Promise<WelcomeConfig>;
  getThirdReplyConfig(): Promise<WelcomeConfig>;
  saveThirdReplyConfig(config: WelcomeConfig): Promise<WelcomeConfig>;
  getFourthReplyConfig(): Promise<WelcomeConfig>;
  saveFourthReplyConfig(config: WelcomeConfig): Promise<WelcomeConfig>;
  getWelcomeCallConfig(): Promise<WelcomeCallConfig>;
  saveWelcomeCallConfig(
    config: WelcomeCallConfig,
  ): Promise<WelcomeCallConfig>;
  subscribeWelcomeCallConfig(
    listener: (config: WelcomeCallConfig) => void,
  ): UnsubscribeFn;
  hasCompletedFourReplies(): Promise<boolean>;
  hasUsedWelcomeCall(): Promise<boolean>;
  markWelcomeCallUsed(): Promise<void>;
  triggerCallFollowUp(kind: 'afterCall' | 'repeatCall'): Promise<void>;
  subscribeBrandProfile(
    listener: (profile: BrandProfile) => void,
  ): UnsubscribeFn;
  saveBrandProfile(profile: BrandProfile): Promise<BrandProfile>;
  getPublicApkInfo(): Promise<AndroidApkConfig>;
  subscribeAndroidApkInfo(
    listener: (info: AndroidApkConfig) => void,
  ): UnsubscribeFn;
  getAdminApkConfig(): Promise<AndroidApkConfig>;
  saveAdminApkConfig(input: {
    enabled: boolean;
    fileId: string;
    fileName: string;
    appName: string;
    version: string;
    releaseNote: string;
    sizeBytes: number;
  }): Promise<AndroidApkConfig>;
  deleteAdminApk(): Promise<void>;
  recordPwaInstall(
    platform: PwaInstallPlatform,
    source: PwaInstallSource,
  ): Promise<void>;
  subscribePwaInstalls(
    listener: (installs: PwaInstallRecord[]) => void,
    onError?: (error: Error) => void,
  ): UnsubscribeFn;
  subscribeConversations(
    listener: (conversations: ConversationSummary[]) => void,
    onError?: (error: Error) => void,
  ): UnsubscribeFn;
  subscribeConversationMessages(
    sessionId: string,
    listener: (messages: ChatMessage[]) => void,
  ): UnsubscribeFn;
  sendAdminReply(sessionId: string, text: string): Promise<void>;
  sendAdminAudioReply(
    sessionId: string,
    audio: {
      storageId: string;
      mimeType: string;
      durationSec: number;
      fileName?: string;
    },
  ): Promise<void>;
  markConversationRead(sessionId: string): Promise<void>;
  setConversationBlocked(sessionId: string, blocked: boolean): Promise<void>;
  updateCustomerActiveCallStatus(input: {
    active: boolean;
    callType?: CallLogType;
    phase?: 'ringing' | 'connecting' | 'connected';
  }): Promise<void>;
  signalCallEndedBeacon(): void;
  clearConversation(sessionId: string): Promise<void>;
  purgeExpiredConversationsAllServers(options?: {
    force?: boolean;
    authTokensByProject?: Record<string, string>;
  }): Promise<ServerCleanupReport>;
  getVideoGallery(forceRefresh?: boolean): Promise<{
    items: VideoGalleryItem[];
    rulesWarning: string | null;
  }>;
  saveVideoGalleryItem(
    item: Omit<VideoGalleryItem, 'createdAt' | 'updatedAt'>,
  ): Promise<{item: VideoGalleryItem; rulesWarning: string | null}>;
  renameVideoGalleryItem(videoId: string, title: string): Promise<void>;
  deleteVideoGalleryItem(videoId: string): Promise<void>;
  getHostingStorageStats(): Promise<HostingStorageStats>;
  getKeywordRepliesConfig(
    resolveAudioUrls?: boolean,
    forceRefresh?: boolean,
  ): Promise<KeywordRepliesConfig>;
  saveKeywordRepliesConfig(
    config: KeywordRepliesConfig,
  ): Promise<KeywordRepliesConfig>;
  getAdminFcmStatus(): Promise<AdminFcmStatus>;
  getAdminApiKeys(): Promise<AdminApiKeysState>;
  createAdminApiKey(label: string): Promise<CreatedAdminApiKey>;
  revokeAdminApiKey(keyId: string): Promise<void>;
  updateAdminCorsOrigins(allowedOrigins: string[]): Promise<string[]>;
  verifyAdminSession(): Promise<AdminSessionVerification>;
  updateAuthorizedAdminEmails(adminEmails: string[]): Promise<string[]>;
}

export interface AdminSessionVerification {
  ok: boolean;
  email: string;
  adminEmails: string[];
  projectId: string;
}

export interface ServerCleanupResult {
  projectId: string;
  label: string;
  deletedConversations: number;
  deletedMessages: number;
  status: 'cleaned' | 'skipped_recent' | 'auth_needed' | 'error';
  error?: string;
}

export interface ServerCleanupReport {
  ranAt: number;
  results: ServerCleanupResult[];
  totalDeletedConversations: number;
  totalDeletedMessages: number;
}
