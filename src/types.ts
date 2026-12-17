export type Intent = "plan" | "architecture" | "review" | "qa" | "light_edit" | "image";
export type Mode = "chat" | "task";
export type ThinkingLevel = "default" | "low" | "medium" | "high";
export type UploadStrategy = "auto" | "attach" | "bundle";
export type OutputLanguage = "zh" | "en" | "auto";
export type JobStatus =
  | "queued"
  | "running"
  | "pending"
  | "done"
  | "attention"
  | "failed"
  | "canceled"
  | "incomplete";

export type ErrorCode =
  | "CDP_UNREACHABLE"
  | "CHROME_NOT_FOUND"
  | "LOGIN_REQUIRED"
  | "HUMAN_VERIFICATION_REQUIRED"
  | "MODE_GUARD_BLOCKED"
  | "TASK_MODE_DISABLED"
  | "MODE_VERIFICATION_FAILED"
  | "COMPOSER_BUSY"
  | "SEND_FAILED"
  | "UPLOAD_FAILED"
  | "SENSITIVE_FILE_BLOCKED"
  | "PATH_OUT_OF_BOUNDS"
  | "FILES_TOO_LARGE"
  | "INVALID_INPUT"
  | "QUEUE_FULL"
  | "RATE_LIMITED_LOCAL"
  | "RATE_LIMITED_REMOTE"
  | "GENERATION_ERROR"
  | "EXTRACTION_FAILED"
  | "JOB_NOT_FOUND"
  | "MODEL_SWITCH_FAILED";

export interface JobError {
  code: ErrorCode;
  message: string;
  hint?: string;
  artifacts?: string[];
}

export class McpToolError extends Error {
  readonly code: ErrorCode;
  readonly hint?: string;
  readonly artifacts?: string[];
  readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    options?: {
      hint?: string;
      artifacts?: string[];
      details?: Record<string, unknown>;
    }
  ) {
    super(message);
    this.name = "McpToolError";
    this.code = code;
    this.hint = options?.hint;
    this.artifacts = options?.artifacts;
    this.details = options?.details;
  }
}

export function isMcpToolError(err: unknown): err is McpToolError {
  return err instanceof McpToolError;
}

