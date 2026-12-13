// Sidecar bridge adapted from keli-wen/cospan@2b8b89c:web/sidecar-bridge.js
// (MIT, Copyright (c) 2026 Keli Wen).

(function () {
  const parsedUrl = new URL(window.location.href);
  const token = parsedUrl.searchParams.get("token") || "";
  if (parsedUrl.searchParams.has("token")) {
    parsedUrl.searchParams.delete("token");
    const cleanSearch = parsedUrl.searchParams.toString();
    const cleaned =
      parsedUrl.pathname + (cleanSearch ? "?" + cleanSearch : "") + parsedUrl.hash;
    window.history.replaceState(null, "", cleaned);
  }

  let currentWorkspaces = parsedUrl.searchParams.getAll("workspace").filter(Boolean);
  let conversationId = parsedUrl.searchParams.get("conversationId");
  const listeners = new Set();

  function parseCssLuminance(rawColor) {
    const c = String(rawColor || "").trim();
    const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(c);
    if (hexMatch) {
      const hex = hexMatch[1];
      const full =
        hex.length === 3
          ? hex
              .split("")
              .map(function (ch) {
                return ch + ch;
              })
              .join("")
          : hex.slice(0, 6);
      const r = parseInt(full.slice(0, 2), 16);
      const g = parseInt(full.slice(2, 4), 16);
      const b = parseInt(full.slice(4, 6), 16);
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    }
    const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(c);
    if (!rgbMatch) return null;
    return (
      (0.299 * Number(rgbMatch[1]) +
        0.587 * Number(rgbMatch[2]) +
        0.114 * Number(rgbMatch[3])) /
      255
    );
  }

  function applyThemeVariables(cssVariables) {
    if (!cssVariables || typeof cssVariables !== "object") return;
    for (const entry of Object.entries(cssVariables)) {
      const key = entry[0];
      const value = entry[1];
      if (typeof key === "string" && key.startsWith("--") && typeof value === "string") {
        document.documentElement.style.setProperty(key, value);
      }
    }
    const bgSample =
      cssVariables["--background"] ||
      cssVariables["--editor-background"] ||
      cssVariables["--vscode-editor-background"] ||
      cssVariables["--vscode-sideBar-background"] ||
      "";
    const lum = parseCssLuminance(bgSample);
    if (lum !== null) {
      document.documentElement.dataset.geminiTheme = lum < 0.5 ? "dark" : "light";
    }
  }

  function getState() {
    return {
      workspaceUris: currentWorkspaces.slice(),
      conversationId: conversationId || null,
    };
  }

  function notifySubscribers() {
    const state = getState();
    for (const fn of listeners) {
      try {
        fn(state);
      } catch {
        /* ignore subscriber error */
      }
    }
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    const data = event && event.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "theme-change") {
      applyThemeVariables(data.payload && data.payload.cssVariables);
      return;
    }
    if (data.type === "workspace-change") {
      const payload = data.payload || {};
      const next = Array.isArray(payload.workspaceUris)
        ? payload.workspaceUris.filter(function (u) {
            return typeof u === "string" && Boolean(u);
          })
        : currentWorkspaces;
      const nextConv =
        payload.conversationId === undefined ? conversationId : payload.conversationId || "";
      currentWorkspaces = next;
      conversationId = nextConv;
      notifySubscribers();
    }
  });

  async function requestJson(method, path, body) {
    const headers = {};
    if (token) headers["X-Sidecar-Token"] = token;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(path, {
      method: method,
      headers: headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { ok: false, error: text || "Invalid server response" };
    }
    if (!res.ok) {
      const err = new Error(parsed.error || "Request failed (" + res.status + ")");
      err.status = res.status;
      throw err;
    }
    return parsed;
  }

  window.GeminiSidecarBridge = {
    fetchBoard: function (limit) {
      const q = limit ? "?limit=" + encodeURIComponent(String(limit)) : "";
      return requestJson("GET", "/api/board" + q);
    },
    fetchJob: function (jobId) {
      return requestJson("GET", "/api/job?id=" + encodeURIComponent(jobId));
    },
    cancelJob: function (jobId) {
      return requestJson("POST", "/api/cancel", { id: jobId });
    },
    deleteJob: function (jobId) {
      return requestJson("POST", "/api/delete", { id: jobId });
    },
    subscribe: function (fn) {
      listeners.add(fn);
      return function () {
        listeners.delete(fn);
      };
    },
    getState: getState,
  };
})();
