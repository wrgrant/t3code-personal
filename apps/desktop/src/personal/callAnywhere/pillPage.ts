// The floating pill's page (README: callAnywhere): thread, timer, mute, end. Inline, like the preview's
// picture-in-picture page, so it needs no route in the web app. It draws only what main sends.
export const CALL_PILL_WIDTH = 280;
export const CALL_PILL_HEIGHT = 44;

const MIC =
  '<path d="M12 19v3"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><rect x="9" y="2" width="6" height="13" rx="3"/>';
const MIC_OFF =
  '<path d="M12 19v3"/><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33"/><path d="M16.95 16.95A7 7 0 0 1 5 12v-2"/><path d="M18.89 13.23A7 7 0 0 0 19 12v-2"/><path d="m2 2 20 20"/><path d="M9 9v3a3 3 0 0 0 5.12 2.12"/>';
const HANG_UP =
  '<path d="M10.1 13.9a14 14 0 0 0 3.732 2.668 1 1 0 0 0 1.213-.303l.355-.465A2 2 0 0 1 17 15h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2 18 18 0 0 1-12.728-5.272"/><path d="M22 2 2 22"/><path d="M4.76 13.582A18 18 0 0 1 2 4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-.8 1.6l-.468.351a1 1 0 0 0-.292 1.233 14 14 0 0 0 .244.473"/>';

const icon = (paths: string) =>
  `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;

export function callPillDataUrl(): string {
  const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
    <meta name="color-scheme" content="light dark">
    <style>
      :root { --bg: rgb(255 255 255 / 0.94); --fg: #1d1d1f; --dim: #6e6e73; --line: rgb(0 0 0 / 0.1);
        --hover: rgb(0 0 0 / 0.06); --red: #ff3b30; --dot: #34c759; }
      @media (prefers-color-scheme: dark) {
        :root { --bg: rgb(40 40 42 / 0.94); --fg: #f5f5f7; --dim: #a1a1a6; --line: rgb(255 255 255 / 0.12);
          --hover: rgb(255 255 255 / 0.1); --red: #ff453a; --dot: #30d158; }
      }
      html, body { margin: 0; height: 100%; background: transparent; overflow: hidden;
        font: 13px/1 -apple-system, system-ui, sans-serif; color: var(--fg); user-select: none; }
      .pill { box-sizing: border-box; height: 100%; display: flex; align-items: center; gap: 8px;
        padding: 0 6px 0 14px; border-radius: 22px; background: var(--bg); border: 0.5px solid var(--line);
        -webkit-app-region: drag; cursor: default; }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dot); flex: none; }
      .muted .dot { background: var(--red); }
      .title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
      .time { color: var(--dim); font-variant-numeric: tabular-nums; }
      button { -webkit-app-region: no-drag; width: 32px; height: 32px; border: 0; border-radius: 16px;
        display: grid; place-items: center; background: transparent; color: var(--fg); padding: 0; }
      button:hover { background: var(--hover); }
      .muted #mute { background: var(--red); color: white; }
      #end { color: var(--red); }
    </style>
  </head>
  <body>
    <div class="pill" id="pill">
      <span class="dot" aria-hidden="true"></span>
      <span class="title" id="title"></span>
      <span class="time" id="time" role="timer"></span>
      <button id="mute" aria-label="Mute" title="Mute">${icon(MIC)}</button>
      <button id="end" aria-label="End Call" title="End Call">${icon(HANG_UP)}</button>
    </div>
    <script>
      const pill = document.getElementById("pill");
      const title = document.getElementById("title");
      const time = document.getElementById("time");
      const mute = document.getElementById("mute");
      const MIC = ${JSON.stringify(icon(MIC))};
      const MIC_OFF = ${JSON.stringify(icon(MIC_OFF))};
      let startedAt = null;
      const elapsed = () => {
        const s = Math.max(0, Math.floor((Date.now() - (startedAt ?? Date.now())) / 1000));
        const m = Math.floor(s / 60), ss = String(s % 60).padStart(2, "0");
        return m < 60 ? m + ":" + ss : Math.floor(m / 60) + ":" + String(m % 60).padStart(2, "0") + ":" + ss;
      };
      const tick = () => { time.textContent = elapsed(); };
      setInterval(tick, 1000);
      window.callPill.onState((state) => {
        startedAt = state.startedAt;
        title.textContent = state.threadTitle || "Call";
        pill.classList.toggle("muted", state.muted);
        mute.innerHTML = state.muted ? MIC_OFF : MIC;
        mute.setAttribute("aria-label", state.muted ? "Unmute" : "Mute");
        mute.title = state.muted ? "Unmute" : "Mute";
        mute.setAttribute("aria-pressed", String(state.muted));
        tick();
      });
      mute.addEventListener("click", () => window.callPill.act("toggle-mute"));
      document.getElementById("end").addEventListener("click", () => window.callPill.act("hang-up"));
    </script>
  </body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
