const keypad = [..."123456789*0#"].map((digit) =>
  `<button type="button" data-digit="${digit}" disabled>${digit}</button>`,
).join("");

export const JUDGE_BENCH_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>PayGuard | Callback bench</title>
  <style>
    :root { color-scheme: light; --ink: #14261e; --quiet: #4d6156; --line: #ccd4c7; --paper: #f6f4e9; --panel: #fbfaf3; --accent: #164d38; }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--paper); color: var(--ink); font: 1rem/1.45 'Avenir Next', 'Trebuchet MS', sans-serif; }
    main { width: min(100% - 2rem, 70rem); margin: 0 auto 3rem; }
    header, .section-head { display: flex; align-items: center; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
    header { padding: 1.4rem 0; border-bottom: 1px solid var(--line); }
    .mono, button[data-digit], #pin, time { font-family: 'SFMono-Regular', Consolas, monospace; }
    .eyebrow, .badge { font-size: .77rem; font-weight: 750; letter-spacing: .075em; text-transform: uppercase; }
    .badge { padding: .3rem .65rem; border: 1px solid var(--line); background: #ebe8d7; }
    .badge[data-mode="LIVE"] { background: #cbe8bb; border-color: #8ab47c; color: #153b28; }
    .hero { padding: 1.7rem 0 1.4rem; }
    h1, h2, p { margin: 0; }
    h1 { font: 700 clamp(2.15rem, 6vw, 4.35rem)/1.05 Georgia, serif; letter-spacing: -.045em; }
    h2 { font: 700 1.4rem/1.2 Georgia, serif; }
    .lede, .hint { color: var(--quiet); }
    .lede { margin-top: .7rem; }
    .columns { display: grid; grid-template-columns: minmax(0, 1.65fr) minmax(0, 1fr); gap: 1rem; }
    .panel { padding: 1.15rem; border: 1px solid var(--line); border-top: 3px solid var(--accent); background: var(--panel); }
    .timeline-panel { margin-top: 1rem; }
    dl { display: grid; grid-template-columns: 1fr 1fr; gap: .65rem 1rem; margin: 1rem 0; }
    dt { color: var(--quiet); font-size: .8rem; }
    dd { margin: 0; font-weight: 650; overflow-wrap: anywhere; }
    button, select { max-width: 100%; padding: .58rem .7rem; border: 1px solid var(--line); background: var(--panel); color: var(--ink); border-radius: .2rem; font: inherit; }
    button { cursor: pointer; }
    button:disabled { color: var(--quiet); background: #eeeade; cursor: not-allowed; }
    button:focus-visible, select:focus-visible { outline: 3px solid #6a973b; outline-offset: 2px; }
    .primary:not(:disabled) { background: var(--accent); color: white; border-color: var(--accent); }
    .actions { display: flex; flex-wrap: wrap; gap: .45rem; }
    #keypad { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: .35rem; margin-top: .8rem; }
    #keypad button { min-height: 2.7rem; font-weight: 700; }
    .pin-line, #inbound-verdict:not(:empty) { margin-top: .7rem; }
    #pin { letter-spacing: .16em; font-weight: 750; }
    #initiator-notice, #action-error:not(:empty) { margin-top: .8rem; border-left: 4px solid #a53825; padding: .6rem; color: #73261a; background: #fae7de; }
    #initiator-notice[data-tone="approved"] { border-left-color: #2f6b3a; color: #1d4a27; background: #e2f0e1; }
    #timeline { list-style: none; margin: .8rem 0 0; padding-left: 0; max-height: 16rem; overflow-y: auto; }
    #timeline li { display: grid; grid-template-columns: 7rem 1fr; gap: .6rem; padding: .36rem 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
    time { font-size: .8rem; color: var(--quiet); }
    @media (max-width: 44rem) { .columns { grid-template-columns: 1fr; } #timeline li { grid-template-columns: 1fr; gap: .15rem; } }
  </style>
  <script src="/judge-bench.js" defer></script>
</head>
<body>
  <main>
    <header><strong class="mono eyebrow">PayGuard / Judge bench</strong><span id="mode-badge" class="badge mono" role="status">Connecting</span></header>
    <section class="hero" aria-labelledby="headline">
      <h1 id="headline">Verify the change, not the caller.</h1>
      <p class="lede">Block an impersonation request. Verify a synthetic vendor change on a separate callback to this browser.</p>
    </section>
    <div class="columns">
      <section class="panel" aria-labelledby="case-title">
        <div class="section-head"><h2 id="case-title">AP request</h2><select id="case-select" aria-label="Synthetic AP case" disabled></select></div>
        <dl>
          <div><dt>Vendor</dt><dd id="vendor">—</dd></div><div><dt>Invoice</dt><dd id="invoice">—</dd></div>
          <div><dt>Amount</dt><dd id="amount">—</dd></div><div><dt>Requester</dt><dd id="requester">—</dd></div>
          <div><dt>Old account ending</dt><dd id="old-account">—</dd></div><div><dt>New account ending</dt><dd id="new-account">—</dd></div>
        </dl>
        <div class="actions">
          <button id="request-callback" type="button" class="primary" disabled>Run verification callback</button>
          <button id="simulate-inbound" type="button" disabled>Simulate inbound only</button>
        </div>
        <p id="inbound-verdict" class="hint" role="status"></p>
        <p id="initiator-notice" role="alert" hidden></p>
        <p id="action-error" role="status"></p>
      </section>
      <section class="panel" aria-labelledby="phone-title">
        <div class="section-head"><h2 id="phone-title">Browser phone</h2><strong id="case-state" class="mono eyebrow" role="status">Waiting</strong></div>
        <p id="call-status" class="hint" role="status">Starting your private demo session…</p>
        <p class="pin-line">Synthetic vendor PIN <span id="pin">—</span></p>
        <div id="keypad" aria-label="Call keypad" role="group">${keypad}</div>
      </section>
    </div>
    <section class="panel timeline-panel" aria-labelledby="timeline-title">
      <div class="section-head"><h2 id="timeline-title">Case timeline</h2><span class="mono eyebrow hint">Direction Lock → outbound → verdict</span></div>
      <ol id="timeline" aria-label="Case receipts"><li>No receipts yet.</li></ol>
    </section>
  </main>
</body>
</html>`;

export const JUDGE_BENCH_JS = String.raw`(() => {
  const byId = (id) => document.getElementById(id);
  const modeBadge = byId("mode-badge");
  const picker = byId("case-select");
  const notice = byId("initiator-notice");
  const callStatus = byId("call-status");
  const simulate = byId("simulate-inbound");
  const requestCallback = byId("request-callback");
  const keypad = byId("keypad");
  const actionError = byId("action-error");
  const timeline = byId("timeline");
  let session;
  let snapshot;
  let flow;
  let busy = false;
  let polling = false;
  let pollTimer;
  let renderedReceipts;

  function text(element, value) {
    if (element.textContent !== value) element.textContent = value;
  }

  function caseUrl(id, action) {
    return "/api/sessions/" + session.sessionId + "/cases/" + id + "/" + action;
  }

  async function api(url, method = "GET") {
    const res = await fetch(url, {
      method,
      cache: "no-store",
      headers: session ? { Authorization: "Bearer " + session.sessionToken } : {},
    });
    if (res.status === 403 && session) throw new Error("This session has ended. Reload to start a new one.");
    if (res.status === 429) throw new Error("Callback limit reached. Try again later.");
    if (res.status === 409) throw new Error("This case cannot start a new callback right now.");
    if (res.status === 502) throw new Error("The callback could not be placed. Check the case timeline.");
    if (!res.ok) throw new Error("The bench is unavailable. Try again in a moment.");
    return res.json();
  }

  function terminal(state) {
    return state === "APPROVED" || state === "FROZEN";
  }

  function endPhone() {
    const device = flow?.device;
    flow = undefined;
    if (device) device.destroy();
  }

  function renderTimeline(receipts) {
    const signature = JSON.stringify(receipts);
    if (signature === renderedReceipts) return;
    renderedReceipts = signature;
    const rows = receipts.map((event) => {
      const row = document.createElement("li");
      const time = document.createElement("time");
      time.dateTime = event.createdAt;
      time.textContent = event.createdAt.slice(11, 19) + " UTC";
      const detail = document.createElement("span");
      const label = event.stage === "direction_lock"
        ? "Direction Lock — inbound request refused"
        : event.category + " · " + event.stage + " · " + event.verdict;
      detail.textContent = label + " · #" + event.attemptVersion + (event.source ? " · " + event.source : " · " + event.mode);
      row.append(time, detail);
      return row;
    });
    if (!rows.length) {
      const empty = document.createElement("li");
      empty.textContent = "No receipts yet.";
      rows.push(empty);
    }
    // Receipts are oldest-first in a scroll box, so new verdicts landed below the fold.
    // Follow the newest row unless the judge has scrolled up to read older ones.
    const followNewest = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 24;
    timeline.replaceChildren(...rows);
    if (followNewest) timeline.scrollTop = timeline.scrollHeight;
  }

  function render() {
    const current = snapshot?.case;
    const receipts = snapshot?.receipts ?? [];
    if (snapshot && modeBadge.textContent !== snapshot.mode) {
      modeBadge.textContent = snapshot.mode;
      modeBadge.dataset.mode = snapshot.mode;
    }
    const active = current?.state === "CALLBACK_IN_PROGRESS";
    const ended = current && terminal(current.state);
    picker.disabled = busy || !!flow || active || !session;
    requestCallback.disabled = busy || !!flow || active || !current || ended;
    const refusedInbound = receipts.some((event) => event.category === "INBOUND_REJECTED" && event.verdict === "REFUSED");
    simulate.disabled = requestCallback.disabled || refusedInbound;
    text(byId("inbound-verdict"), refusedInbound ? "Direction Lock refused the simulated inbound request." : "");
    text(byId("case-state"), current?.state.replaceAll("_", " ") ?? "Waiting");
    if (current?.initiatorNotice) {
      if (notice.textContent !== current.initiatorNotice) notice.textContent = current.initiatorNotice;
    } else text(notice, "");
    notice.hidden = !current?.initiatorNotice;
    notice.dataset.tone = current?.state === "APPROVED" ? "approved" : "alert";

    const relayReady = receipts.some((event) => event.category === "WS_LIFECYCLE" &&
      event.verdict === "BOUND" && event.attemptVersion === current?.attemptVersion);
    const canSendDigits = active && relayReady && flow?.caseId === current.id && flow.connected;
    for (const button of keypad.querySelectorAll("button")) button.disabled = !canSendDigits;
    const phaseGuide = {
      GREETING_CONSENT: "Press 1 to consent or 9 to freeze.",
      ACTIVE_QA_AND_VERIFY: "Ask a question, or press 1 for PIN, 2 to defer, 9 to freeze.",
      PIN_ENTRY: "Enter the vendor PIN. Press * to clear or # to go back.",
    };
    let status = "Ready. One browser, one microphone.";
    if (snapshot?.mode === "DETERMINISTIC_REPLAY") status = "Seeded fixture. No call, microphone or keypad is used.";
    else if (canSendDigits) status = phaseGuide[current.activePhase] ?? "Call connected.";
    else if (current?.state === "APPROVED") status = "Change approved by the callback PIN.";
    else if (current?.state === "FROZEN") status = "Verification stopped. No change was approved.";
    else if (flow) status = flow.status;
    else if (active) status = "Waiting for the server to close the call.";
    else if (current?.state === "CALLBACK_LATER") status = "Call deferred. You can request a fresh callback.";
    text(callStatus, status);
    renderTimeline(receipts);
  }

  async function refresh() {
    if (!session || polling || !picker.value) return;
    const id = picker.value;
    polling = true;
    try {
      const next = await api(caseUrl(id, "timeline"));
      if (picker.value !== id) return;
      snapshot = next;
      if (flow?.caseId === id && next.case.attemptVersion > flow.previousAttempt &&
          next.case.state !== "CALLBACK_IN_PROGRESS" && !flow.connected) endPhone();
      render();
    } catch (error) {
      text(actionError, error.message);
      if (error.message.startsWith("This session has ended")) {
        clearInterval(pollTimer);
        endPhone();
        session = snapshot = undefined;
        byId("pin").textContent = "—";
        render();
      }
    } finally {
      polling = false;
    }
  }

  function loadDevice() {
    if (window.Twilio?.Device) return Promise.resolve(window.Twilio.Device);
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://cdn.jsdelivr.net/npm/@twilio/voice-sdk@2.19.1/dist/twilio.min.js";
      script.onload = () => window.Twilio?.Device ? resolve(window.Twilio.Device) : reject(new Error("Browser phone unavailable."));
      script.onerror = () => { script.remove(); reject(new Error("Could not load the browser phone.")); };
      document.head.append(script);
    });
  }

  async function armPhone(current) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("Enable microphone access on a secure page to use live calling.");
    try {
      const microphone = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of microphone.getTracks()) track.stop();
    } catch {
      throw new Error("Microphone access is required for the live callback.");
    }
    const Device = await loadDevice();
    const result = await api("/api/sessions/" + session.sessionId + "/voice-token", "POST");
    if (result.mode !== "LIVE" || !result.token) throw new Error("The server did not issue a live browser token.");
    const device = new Device(result.token);
    const phone = { device, caseId: current.id, previousAttempt: current.attemptVersion, status: "Connecting the browser phone…", connected: false };
    flow = phone;
    const status = (message, connected = false) => {
      if (flow !== phone) return;
      phone.status = message;
      phone.connected = connected;
      render();
    };
    device.on("error", () => status("Browser phone error. Waiting for the server status."));
    device.on("incoming", (call) => {
      if (flow !== phone || phone.call || !phone.dialRequested) {
        call.reject();
        return;
      }
      phone.call = call;
      call.on("accept", () => status("Connected", true));
      for (const event of ["cancel", "reject", "disconnect", "error"]) {
        call.on(event, () => status("Call ended. Waiting for the server status."));
      }
      status("Answering the verification callback…");
      call.accept();
    });
    await device.register();
    status("Waiting for the callback to ring…");
    phone.dialRequested = true;
  }

  async function action(kind) {
    const current = snapshot?.case;
    if (!current || busy || flow || terminal(current.state) || current.state === "CALLBACK_IN_PROGRESS") return;
    busy = true;
    actionError.textContent = "";
    render();
    try {
      if (kind === "callback" && snapshot.mode === "LIVE") await armPhone(current);
      await api(caseUrl(current.id, kind), "POST");
    } catch (error) {
      endPhone();
      text(actionError, error.message);
    } finally {
      await refresh();
      busy = false;
      render();
    }
  }

  function selectCase() {
    const facts = session.cases.find((item) => item.id === picker.value);
    snapshot = { mode: session.mode };
    for (const [id, value] of Object.entries({
      vendor: facts.vendorName, invoice: facts.invoiceId, amount: facts.amountUsd,
      requester: facts.requesterName, "old-account": facts.oldBankLast4, "new-account": facts.newBankLast4,
    })) text(byId(id), value);
    actionError.textContent = "";
    render();
    void refresh();
  }

  requestCallback.addEventListener("click", () => void action("callback"));
  simulate.addEventListener("click", () => void action("simulate-inbound"));
  picker.addEventListener("change", selectCase);
  keypad.addEventListener("click", (event) => {
    const current = snapshot?.case;
    const button = event.target.closest("button[data-digit]");
    if (!button || button.disabled || current?.state !== "CALLBACK_IN_PROGRESS" || flow?.caseId !== current.id || !flow.connected) return;
    const call = flow.call;
    try { call.sendDigits(button.dataset.digit); }
    catch { text(actionError, "The digit could not be sent. Check the call status."); }
  });
  window.addEventListener("pagehide", () => endPhone());

  api("/api/sessions", "POST").then((created) => {
    session = created;
    byId("pin").textContent = session.verificationPin;
    for (const item of session.cases) picker.add(new Option(item.invoiceId, item.id));
    selectCase();
    pollTimer = setInterval(() => void refresh(), 750);
  }).catch((error) => {
    text(modeBadge, "Unavailable");
    text(callStatus, "No judge session.");
    text(actionError, error.message);
  });
})();`;
