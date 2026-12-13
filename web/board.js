(function () {
  const root = document.getElementById("gemini-board-root");
  if (!root || !window.GeminiSidecarBridge) return;

  const bridge = window.GeminiSidecarBridge;
  const REFRESH_INTERVAL_MS = 2500;
  let selectedJobId = null;
  let boardData = null;
  let selectedDetail = null;
  let errorMessage = "";
  let timerId = null;
  let isIntersecting = true;
  let refreshInFlight = false;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function isPanelVisible() {
    return document.visibilityState !== "hidden" && isIntersecting;
  }

  function stopPolling() {
    if (timerId !== null) {
      window.clearInterval(timerId);
      timerId = null;
    }
  }

  function startPolling() {
    if (timerId !== null || !isPanelVisible()) return;
    timerId = window.setInterval(function () {
      if (isPanelVisible()) void refreshBoard();
    }, REFRESH_INTERVAL_MS);
  }

  function handleVisibilityChange() {
    if (isPanelVisible()) {
      void refreshBoard();
      startPolling();
    } else {
      stopPolling();
    }
  }

  function renderHeader(counts) {
    const header = el("div", "board-header");
    header.appendChild(el("h1", "board-title", "Gemini Web Jobs"));
    const refreshBtn = el("button", "btn", "Refresh");
    refreshBtn.type = "button";
    refreshBtn.addEventListener("click", function () {
      void refreshBoard();
    });
    header.appendChild(refreshBtn);

    const summary = el("div", "board-summary");
    const chips = [
      ["Total", counts.total],
      ["Active", counts.active],
      ["Attention", counts.attention],
      ["Done", counts.done],
      ["Failed", counts.failed],
    ];
    for (const pair of chips) {
      summary.appendChild(el("span", "stat-chip", pair[0] + ": " + pair[1]));
    }
    return { header: header, summary: summary };
  }

  function createJobActions(job, isActive) {
    const actions = el("div", "job-actions");
    const inspectBtn = el("button", "btn primary", "Inspect");
    inspectBtn.type = "button";
    inspectBtn.addEventListener("click", function () {
      selectedJobId = job.job_id;
      void loadDetail(job.job_id);
    });
    actions.appendChild(inspectBtn);

    if (isActive) {
      const cancelBtn = el("button", "btn danger", "Cancel");
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", function () {
        void runAction(function () {
          return bridge.cancelJob(job.job_id);
        });
      });
      actions.appendChild(cancelBtn);
    } else {
      const delBtn = el("button", "btn danger", "Delete");
      delBtn.type = "button";
      delBtn.addEventListener("click", function () {
        void runAction(function () {
          return bridge.deleteJob(job.job_id);
        }).then(function () {
          if (selectedJobId === job.job_id) {
            selectedJobId = null;
            selectedDetail = null;
          }
        });
      });
      actions.appendChild(delBtn);
    }
    return actions;
  }

  function renderJobCard(job) {
    const isActive = job.status === "queued" || job.status === "pending" || job.status === "running";
    const cardClass = selectedJobId === job.job_id ? "job-card selected" : "job-card";
    const card = el("div", cardClass);

    const top = el("div", "job-top");
    top.appendChild(el("span", "job-id", job.job_id));
    top.appendChild(el("span", "status-badge status-" + job.status, job.status));
    card.appendChild(top);

    const metaParts = [job.intent + " (" + job.mode_requested + ")", "phase: " + job.phase];
    if (job.error_code) metaParts.push("error: " + job.error_code);
    card.appendChild(el("div", "job-meta", metaParts.join(" · ")));

    if (job.latest_text_excerpt) {
      card.appendChild(el("div", "muted", job.latest_text_excerpt));
    }
    card.appendChild(createJobActions(job, isActive));
    return card;
  }

  function renderDetailPanel(detail) {
    const panel = el("div", "detail-panel");
    const head = el("div", "job-top");
    head.appendChild(el("strong", null, "Job " + detail.job_id));
    const closeBtn = el("button", "btn", "Close");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", function () {
      selectedJobId = null;
      selectedDetail = null;
      render();
    });
    head.appendChild(closeBtn);
    panel.appendChild(head);

    if (detail.needs_user_action || (detail.recovery && detail.recovery.requires_user_action)) {
      const note = (detail.recovery && detail.recovery.note) || detail.needs_user_action;
      panel.appendChild(el("div", "attention-banner", "User Action Needed: " + note));
    }

    const lines = [
      "Status: " + detail.status + " (" + detail.phase + ")",
      "Intent / Mode: " + detail.intent + " / " + (detail.mode_verified || detail.mode_requested),
      detail.conversation_url ? "Thread: " + detail.conversation_url : null,
      detail.error ? "Error [" + detail.error.code + "]: " + detail.error.message : null,
      "Response bytes: " + detail.response_bytes + (detail.response_preview_truncated ? " (capped <= 16 KiB)" : ""),
    ].filter(Boolean);
    panel.appendChild(el("div", "job-meta", lines.join("\n")));

    const preview = detail.response_preview || "(No response output yet)";
    panel.appendChild(el("pre", "preview-box", preview));
    return panel;
  }

  function render() {
    root.replaceChildren();
    const counts = (boardData && boardData.counts) || {
      total: 0,
      active: 0,
      attention: 0,
      done: 0,
      failed: 0,
    };
    const top = renderHeader(counts);
    root.appendChild(top.header);
    root.appendChild(top.summary);

    if (errorMessage) {
      root.appendChild(el("div", "attention-banner", errorMessage));
    }
    if (selectedDetail) {
      root.appendChild(renderDetailPanel(selectedDetail));
    }

    const jobs = (boardData && boardData.jobs) || [];
    if (jobs.length === 0) {
      root.appendChild(el("div", "muted", "No Gemini Web MCP jobs recorded yet."));
      return;
    }
    const list = el("div", "job-list");
    for (const job of jobs) {
      list.appendChild(renderJobCard(job));
    }
    root.appendChild(list);
  }

  async function runAction(fn) {
    errorMessage = "";
    try {
      await fn();
      await refreshBoard();
    } catch (err) {
      errorMessage = err && err.message ? err.message : String(err);
      render();
    }
  }

  async function loadDetail(jobId) {
    try {
      selectedDetail = await bridge.fetchJob(jobId);
      errorMessage = "";
    } catch (err) {
      errorMessage = err && err.message ? err.message : String(err);
    }
    render();
  }

  async function refreshBoard() {
    if (refreshInFlight) return;
    refreshInFlight = true;
    try {
      boardData = await bridge.fetchBoard(25);
      errorMessage = "";
      if (selectedJobId) {
        selectedDetail = await bridge.fetchJob(selectedJobId).catch(function () {
          return null;
        });
      }
    } catch (err) {
      errorMessage = err && err.message ? err.message : String(err);
    } finally {
      refreshInFlight = false;
    }
    render();
  }

  document.addEventListener("visibilitychange", handleVisibilityChange);
  if (typeof window.IntersectionObserver === "function") {
    const observer = new window.IntersectionObserver(function (entries) {
      isIntersecting = entries.some(function (entry) {
        return entry.isIntersecting;
      });
      handleVisibilityChange();
    });
    observer.observe(root);
  }

  void refreshBoard();
  startPolling();
})();
