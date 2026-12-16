// desktop/src/plugin.js
import { createElement as h, useCallback, useEffect, useState } from "react";
async function readBackend(ctx, path) {
  const answer = await ctx.rest(path);
  if (answer && answer.ok === true) return answer.data;
  throw new Error(answer && typeof answer.message === "string" ? answer.message : "");
}
function describeFailure(error, what) {
  const message = error && typeof error.message === "string" ? error.message.trim() : "";
  const looksLikeACode = message === "" || !/\s/.test(message) || /^HTTP \d+$/i.test(message);
  return looksLikeACode ? `The ${what} could not be loaded.` : message;
}
var SECTIONS = [
  { id: "needs", route: "/needs", title: "What needs you", what: "pull requests" },
  { id: "alerts", route: "/alerts", title: "Pending alerts", what: "alerts" },
  { id: "board", route: "/leaderboard", title: "Leaderboard", what: "leaderboard", optional: true }
];
function row(item) {
  return h(
    "li",
    { key: item.key, style: { marginBottom: 6 } },
    h("div", { style: { fontWeight: 600 } }, item.title),
    item.detail ? h("div", { style: { opacity: 0.7, fontSize: 12 } }, item.detail) : null
  );
}
function section(title, note, items) {
  return h(
    "section",
    { style: { padding: 12 } },
    h("h3", { style: { margin: "0 0 8px", fontSize: 14 } }, title),
    note ? h("p", { style: { margin: "0 0 8px", opacity: 0.7, fontSize: 12 } }, note) : null,
    items.length === 0 ? h("p", { style: { margin: 0, opacity: 0.7, fontSize: 12 } }, "Nothing here right now.") : h("ul", { style: { margin: 0, paddingLeft: 18 } }, items.map(row))
  );
}
function failedSection(title, message, retry) {
  return h(
    "section",
    { style: { padding: 12 } },
    h("h3", { style: { margin: "0 0 8px", fontSize: 14 } }, title),
    h("p", { style: { margin: "0 0 8px", fontSize: 12 } }, message),
    h("button", { type: "button", onClick: retry }, "Try again")
  );
}
function Panel({ ctx }) {
  const [state, setState] = useState({ configured: true, checked: false, hasPod: false, parts: {} });
  const loadSection = useCallback(
    (section2) => {
      setState((current) => ({ ...current, parts: { ...current.parts, [section2.id]: { status: "loading" } } }));
      return readBackend(ctx, section2.route).then((data) => setState((current) => ({ ...current, parts: { ...current.parts, [section2.id]: { status: "ok", data } } }))).catch(
        (error) => setState((current) => ({
          ...current,
          parts: { ...current.parts, [section2.id]: { status: "error", message: describeFailure(error, section2.what) } }
        }))
      );
    },
    [ctx]
  );
  const load = useCallback(() => {
    return ctx.rest("/status").then((status) => {
      const configured = !!status && status.configured === true;
      setState((current) => ({ ...current, checked: true, statusFailed: false, configured, hasPod: !!status && status.has_pod === true }));
      if (!configured) return;
      for (const section2 of SECTIONS) {
        if (section2.optional && !(status && status.has_pod === true)) continue;
        loadSection(section2);
      }
    }).catch(() => setState((current) => ({ ...current, checked: true, configured: true, statusFailed: true })));
  }, [ctx, loadSection]);
  useEffect(() => {
    load();
    return typeof ctx.onEvent === "function" ? ctx.onEvent("plugin.ossledger.settings.changed", () => load()) : void 0;
  }, [load]);
  if (!state.configured) {
    return h(
      "section",
      { style: { padding: 12 } },
      h("h3", { style: { margin: "0 0 8px", fontSize: 14 } }, "OSSLedger"),
      h(
        "p",
        { style: { margin: 0, fontSize: 12, opacity: 0.8 } },
        "Set the platform URL and a read-only personal API token in this plugin\u2019s settings. The token can only read your own data and can be revoked in OSSLedger under Settings."
      )
    );
  }
  if (state.statusFailed) {
    return failedSection("OSSLedger", "The plugin\u2019s backend did not answer. Check that the plugin is enabled in Hermes.", () => load());
  }
  if (!state.checked) return h("section", { style: { padding: 12 } }, h("p", { style: { margin: 0 } }, "Reading your ledger\u2026"));
  const render = (spec) => {
    const part = state.parts[spec.id];
    if (!part || part.status === "loading") {
      return h("section", { key: spec.id, style: { padding: 12 } }, h("p", { style: { margin: 0, opacity: 0.7, fontSize: 12 } }, `Reading ${spec.what}\u2026`));
    }
    if (part.status === "error") return h("div", { key: spec.id }, failedSection(spec.title, part.message, () => loadSection(spec)));
    if (spec.id === "needs") {
      const rows = Array.isArray(part.data && part.data.rows) ? part.data.rows : [];
      return h("div", { key: spec.id }, section(
        spec.title,
        rows.length === 0 ? "" : "Pull requests where the next move is yours.",
        rows.map((pr) => ({ key: pr.id, title: pr.title, detail: `${pr.repo} #${pr.number} \xB7 ${pr.next_step || pr.reason || ""}` }))
      ));
    }
    if (spec.id === "alerts") {
      const unread = Array.isArray(part.data && part.data.unread) ? part.data.unread : [];
      return h("div", { key: spec.id }, section(
        spec.title,
        "",
        unread.map((alert) => ({ key: alert.id, title: alert.text, detail: `${alert.kind_label}${alert.when_display ? " \xB7 " + alert.when_display : ""}` }))
      ));
    }
    const entries = Array.isArray(part.data && part.data.rows) ? part.data.rows : [];
    return h("div", { key: spec.id }, section(
      spec.title,
      "",
      entries.map((entry) => ({
        key: entry.login,
        title: `${entry.rank}. ${entry.login}${entry.you ? " (you)" : ""}`,
        detail: `${entry.score_display} points \xB7 week ${part.data.week}`
      }))
    ));
  };
  return h(
    "div",
    null,
    SECTIONS.filter((section2) => !section2.optional || state.hasPod).map(render),
    h("div", { style: { padding: "0 12px 12px" } }, h("button", { type: "button", onClick: () => load() }, "Reload"))
  );
}
var plugin = {
  id: "ossledger",
  name: "OSSLedger",
  description: "Your OSSLedger pull requests, pending alerts and pod leaderboard, read-only.",
  // Off until the member turns it on: the plugin shows their own contribution data, and a
  // plugin that starts reading as soon as the app opens is a surprise, not a feature.
  defaultEnabled: false,
  register(ctx) {
    ctx.register({
      id: "panel",
      area: "secondarySidebar",
      title: "OSSLedger",
      order: 60,
      render: () => h(Panel, { ctx })
    });
  }
};
var plugin_default = plugin;
export {
  plugin_default as default
};
