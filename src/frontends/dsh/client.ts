// The browser half, loaded by DSH's web page: a status light at the sidebar's foot and
// the token and address form inside A-tether's card on the Models page. DSH loads it
// as one script that registers a factory, so this file has no import or export and
// gets React from the page. Both parts read and write through the routes index.ts
// registers; where those do not answer (DSH's desktop app), they show nothing.
declare const window: {__ModuleLoader__: {load(definition: {id: string; factory(require: (id: string) => any): unknown}): void}};
declare const document: {visibilityState: string; addEventListener(type: string, listener: () => void): void; removeEventListener(type: string, listener: () => void): void};
declare function fetch(url: string, init?: {method?: string; headers?: Record<string, string>; body?: string}): Promise<{ok: boolean; status: number; json(): Promise<any>}>;
declare function setTimeout(callback: () => void, ms: number): number;
declare function clearTimeout(id: number | undefined): void;

window.__ModuleLoader__.load({
  id: "@a-tether/dsh",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    type Status = {state: string; rtt: number | null; text: string; problem: string | null; configured: boolean; url: string};

    // One poll for every view: every 2 s while the page is visible and someone shows it.
    // undefined until the first answer, null when the route is not there.
    let status: Status | null | undefined;
    const listeners = new Set<(value: Status | null | undefined) => void>();
    let timer: number | undefined;
    const publish = (value: Status | null) => { status = value; for (const listener of listeners) listener(value); };
    const poll = async () => {
      clearTimeout(timer);
      timer = undefined;
      try {
        const reply = await fetch("/a-tether/status", {headers: {accept: "application/json"}});
        publish(reply.ok ? await reply.json() : reply.status === 404 ? null : status ?? null);
      } catch { publish(status ?? null); }
      if (listeners.size && document.visibilityState === "visible") timer = setTimeout(poll, 2000);
    };
    const visible = () => { if (document.visibilityState === "visible" && listeners.size && timer === undefined) void poll(); };
    function useStatus() {
      const [value, set] = React.useState(status);
      React.useEffect(() => {
        listeners.add(set);
        if (listeners.size === 1) { document.addEventListener("visibilitychange", visible); void poll(); }
        return () => {
          listeners.delete(set);
          if (!listeners.size) { clearTimeout(timer); timer = undefined; document.removeEventListener("visibilitychange", visible); }
        };
      }, []);
      return value;
    }

    const colors: Record<string, string> = {ok: "#2e9d5b", unstable: "#d99a1e", unknown: "#8c8c8c"};
    // The link's line without its leading symbol: the coloured dot says the same.
    const lineOf = (text: string) => text.replace(/^A-tether\s*[●◐○◌↑✕…]?\s*/, "A-tether ");
    const colorOf = (value: Status) => /重连|上传|同步/.test(value.text) ? colors.unstable : colors[value.state] ?? "#d4483b";

    // At the sidebar's foot: the light, and the line Pi shows in its footer when wide.
    function Light({wide}: {wide?: boolean}) {
      const value = useStatus();
      if (!value) return null;
      const dot = h("span", {style: {display: "inline-block", width: 8, height: 8, borderRadius: 4, background: colorOf(value), flex: "none"}});
      return h("div", {"data-a-tether-status": value.state, title: value.text + (value.problem ? "\n" + value.problem : ""),
        style: {display: "flex", alignItems: "center", gap: 6, padding: "4px 8px", fontSize: 12, lineHeight: "16px", opacity: 0.85,
          overflow: "hidden", whiteSpace: "nowrap", textOverflow: "ellipsis"}},
      dot, wide === false ? null : h("span", {style: {overflow: "hidden", textOverflow: "ellipsis"}}, lineOf(value.text)));
    }

    // In A-tether's card on the Models page. The token field stays empty: a token is
    // never sent to the page, and an empty field leaves the saved one as it is.
    function Card() {
      const value = useStatus();
      const [token, setToken] = React.useState("");
      const [url, setUrl] = React.useState(undefined) as [string | undefined, (value: string) => void];
      const [saving, setSaving] = React.useState(false);
      const [result, setResult] = React.useState(undefined) as [{ok: boolean; text: string} | undefined, (value: {ok: boolean; text: string} | undefined) => void];
      if (!value) return null;
      const save = async (event: {preventDefault(): void}) => {
        event.preventDefault();
        setSaving(true);
        setResult(undefined);
        try {
          const reply = await fetch("/a-tether/settings", {method: "POST", headers: {"content-type": "application/json"},
            // Only what the user changed: an address left as shown stays unset in the
            // file, so A keeps following server.port when C is on this machine.
            body: JSON.stringify({token, ...(url !== undefined && url.trim() !== value.url ? {url} : {})})});
          const body = await reply.json().catch(() => ({}));
          if (!reply.ok) setResult({ok: false, text: body.error ?? `保存失败（HTTP ${reply.status}）`});
          else {
            setToken("");
            publish(body);
            setResult(body.problem ? {ok: false, text: "已保存，但链路还不通。"} : {ok: true, text: "已保存，" + lineOf(body.text).replace(/^A-tether /, "")});
          }
        } catch { setResult({ok: false, text: "保存失败：DSH 没有回应。"}); }
        setSaving(false);
      };
      const field = {width: "100%", boxSizing: "border-box", padding: "6px 8px", border: "1px solid rgba(127,127,127,.35)", borderRadius: 6,
        background: "transparent", color: "inherit", font: "inherit"};
      const label = {display: "grid", gap: 4, fontSize: 12};
      return h("form", {"data-a-tether-form": "", onSubmit: save, style: {display: "grid", gap: 10, marginTop: 8}},
        h("div", {style: {display: "flex", alignItems: "center", gap: 6, fontSize: 13}},
          h("span", {style: {display: "inline-block", width: 8, height: 8, borderRadius: 4, background: colorOf(value)}}), lineOf(value.text)),
        h("label", {style: label}, "令牌",
          h("input", {type: "password", name: "token", autoComplete: "off", value: token, onChange: (e: any) => setToken(e.target.value),
            placeholder: value.configured ? "已配置，留空则不改" : "粘贴 C 端给出的令牌（在 C 上运行 npx -y @a-tether/server token 查看）", style: field})),
        h("label", {style: label}, "C 的地址",
          h("input", {type: "text", name: "url", value: url ?? value.url, onChange: (e: any) => setUrl(e.target.value), placeholder: "http://127.0.0.1:7310", style: field})),
        h("div", {style: {display: "flex", alignItems: "center", gap: 10}},
          h("button", {type: "submit", disabled: saving, style: {padding: "5px 14px", borderRadius: 6, border: "1px solid rgba(127,127,127,.45)",
            background: "transparent", color: "inherit", font: "inherit", cursor: saving ? "default" : "pointer"}}, saving ? "保存中…" : "保存并测试"),
          h("span", {"data-a-tether-result": result ? (result.ok ? "ok" : "error") : "", style: {fontSize: 12, color: result && !result.ok ? "#d4483b" : "inherit"}},
            result?.text ?? "保存在 ~/.a-tether/settings.json，与 login 命令写的是同一份。")));
    }

    return {
      inject: ["slots"],
      apply(ctx: any) {
        ctx.slots.inject("sidebar.footer.action", () => ctx.slots.register({name: "sidebar.footer.action", id: "a-tether-status", order: -10},
          ({wide}: {wide?: boolean}) => h(Light, {wide})));
        // Keyed by the plugin's entry id, which is the settings namespace of its Models row.
        ctx.slots.inject("settings.models.provider-card", () => ctx.slots.register({name: "settings.models.provider-card", key: "a-tether"},
          () => h(Card)));
      },
    };
  },
});