export function toJobError(err: unknown, fallbackCode: ErrorCode = "GENERATION_ERROR"): JobError {
  if (isMcpToolError(err)) {
    return {
      code: err.code,
      message: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
      ...(err.artifacts?.length ? { artifacts: err.artifacts } : {}),
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    code: fallbackCode,
    message,
  };
}

export interface LimitsConfig {
  maxQueueSize: number;
  maxNativeFiles: number;
  maxTotalFiles: number;
  maxSingleTextFileBytes: number;
  maxTotalBytes: number;
  maxBundleBytes: number;
  defaultWaitSeconds: number;
  responseTimeoutSeconds: number;
  stableSeconds: number;
  sendConfirmSeconds: number;
  minIntervalSeconds: number;
  maxJobsPerHour: number;
  maxRetainedRuns?: number;
  maxInlineResponseBytes?: number;
}

export interface UploadConfig {
  nativeMediaExtensions: string[];
  nativeFriendlyTextExtensions: string[];
  skipDirectories: string[];
  extraSensitivePatterns: string[];
}

export interface SelectorsConfig {
  authUrlPatterns: string[];
  loginButtonTexts: string[];
  captchaIndicators: string[];
  captchaTextPatterns: string[];
  errorBannerPatterns: string[];
  rateLimitBannerPatterns: string[];
  composer: string[];
  sendButton: string[];
  stopButton: string[];
  newChatButton: string[];
  toolsButton: string[];
  chatModeLabels?: string[];
  taskModeLabels: string[];
  chatForbiddenActiveLabels: string[];
  activeChipSelectors: string[];
  modelPickerButton: string[];
  modelMenuItemSelectors?: string[];
  thinkingMenuTriggerLabels?: string[];
  thinkingLowLabels?: string[];
  thinkingMediumLabels?: string[];
  thinkingHighLabels?: string[];
  uploadTrigger: string[];
  uploadMenuItemLabels: string[];
  fileInput: string[];
  attachmentChip: string[];
  responseContainer: string[];
  thinkingSelectors: string[];
  streamingIndicators: string[];
  imageToolLabels?: string[];
  imageActiveChipLabels?: string[];
  generatedImageContainer?: string[];
  generatedImageElement?: string[];
  imageOverflowButton?: string[];
  imageDownloadButton?: string[];
  imageDownloadMenuLabels?: string[];
}

export interface ConfigLayerInfo {
  name: "builtin" | "user" | "explicit" | "env";
  path?: string;
  loaded: boolean;
  keys?: string[];
}

export interface ConfigProvenanceEntry {
  key: string;
  value: unknown;
  source: "builtin" | "user" | "explicit" | "env";
  path?: string;
}

export interface AppConfig {
  cdpUrl: string;
  baseUrl: string;
  allowTaskMode: boolean;
  defaultModel?: string;
  defaultThinkingLevel?: ThinkingLevel;
  homeDir: string;
  chromeProfileDir: string;
  allowedRoots: string[];
  configSource: string;
  configLayers?: ConfigLayerInfo[];
  configProvenance?: ConfigProvenanceEntry[];
  limits: LimitsConfig;
  upload: UploadConfig;
  selectors: SelectorsConfig;
}

export interface FileManifestEntry {
  path: string;
  absolute_path: string;
  bytes: number;
  lines?: number;
  sha256: string;
  delivery: "native" | "bundled";
  truncated?: boolean;
}

export interface SkippedFileEntry {
  path: string;
  reason: string;
}

export interface UploadSummary {
  strategy_used: "none" | "attach" | "bundle" | "mixed";
  attached_paths: string[];
  source_file_count: number;
  total_bytes: number;
  deduplicated_count: number;
}

export interface PreparedUpload {
  files: FileManifestEntry[];
  skipped_files: SkippedFileEntry[];
  saved_images?: SavedImageEntry[];
  warnings: string[];
  upload_summary: UploadSummary;
  attached_paths: string[];
}

export interface SavedImageEntry {
  path: string;
  filename: string;
  bytes: number;
  source: "download" | "element_screenshot";
}

export interface StagedUploadEntry {
  filename: string;
  staged_path: string;
  source_path: string;
  bytes: number;
}

export interface PrepareContextResult {
  ok: true;
  prep_id: string;
  artifact_dir: string;
  intent: Intent;
  mode_recommended: Mode;
  model_recommended?: string;
  thinking_level_recommended?: ThinkingLevel;
  recommended_track: "built_in_browser" | "cdp";
  inlined_text: boolean;
  inlined_text_bytes?: number;
  requires_cdp_upload: boolean;
  final_prompt: string;
  prompt_file: string;
  staged_uploads: StagedUploadEntry[];
  upload_summary: UploadSummary;
  files: FileManifestEntry[];
  skipped_files: SkippedFileEntry[];
  warnings: string[];
  built_in_browser_guide: string[];
}

export interface SendInput {
  prompt: string;
  intent: Intent;
  mode?: Mode;
  task_reason?: string;
  diff?: string;
  files?: string[];
  directories?: string[];
  base_dir?: string;
  upload_strategy: UploadStrategy;
  include_line_numbers?: boolean;
  truncate_large_files: boolean;
  raw_prompt: boolean;
  language: OutputLanguage;
  conversation_url?: string;
  continue_job_id?: string;
  continue_last?: boolean;
  reuse_current: boolean;
  force: boolean;
  model?: string;
  thinking_level?: ThinkingLevel | "低" | "中" | "高";
  include_changed_files?: boolean;
  include_git_diff?: boolean;
  git_base?: string;
  image_output_dir?: string;
  include_thinking: boolean;
  wait_seconds?: number;
}

export type JobPhase =
  | "queued"
  | "connecting"
  | "verifying_mode"
  | "uploading"
  | "submitting"
  | "streaming"
  | "extracting"
  | "done"
  | "attention"
  | "failed"
  | "canceled"
  | "incomplete";

export interface JobActivityItem {
  step: string;
  status: "running" | "done" | "error";
  started_at: string;
  updated_at: string;
  detail?: string;
}

export interface JobLatestText {
  text: string;
  truncated: boolean;
  updated_at: string;
  incomplete: boolean;
  total_chars: number;
}

export interface JobProgressSnapshot {
  job_id: string;
  phase: JobPhase;
  elapsed_ms: number;
  last_event_at: string | null;
  recent_activities: JobActivityItem[];
  latest_text: JobLatestText | null;
  warnings: string[];
  truncated?: boolean;
}

export type RecoveryAction =
  | "poll_result"
  | "inspect_partial_or_retry"
  | "user_login"
  | "user_human_verification"
  | "open_browser"
  | "wait_and_retry"
  | "inspect_ui"
  | "fix_input";

export interface JobRecoveryHint {
  action_required: RecoveryAction;
  requires_user_action: boolean;
  suggested_wait_seconds?: number;
  next_tool: string;
  note: string;
}

export interface JobResult {
  status: JobStatus;
  job_id: string;
  artifact_dir: string;
  conversation_url?: string;
  intent: Intent;
  mode_requested: Mode;
  mode_verified?: Mode;
  task_reason?: string;
  model_label?: string;
  thinking_level_requested?: ThinkingLevel;
  thinking_level_verified?: string;
  needs_user_action?: "login_required" | "human_verification_required";
  upload_summary?: UploadSummary;
  files: FileManifestEntry[];
  skipped_files: SkippedFileEntry[];
  response_markdown?: string;
  response_file?: string;
  response_truncated?: boolean;
  saved_images?: SavedImageEntry[];
  progress?: JobProgressSnapshot;
  recovery?: JobRecoveryHint;
  warnings: string[];
  timing: {
    queued_ms: number;
    run_ms: number;
  };
  error?: JobError;
}

export interface JobStatusSentinel {
  status: "done" | "attention" | "failed" | "canceled" | "incomplete";
  finished_at: string;
  conversation_url?: string;
  mode_verified?: Mode;
  model_label?: string;
  thinking_level_requested?: ThinkingLevel;
  thinking_level_verified?: string;
  saved_images?: SavedImageEntry[];
  warnings?: string[];
  error?: JobError;
}

export interface JobMeta {
  job_id: string;
  status: JobStatus;
  artifact_dir: string;
  conversation_url?: string;
  intent: Intent;
  mode_requested: Mode;
  mode_verified?: Mode;
  task_reason?: string;
  model_label?: string;
  thinking_level_requested?: ThinkingLevel;
  thinking_level_verified?: string;
  upload_summary: UploadSummary;
  files: FileManifestEntry[];
  skipped_files: SkippedFileEntry[];
  saved_images?: SavedImageEntry[];
  warnings: string[];
  include_thinking: boolean;
  created_at: string;
  updated_at: string;
  started_at?: string;
  finished_at?: string;
  timing: {
    queued_ms: number;
    run_ms: number;
  };
  error?: JobError;
}

export interface JobSummary {
  job_id: string;
  status: JobStatus;
  intent: Intent;
  mode_requested: Mode;
  mode_verified?: Mode;
  conversation_url?: string;
  created_at: string;
  updated_at: string;
  finished_at?: string;
  error_code?: string;
}

export interface StatusReport {
  ok: boolean;
  cdp_url: string;
  cdp_reachable: boolean;
  browser?: string;
  gemini_tab_found: boolean;
  window_or_page_ready: boolean;
  logged_in: boolean;
  needs_user_action?: "login_required" | "human_verification_required";
  url?: string;
  observed_mode?: Mode | "unknown";
  observed_active_chips: string[];
  model_label?: string;
  default_model?: string;
  default_thinking_level?: ThinkingLevel;
  allow_task_mode: boolean;
  config_source: string;
  home_dir: string;
  active_job_id?: string | null;
  queued_job_ids?: string[];
  recent_jobs?: JobSummary[];
  config_layers?: ConfigLayerInfo[];
  config_provenance?: ConfigProvenanceEntry[];
  message?: string;
}

export interface InspectReport {
  ok: boolean;
  probe_dir: string;
  url: string;
  title: string;
  logged_in: boolean;
  needs_user_action?: "login_required" | "human_verification_required";
  observed_active_chips: string[];
  model_label?: string;
  selector_hits: Record<string, Record<string, number>>;
  visible_buttons: Array<{
    text: string;
    ariaLabel: string;
    ariaPressed: string;
    ariaChecked: string;
    dataTestId: string;
    tag: string;
  }>;
  screenshot_path?: string;
  dump_path: string;
}

export interface Logger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}
