import { Browser, Locator, Page } from "playwright-core";
import { assertConnected } from "./cdp-actions.js";
import {
  anyVisible,
  captureFailureArtifacts,
  countResponses,
  detectAuthOrCaptcha,
  detectBannerError,
  extractLatestResponseMarkdown,
  firstMatchingVisibleSelector,
  firstVisible,
  sleep,
} from "./cdp-dom.js";
import { ExecuteSendHooks, ExecuteSendOutcome, ExecuteSendRequest } from "./driver.js";
import { StreamOutcome, StreamVerdict } from "./stream-outcome.js";
import { AppConfig, Logger, McpToolError, Mode } from "./types.js";

export interface PollStreamParams {
  browser: Browser;
  page: Page;
  req: ExecuteSendRequest;
  hooks: ExecuteSendHooks;
  beforeResponsesCount: number;
  modeVerified: Mode;
  modelLabel?: string;
  thinkingLevelVerified?: string;
  initialWarnings?: string[];
  config: AppConfig;
  logger: Logger;
}

export async function finishStreamVerdict(params: {
  page: Page;
  req: ExecuteSendRequest;
  hooks: ExecuteSendHooks;
  lastReportedUrl: string;
  modeVerified: Mode;
  modelLabel?: string;
  thinkingLevelVerified?: string;
  initialWarnings?: string[];
  config: AppConfig;
  verdict: StreamVerdict;
}): Promise<ExecuteSendOutcome> {
  const {
    page,
    req,
    hooks,
    lastReportedUrl,
    modeVerified,
    modelLabel,
    thinkingLevelVerified,
    initialWarnings,
    config,
    verdict,
  } = params;
  const finalUrl = page.url();
  if (finalUrl && finalUrl !== lastReportedUrl) {
    hooks.onConversationUrl(finalUrl);
  }
  const mergedWarnings = [...(initialWarnings ?? []), ...verdict.warnings];
  if (verdict.kind === "error") {
    const artifacts = verdict.artifactLabel
      ? await captureFailureArtifacts(page, config.selectors, req.artifactDir, verdict.artifactLabel)
      : undefined;
    throw new McpToolError(verdict.code, verdict.message, {
      ...(verdict.hint ? { hint: verdict.hint } : {}),
      ...(artifacts?.length ? { artifacts } : {}),
      ...(mergedWarnings.length ? { details: { recovered_warnings: mergedWarnings } } : {}),
    });
  }
  return {
    status: verdict.kind,
    ...(verdict.responseMarkdown ? { responseMarkdown: verdict.responseMarkdown } : {}),
    conversationUrl: finalUrl,
    modeVerified,
    modelLabel,
    ...(thinkingLevelVerified ? { thinkingLevelVerified } : {}),
    warnings: mergedWarnings,
  };
}

async function sampleStreamTick(
  page: Page,
  req: ExecuteSendRequest,
  beforeResponsesCount: number,
  streamOutcome: StreamOutcome,
  hooks: ExecuteSendHooks,
  config: AppConfig,
  logger: Logger
): Promise<
  | {
      ok: true;
      markdown: string;
      isStreaming: boolean;
      stopSelector: string | null;
      streamingSelector: string | null;
    }
  | { ok: false }
