// The Connect window: how the printer connects, getting it ready, connecting, and checking what was found.
// It only shows the steps. app.js does the connecting.
(() => {
  "use strict";
  const TP = (globalThis.WebThermalPrint ??= {});
  const $ = (id) => document.getElementById(id);
  const STORE_WAY = "tp.way"; // how the last printer connected, so next time starts from there

  const TITLES = {
    how: "How does your printer connect?",
    ready: { bluetooth: "Get your printer ready", usb: "Plug your printer in", serial: "Get your printer ready" },
    busy: "Connecting",
    choose: "Which printer is this?",
    done: "Printer connected",
  };
  const PART = { how: 1, ready: 2, busy: 2, choose: 2, done: 3 };

  // ways: { bluetooth, usb, serial }, true for those this browser has.
  // connect(way, { all }) resolves to { ok, warning }, { cancelled } or { error }.
  // details() describes the connected printer, or is null. onDone(purpose) runs when the last step is
  // finished with its main button, and purpose is what open() was given.
  function createConnectWindow({ ways, connect, details, onDone }) {
    const dialog = $("connect-dialog");
    const usable = Object.keys(ways).filter((way) => ways[way]);
    let step = "", way = null;
    let purpose = null; // "print" when the window was opened by pressing Print
    let settle = null; // answers choose()
    let guided = false; // whether someone is going through the steps, rather than looking or being asked one thing

    // first: what gets the keyboard if the window opens on this step. After that it goes to the title, which
    // tells screen reader users about the new step.
    function show(next, first = $("connect-title")) {
      const focus = dialog.open ? $("connect-title") : first;
      step = next;
      for (const section of dialog.querySelectorAll("[data-step]")) section.hidden = section.dataset.step !== step;
      for (const part of dialog.querySelectorAll("[data-for]")) part.hidden = part.dataset.for !== way;
      $("connect-title").textContent = TITLES[step][way] ?? TITLES[step];
      $("connect-step").textContent = guided ? `Step ${PART[step]} of 3` : "";
      $("connect-back").hidden = usable.length < 2;
      if (step === "done") fill();
      if (!dialog.open) dialog.showModal();
      focus.focus();
    }

    function fill() {
      const found = details();
      if (!found) return;
      for (const key of ["name", "model", "paper"]) $(`connected-${key}`).textContent = found[key];
      $("small-packets-field").hidden = !found.bluetooth;
      $("connect-done").textContent = purpose === "print" ? "Print" : "Done";
    }

    function ready(message = "") {
      show("ready", $("connect-go"));
      $("connect-error").textContent = message;
    }

    function open(why = null) {
      purpose = why;
      guided = !details();
      $("connected-warning").textContent = "";
      $("connect-help").open = false;
      if (!guided) { show("done", $("connect-done")); return; }
      let last = null;
      try { last = localStorage.getItem(STORE_WAY); } catch { /* storage unavailable */ }
      way = usable.includes(last) ? last : usable.length === 1 ? usable[0] : null;
      if (way) ready();
      else show("how", dialog.querySelector(".way:not([hidden])") ?? $("connect-close"));
    }

    async function go(options) {
      const chosen = way;
      $("connect-error").textContent = "";
      const answer = connect(chosen, options); // straight away, because browsers only show their list right after a click
      show("busy");
      const { ok, warning, cancelled, error } = await answer;
      if (ok) {
        try { localStorage.setItem(STORE_WAY, chosen); } catch { /* storage unavailable */ }
      }
      if (!dialog.open) return; // closed in the meantime; the page says how it went
      if (ok) {
        show("done");
        $("connected-warning").textContent = warning ?? "";
      } else {
        if (cancelled) $("connect-help").open = true;
        ready(error ?? "");
      }
    }

    // Says what's happening while connecting.
    const tell = (text) => { $("connect-status").textContent = text; };

    // Asks which of these models it is. Resolves to null if the window is closed instead.
    function choose(name, models, describe) {
      if (!dialog.open) guided = false;
      $("choose-prompt").textContent = `More than one model uses the name “${name}”. Pick the one that matches yours. This page will remember it.`;
      $("choose-list").replaceChildren(...models.map((model) => {
        const item = document.createElement("li");
        item.append(TP.option(model.label, describe(model), () => { answer(model); show("busy"); }));
        return item;
      }));
      show("choose");
      return new Promise((resolve) => { settle = resolve; });
    }
    function answer(model) {
      settle?.(model);
      settle = null;
    }

    // Call this when the printer changes, so an open window never shows one that's gone.
    function update(message = "") {
      if (!dialog.open || step !== "done") return;
      if (details()) fill();
      else if (way) ready(message || "The printer disconnected.");
      else dialog.close();
    }

    for (const button of dialog.querySelectorAll("[data-way]")) {
      button.parentElement.hidden = button.hidden = !ways[button.dataset.way];
      button.addEventListener("click", () => {
        way = button.dataset.way;
        ready();
      });
    }
    $("no-ways").hidden = usable.length > 0;
    $("which-way").hidden = !ways.bluetooth || usable.length < 2;
    $("connect-back").addEventListener("click", () => { way = null; show("how"); });
    $("connect-go").addEventListener("click", () => go());
    $("connect-all").addEventListener("click", () => go({ all: true }));
    $("connect-close").addEventListener("click", () => dialog.close());
    $("connect-done").addEventListener("click", () => {
      dialog.close();
      onDone(purpose);
    });
    dialog.addEventListener("close", () => answer(null));

    return { open, choose, tell, update, close: () => dialog.close() };
  }

  // A button in a list of choices, with a title and a line about it.
  TP.option = (title, about, onClick) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "model-option";
    const [strong, hint] = [document.createElement("strong"), document.createElement("span")];
    strong.textContent = title;
    hint.className = "hint";
    hint.textContent = about;
    button.append(strong, hint);
    button.addEventListener("click", onClick);
    return button;
  };

  TP.createConnectWindow = createConnectWindow;
})();
