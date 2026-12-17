import { InspectReport, Intent, JobError, JobPhase, Mode, SavedImageEntry, StatusReport, ThinkingLevel } from "./types.js";

export type DriverProgressEvent =
  | { kind: "phase"; phase: JobPhase; detail?: string }
  | { kind: "text"; markdown: string; incomplete?: boolean }
  | { kind: "warning"; message: string };

export interface ExecuteSendRequest {
  jobId: string;
  artifactDir: string;
  intent: Intent;
  finalPrompt: string;
  mode: Mode;
  attachedPaths: string[];
  conversationUrl?: string;
  reuseCurrent: boolean;
  force: boolean;
  model?: string;
  modelExplicit?: boolean;
  thinkingLevel?: ThinkingLevel;
  thinkingLevelExplicit?: boolean;
  imageOutputDir?: string;
  includeThinking: boolean;
}

export interface ExecuteSendHooks {
  isCanceled: () => boolean;
  onConversationUrl: (url: string) => void;
  onProgress?: (event: DriverProgressEvent) => void;
}

export interface ExecuteSendOutcome {
  status: "done" | "canceled" | "incomplete";
  responseMarkdown?: string;
  conversationUrl?: string;
  modeVerified: Mode;
  modelLabel?: string;
  thinkingLevelVerified?: string;
  savedImages?: SavedImageEntry[];
  warnings: string[];
}

export interface ReadConversationResult {
  done: boolean;
  markdown?: string;
  error?: JobError;
}

export interface BrowserDriver {
  getStatus(): Promise<StatusReport>;
  inspectUi(probeDir: string): Promise<InspectReport>;
  executeSend(req: ExecuteSendRequest, hooks: ExecuteSendHooks): Promise<ExecuteSendOutcome>;
  readConversation(conversationUrl: string, includeThinking: boolean): Promise<ReadConversationResult>;
  close?(): Promise<void>;
}