> {
  const selectors = config.selectors;
  try {
    const markdown = await extractLatestResponseMarkdown(
      page,
      selectors,
      beforeResponsesCount,
      req.includeThinking
    );
    const stopMatch: { selector: string; locator: Locator } | null =
      await firstMatchingVisibleSelector(page, selectors.stopButton);
    const streamingMatch: { selector: string; locator: Locator } | null =
      await firstMatchingVisibleSelector(page, selectors.streamingIndicators);
    return {
      ok: true,
      markdown,
      isStreaming: Boolean(stopMatch) || Boolean(streamingMatch),
      stopSelector: stopMatch?.selector ?? null,
      streamingSelector: streamingMatch?.selector ?? null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const warnMsg = `Transient DOM poll warning: ${msg}`;
    streamOutcome.recordWarning(warnMsg);
    hooks.onProgress?.({ kind: "warning", message: warnMsg });
    logger.warn("executeSend: transient DOM poll warning", {
      job_id: req.jobId,
      error: msg,
    });
    return { ok: false };
  }
}

async function handlePollInterrupts(params: {
  page: Page;
  req: ExecuteSendRequest;
  hooks: ExecuteSendHooks;
  beforeResponsesCount: number;
  streamOutcome: StreamOutcome;
  config: AppConfig;
}): Promise<StreamVerdict | null> {
  const { page, req, hooks, beforeResponsesCount, streamOutcome, config } = params;
  const selectors = config.selectors;

  if (hooks.isCanceled()) {
    const stopBtn = await firstVisible(page, selectors.stopButton);
    if (stopBtn) {
      await stopBtn.click({ timeout: 3000 }).catch(() => {});
      await sleep(500);
    }
    const partial = await extractLatestResponseMarkdown(
      page,
      selectors,
      beforeResponsesCount,
      req.includeThinking
    ).catch(() => "");
    streamOutcome.markCanceled(partial);
    return streamOutcome.finalize("canceled", { markdown: partial });
  }

  const gate = await detectAuthOrCaptcha(page, selectors);
  if (gate) {
    streamOutcome.markAuthGate(gate);
    return streamOutcome.finalize("auth_gate");
  }

  const banner = await detectBannerError(page, selectors);
  if (banner) {
    streamOutcome.markBannerError(banner);
    return streamOutcome.finalize("banner_error");
  }

  return null;
}

async function finalizeTimedOutStream(params: {
  browser: Browser;
  page: Page;
  req: ExecuteSendRequest;
  hooks: ExecuteSendHooks;
  lastReportedUrl: string;
  modeVerified: Mode;
  modelLabel?: string;
  thinkingLevelVerified?: string;
  initialWarnings?: string[];
  config: AppConfig;
  beforeResponsesCount: number;
  streamOutcome: StreamOutcome;
}): Promise<ExecuteSendOutcome> {
  const {
    browser,
    page,
    req,
    hooks,
    lastReportedUrl,
    modeVerified,
    modelLabel,
    thinkingLevelVerified,
    initialWarnings,
    config,
    beforeResponsesCount,
    streamOutcome,
  } = params;
  assertConnected(browser, page);
  const finalMd = await extractLatestResponseMarkdown(
    page,
    config.selectors,
    beforeResponsesCount,
    req.includeThinking
  ).catch(() => "");
  const finalStreaming = await Promise.all([
    anyVisible(page, config.selectors.stopButton),
    anyVisible(page, config.selectors.streamingIndicators),
  ])
    .then(([stopVis, indVis]) => stopVis || indVis)
    .catch(() => true);

  return finishStreamVerdict({
    page,
    req,
    hooks,
    lastReportedUrl,
    modeVerified,
    modelLabel,
    thinkingLevelVerified,
    initialWarnings,
    config,
    verdict: streamOutcome.finalize("hard_timeout", {
      markdown: finalMd,
      isStreaming: finalStreaming,
      nowMs: Date.now(),
    }),
  });
}

async function handlePollTick(params: {
  page: Page;
  req: ExecuteSendRequest;
  hooks: ExecuteSendHooks;
  beforeResponsesCount: number;
  streamOutcome: StreamOutcome;
  config: AppConfig;
  logger: Logger;
  state: { lastPollLogMs: number; lastTextProgressMs: number };
  currentUrl: string;
}): Promise<StreamVerdict | null> {
  const { page, req, hooks, beforeResponsesCount, streamOutcome, config, logger, state, currentUrl } =
    params;
  const tick = await sampleStreamTick(
    page,
    req,
    beforeResponsesCount,
    streamOutcome,
    hooks,
    config,
    logger
  );
  if (!tick.ok) return null;

  if (Date.now() - state.lastPollLogMs >= 10000) {
    state.lastPollLogMs = Date.now();
    const respCounts = await countResponses(page, config.selectors);
    logger.info("executeSend: poll_tick", {
      job_id: req.jobId,
      url: currentUrl,
      responseCount: respCounts.count,
      mdLen: tick.markdown.length,
      isStreaming: tick.isStreaming,
      matchedStopSelector: tick.stopSelector,
      matchedStreamingSelector: tick.streamingSelector,
    });
  }

  const sampleResult = streamOutcome.observeSample({
    markdown: tick.markdown,
    isStreaming: tick.isStreaming,
    nowMs: Date.now(),
  });
  if (tick.markdown && (sampleResult.changed || Date.now() - state.lastTextProgressMs >= 2000)) {
    state.lastTextProgressMs = Date.now();
    hooks.onProgress?.({
      kind: "text",
      markdown: tick.markdown,
      incomplete: tick.isStreaming || !sampleResult.completed,
    });
  }
  if (!sampleResult.completed) return null;

  hooks.onProgress?.({
    kind: "phase",
    phase: "extracting",
    detail: `markdown_chars=${tick.markdown.length}`,
  });
  return streamOutcome.finalize("completed");
}

export async function pollStreamToVerdict(params: PollStreamParams): Promise<ExecuteSendOutcome> {
  const {
    browser,
    page,
    req,
    hooks,
    beforeResponsesCount,
    modeVerified,
    modelLabel,
    thinkingLevelVerified,
    initialWarnings,
    config,
    logger,
  } = params;
  let lastReportedUrl = page.url();
  hooks.onConversationUrl(lastReportedUrl);
  hooks.onProgress?.({ kind: "phase", phase: "streaming", detail: "Waiting for response stream" });

  const responseDeadline = Date.now() + config.limits.responseTimeoutSeconds * 1000;
  const streamOutcome = new StreamOutcome({
    stableRequiredMs: config.limits.stableSeconds * 1000,
    responseTimeoutSeconds: config.limits.responseTimeoutSeconds,
  });
  const tickState = { lastPollLogMs: 0, lastTextProgressMs: 0 };

  while (Date.now() < responseDeadline) {
    assertConnected(browser, page);
    const currentUrl = page.url();
    if (currentUrl !== lastReportedUrl) {
      lastReportedUrl = currentUrl;
      hooks.onConversationUrl(currentUrl);
    }

    const verdict =
      (await handlePollInterrupts({
        page,
        req,
        hooks,
        beforeResponsesCount,
        streamOutcome,
        config,
      })) ??
      (await handlePollTick({
        page,
        req,
        hooks,
        beforeResponsesCount,
        streamOutcome,
        config,
        logger,
        state: tickState,
        currentUrl,
      }));
    if (verdict) {
      return finishStreamVerdict({
        page,
        req,
        hooks,
        lastReportedUrl,
        modeVerified,
        modelLabel,
        thinkingLevelVerified,
        initialWarnings,
        config,
        verdict,
      });
    }

    await sleep(1000);
  }

  return finalizeTimedOutStream({
    browser,
    page,
    req,
    hooks,
    lastReportedUrl,
    modeVerified,
    modelLabel,
    thinkingLevelVerified,
    initialWarnings,
    config,
    beforeResponsesCount,
    streamOutcome,
  });
}
