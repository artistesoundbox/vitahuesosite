/*
 * God's Eye View — device heat guard.
 *
 * WHY THIS EXISTS
 * The globe is a full-screen Cesium scene with post-processing that re-renders
 * continuously. On a phone that keeps the GPU (and the battery) busy at full
 * tilt, so the handset gets warm within minutes. Phones do not expose a
 * thermometer to the page, so this file does the two things that can actually
 * be done from outside the app bundle:
 *
 *   1. Render lighter on phone-like devices from the first frame: the scene is
 *      drawn at a capped device-pixel ratio (instead of 3x on a current phone)
 *      and at 30 fps instead of the display refresh rate.
 *   2. Watch the cost of each frame, plus battery drain when the Battery Status
 *      API is available, and say something before the phone gets uncomfortable:
 *      a notice while it is merely warm, and a dialog with "cool down" and
 *      "exit page" once the load has been sustained.
 *
 * It is a site-owned file on purpose: gods-eye-view/ is a build artifact that
 * is re-mirrored from its source repo, so the guard lives outside it.
 *
 * HOW IT HOOKS THE APP WITHOUT A REBUILD
 * Cesium exposes the render budget on the widget itself: `resolutionScale`
 * (multiplied by devicePixelRatio when the canvas is resized) and
 * `targetFrameRate`. The widget instance is not exposed globally, so its render
 * method is wrapped once, before the app module runs, to keep a reference.
 * `devicePixelRatio` itself is deliberately left alone: the app sizes its own
 * world-overlay canvas from it and would drift out of alignment.
 *
 * URL switches: ?heatguard=off disables it, ?heatguard=force runs it on a
 * desktop for testing. window.__gevHeatGuard exposes status/cool/restore/exit.
 */

(function () {
  "use strict";

  var BUDGET = {
    balancedPixelRatio: 1.5, // effective device-pixel ratio at full quality
    coolPixelRatio: 1, // CSS-pixel resolution in low-power mode
    balancedFps: 30,
    coolFps: 24
  };

  var WINDOW_SAMPLES = 90; // ~90 s of one-second samples
  var HIGH_SCORE = 62;
  var MEDIUM_SCORE = 40;
  var HIGH_DWELL_MS = 3 * 60 * 1000;
  var MEDIUM_DWELL_MS = 5 * 60 * 1000;
  var UNATTENDED_MS = 60 * 1000;
  var SNOOZE_MS = 15 * 60 * 1000;
  var WELCOME_SESSION_KEY = "gev-heat-guard-notice";

  var state = {
    widget: null,
    mode: "balanced",
    level: "low",
    score: 0,
    samples: [],
    renders: 0,
    renderMs: 0,
    visibleMs: 0,
    startedAt: 0,
    lastInput: 0,
    lastMetrics: { meanMs: 0, fps: 0, duty: 0, drain: null },
    dismissedUntil: 0,
    hinted: false,
    battery: null,
    batterySamples: [],
    timer: 0,
    styled: false,
    dialog: null,
    dialogKind: null,
    chip: null,
    notice: null,
    noticeTimer: 0,
    welcomeTimer: 0
  };

  try {
    boot();
  } catch (error) {
    if (window.console && console.warn) console.warn("[Heat guard] disabled:", error);
  }

  function boot() {
    var Cesium = window.Cesium;
    if (!Cesium || !Cesium.CesiumWidget || !Cesium.Viewer) return;

    var params = new URLSearchParams(window.location.search);
    if (params.get("heatguard") === "off") return;
    var force = params.get("heatguard") === "force";

    var ua = navigator.userAgent || "";
    var coarse = !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
    var phoneLike =
      /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle/i.test(ua) ||
      (coarse && (navigator.maxTouchPoints || 0) > 1);

    // A desktop GPU with a fan is not the problem this guard exists for.
    if (!phoneLike && !force) return;

    var reduceMotion = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    state.mode = reduceMotion ? "cool" : "balanced";

    instrument(Cesium.CesiumWidget.prototype);
    instrument(Cesium.Viewer.prototype);

    window.__gevHeatGuard = {
      status: status,
      cool: function () {
        coolDown("manual");
        return status();
      },
      restore: function () {
        restore();
        return status();
      },
      // Opens the heat dialog without waiting for the load to build up, so the
      // interface can be checked on a desktop with ?heatguard=force.
      dialog: function (kind) {
        openDialog(kind || "high");
      },
      exit: exitPage
    };
  }

  function instrument(proto) {
    if (!proto || typeof proto.render !== "function") return;
    var original = proto.render;
    if (original.__gevHeatGuardWrapped) return;

    var wrapped = function () {
      var started = performance.now();
      try {
        return original.apply(this, arguments);
      } finally {
        state.renders += 1;
        state.renderMs += performance.now() - started;
        if (!state.widget) adopt(this);
      }
    };
    wrapped.__gevHeatGuardWrapped = true;
    proto.render = wrapped;
  }

  // Called from inside the render call, so the budget is applied from a timer
  // rather than by resizing the canvas mid-frame.
  function adopt(candidate) {
    if (!candidate || !candidate.scene) return;
    if (typeof candidate.resize !== "function") return;
    if (typeof candidate.resolutionScale !== "number") return;
    state.widget = candidate;
    window.setTimeout(function () {
      applyBudget();
      startWatching();
    }, 0);
  }

  function applyBudget() {
    var widget = state.widget;
    if (!widget || (widget.isDestroyed && widget.isDestroyed())) return;
    var cool = state.mode === "cool";
    var dpr = window.devicePixelRatio || 1;
    var cap = cool ? BUDGET.coolPixelRatio : BUDGET.balancedPixelRatio;
    var scale = Math.max(0.25, Math.min(1, cap / dpr));

    try {
      widget.resolutionScale = scale;
      widget.targetFrameRate = cool ? BUDGET.coolFps : BUDGET.balancedFps;
      widget.resize();
    } catch (error) {
      if (window.console && console.warn) console.warn("[Heat guard] could not apply the render budget:", error);
    }
  }

  function startWatching() {
    if (state.timer) return;
    state.startedAt = Date.now();
    state.lastInput = Date.now();
    state.timer = window.setInterval(tick, 1000);
    document.addEventListener("visibilitychange", onVisibilityChange);
    ["pointerdown", "touchstart", "touchmove", "keydown", "wheel"].forEach(function (name) {
      window.addEventListener(name, noteInput, { passive: true, capture: true });
    });
    readBattery();

    if (state.mode === "cool") showChip();
    else showWelcome();
  }

  function noteInput() {
    state.lastInput = Date.now();
  }

  function onVisibilityChange() {
    // Samples taken in a background tab describe nothing; start the window fresh.
    if (document.visibilityState === "hidden") {
      state.samples.length = 0;
      state.renders = 0;
      state.renderMs = 0;
    }
  }

  function tick() {
    var frames = state.renders;
    var total = state.renderMs;
    state.renders = 0;
    state.renderMs = 0;

    if (document.visibilityState === "hidden") return;

    state.visibleMs += 1000;
    state.samples.push({ at: Date.now(), frames: frames, avgMs: frames > 0 ? total / frames : 0 });
    while (state.samples.length > WINDOW_SAMPLES) state.samples.shift();
    evaluate();
  }

  function evaluate() {
    var samples = state.samples;
    if (!state.widget || samples.length < 30) return;

    // Duty is the honest number: how much of each second the GPU spent drawing.
    // It folds frame rate and per-frame cost together, so an on-demand scene that
    // draws rarely scores low even if single frames are expensive.
    var busyMs = 0;
    var totalFrames = 0;
    var activeSamples = 0;
    var activeMs = 0;
    for (var i = 0; i < samples.length; i += 1) {
      totalFrames += samples[i].frames;
      if (samples[i].frames > 0) {
        activeSamples += 1;
        activeMs += samples[i].avgMs;
        busyMs += samples[i].avgMs * samples[i].frames;
      }
    }

    var duty = clamp(busyMs / (samples.length * 1000), 0, 1);
    var meanMs = activeSamples ? activeMs / activeSamples : 0;
    var fps = totalFrames / samples.length;
    var drain = drainPerHour();
    state.lastMetrics = { meanMs: meanMs, fps: fps, duty: duty, drain: drain };

    var score = 0;
    score += clamp((duty - 0.1) / 0.5, 0, 1) * 58;
    score += clamp((meanMs - 3) / 16, 0, 1) * 14;
    if (drain !== null) score += clamp((drain - 6) / 26, 0, 1) * 26;
    if (state.battery && state.battery.charging && duty >= 0.25) score += 4;
    state.score = Math.round(clamp(score, 0, 100));

    var now = Date.now();

    if (state.score >= HIGH_SCORE && state.visibleMs >= HIGH_DWELL_MS) {
      state.level = "high";
      if (state.mode === "cool") {
        if (now > state.dismissedUntil) openDialog("critical");
        return;
      }
      if (now - state.lastInput >= UNATTENDED_MS) {
        coolDown("auto");
        return;
      }
      if (now > state.dismissedUntil) openDialog("high");
      return;
    }

    if (state.score >= MEDIUM_SCORE && state.visibleMs >= MEDIUM_DWELL_MS) {
      state.level = "medium";
      if (state.mode !== "cool" && !state.hinted && now > state.dismissedUntil) {
        state.hinted = true;
        showNotice(
          "This 3D globe is heavy on a phone and yours is running warm. " +
            "If it starts to feel hot, drop it to low power or leave the page, and don't leave it running unattended.",
          13000
        );
      }
      return;
    }

    state.level = "low";
  }

  function coolDown(source) {
    if (state.mode === "cool") return;
    state.mode = "cool";
    state.samples.length = 0;
    state.visibleMs = 0;
    state.dismissedUntil = Date.now() + SNOOZE_MS;
    applyBudget();
    hideDialog();
    showChip();

    if (source === "auto") {
      showNotice(
        "Low-power rendering on: the globe had been at full load while nobody touched the phone. " +
          "Tap the COOL chip to restore full quality, or exit the page.",
        12000
      );
    }
  }

  function restore() {
    state.mode = "balanced";
    state.samples.length = 0;
    state.visibleMs = 0;
    state.dismissedUntil = Date.now() + SNOOZE_MS;
    applyBudget();
    hideChip();
    hideDialog();
  }

  function exitPage() {
    try {
      if (state.widget) state.widget.useDefaultRenderLoop = false;
    } catch (error) {}
    teardown();

    // Leave the site rather than this one view. A back step is the honest
    // "exit" when the visitor arrived from somewhere; otherwise go to the
    // site root, one level up from this page.
    if (window.history.length > 1) {
      window.history.back();
      window.setTimeout(function () {
        window.location.assign("../");
      }, 600);
      return;
    }
    window.location.assign("../");
  }

  function teardown() {
    if (state.timer) window.clearInterval(state.timer);
    state.timer = 0;
    window.clearTimeout(state.noticeTimer);
    window.clearTimeout(state.welcomeTimer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    [state.chip, state.notice, state.dialog].forEach(function (node) {
      if (node && node.parentNode) node.parentNode.removeChild(node);
    });
    if (document.body) document.body.classList.remove("gev-heat-dialog-open");
    state.chip = null;
    state.notice = null;
    state.dialog = null;
  }

  function status() {
    return {
      mode: state.mode,
      level: state.level,
      score: state.score,
      resolutionScale: state.widget ? state.widget.resolutionScale : null,
      targetFrameRate: state.widget ? state.widget.targetFrameRate : null,
      devicePixelRatio: window.devicePixelRatio || 1,
      meanMs: Math.round(state.lastMetrics.meanMs * 10) / 10,
      fps: Math.round(state.lastMetrics.fps),
      duty: Math.round((state.lastMetrics.duty || 0) * 100) / 100,
      drainPerHour: state.lastMetrics.drain === null ? null : Math.round(state.lastMetrics.drain),
      visibleSeconds: Math.round(state.visibleMs / 1000)
    };
  }

  /* ---------------------------------------------------------------- battery */

  function readBattery() {
    if (typeof navigator.getBattery !== "function") return;
    navigator
      .getBattery()
      .then(function (manager) {
        state.battery = manager;
        recordBattery();
        manager.addEventListener("levelchange", recordBattery);
        manager.addEventListener("chargingchange", recordBattery);
      })
      .catch(function () {});
  }

  function recordBattery() {
    if (!state.battery) return;
    state.batterySamples.push({
      at: Date.now(),
      level: state.battery.level,
      charging: state.battery.charging
    });
    while (state.batterySamples.length > 60) state.batterySamples.shift();
  }

  // Percent per hour, while discharging, over at least a few minutes of data.
  function drainPerHour() {
    var samples = state.batterySamples;
    if (!samples || samples.length < 2) return null;
    var now = Date.now();
    var recent = samples.filter(function (sample) {
      return now - sample.at < 15 * 60 * 1000;
    });
    if (recent.length < 2) return null;
    var first = recent[0];
    var last = recent[recent.length - 1];
    if (first.charging || last.charging) return null;
    var hours = (last.at - first.at) / 3600000;
    if (hours < 0.06) return null;
    var drop = (first.level - last.level) * 100;
    if (drop <= 0) return null;
    return drop / hours;
  }

  /* ---------------------------------------------------------------- interface */

  function ensureStyles() {
    if (state.styled || !document.head) return;
    state.styled = true;
    var style = document.createElement("style");
    style.id = "gev-heat-guard-style";
    style.textContent = [
      // The class rules below set display, which would otherwise beat the UA
      // [hidden] rule and leave a "hidden" element on screen.
      ".gev-heat-chip[hidden],.gev-heat-backdrop[hidden],.gev-heat-dialog[hidden],.gev-heat-notice[hidden]{display:none!important}",
      ".gev-heat-chip{position:fixed;left:12px;bottom:12px;z-index:258;display:inline-flex;align-items:center;gap:6px;",
      "padding:5px 9px;border:1px solid rgba(0,212,255,.38);border-radius:999px;background:rgba(6,14,22,.84);",
      "color:#9fe8ff;font-family:var(--font-mono,'JetBrains Mono',monospace);font-size:9px;letter-spacing:.14em;",
      "text-transform:uppercase;cursor:pointer;-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}",
      ".gev-heat-chip:hover{border-color:rgba(0,212,255,.7);color:#dff7ff}",
      ".gev-heat-notice{position:fixed;left:50%;bottom:calc(env(safe-area-inset-bottom,0px) + 104px);",
      "transform:translate(-50%,12px);z-index:262;width:min(430px,calc(100vw - 24px));padding:11px 13px;",
      "border:1px solid rgba(0,212,255,.3);border-radius:10px;background:rgba(6,14,22,.94);color:#e8eaed;",
      "font-family:var(--font-sans,'Inter',sans-serif);font-size:12px;line-height:1.45;opacity:0;visibility:hidden;",
      "transition:opacity .25s ease,transform .25s ease;-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);",
      "box-shadow:0 18px 46px rgba(0,0,0,.5)}",
      ".gev-heat-notice.visible{opacity:1;visibility:visible;transform:translate(-50%,0)}",
      ".gev-heat-notice strong{display:block;margin-bottom:4px;font-family:var(--font-mono,'JetBrains Mono',monospace);",
      "font-size:9px;letter-spacing:.18em;text-transform:uppercase;color:#00d4ff;font-weight:600}",
      ".gev-heat-backdrop{position:fixed;inset:0;z-index:520;display:grid;place-items:center;padding:18px;",
      "background:rgba(2,6,10,.62);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px)}",
      ".gev-heat-dialog{width:min(430px,100%);max-height:calc(100dvh - 36px);overflow:auto;padding:18px 18px 14px;",
      "border:1px solid rgba(255,176,32,.42);border-radius:14px;background:linear-gradient(180deg,rgba(26,15,6,.97),rgba(8,10,14,.97));",
      "color:#e8eaed;font-family:var(--font-sans,'Inter',sans-serif);box-shadow:0 24px 70px rgba(0,0,0,.65)}",
      ".gev-heat-kicker{display:block;font-family:var(--font-mono,'JetBrains Mono',monospace);font-size:9px;",
      "letter-spacing:.2em;text-transform:uppercase;color:#ffb020}",
      ".gev-heat-dialog h2{margin:6px 0 8px;font-family:var(--font-mono,'JetBrains Mono',monospace);font-size:17px;",
      "font-weight:600;letter-spacing:.04em;line-height:1.25;color:#fff}",
      ".gev-heat-dialog p{margin:0 0 10px;font-size:12.5px;line-height:1.5;color:rgba(232,234,237,.82)}",
      ".gev-heat-readout{display:block;margin:0 0 12px;padding:7px 9px;border:1px solid rgba(255,255,255,.09);",
      "border-radius:8px;background:rgba(255,255,255,.04);font-family:var(--font-mono,'JetBrains Mono',monospace);",
      "font-size:10px;letter-spacing:.06em;color:#9fe8ff}",
      ".gev-heat-actions{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px}",
      ".gev-heat-actions button{flex:1 1 128px;min-height:40px;padding:9px 12px;border-radius:9px;cursor:pointer;",
      "border:1px solid rgba(255,176,32,.5);background:rgba(255,176,32,.14);color:#ffd79a;",
      "font-family:var(--font-mono,'JetBrains Mono',monospace);font-size:11px;letter-spacing:.08em;text-transform:uppercase}",
      ".gev-heat-actions button:hover{background:rgba(255,176,32,.24)}",
      ".gev-heat-actions button.ghost{border-color:rgba(255,255,255,.16);background:transparent;color:rgba(232,234,237,.6)}",
      ".gev-heat-actions button.primary{border-color:rgba(255,86,64,.62);background:rgba(255,86,64,.18);color:#ffc4ba}",
      ".gev-heat-foot{margin:0;font-size:10px;line-height:1.4;color:rgba(232,234,237,.42)}",
      "body.gev-heat-dialog-open{overflow:hidden}"
    ].join("");
    document.head.appendChild(style);
  }

  function showNotice(message, duration) {
    if (!document.body) {
      // This script loads in <head>, so the first frame can beat the body.
      document.addEventListener(
        "DOMContentLoaded",
        function () {
          showNotice(message, duration);
        },
        { once: true }
      );
      return;
    }
    ensureStyles();
    if (!state.notice) {
      state.notice = document.createElement("div");
      state.notice.className = "gev-heat-notice";
      state.notice.setAttribute("role", "status");
      state.notice.setAttribute("aria-live", "polite");
      document.body.appendChild(state.notice);
    }
    state.notice.textContent = "";
    var kicker = document.createElement("strong");
    kicker.textContent = "Thermal guard";
    state.notice.appendChild(kicker);
    state.notice.appendChild(document.createTextNode(message));
    state.notice.classList.add("visible");

    window.clearTimeout(state.noticeTimer);
    state.noticeTimer = window.setTimeout(function () {
      if (state.notice) state.notice.classList.remove("visible");
    }, duration || 12000);
  }

  function showWelcome() {
    if (!document.body) return;
    var seen = false;
    try {
      seen = window.sessionStorage.getItem(WELCOME_SESSION_KEY) === "1";
    } catch (error) {}
    if (seen) return;
    try {
      window.sessionStorage.setItem(WELCOME_SESSION_KEY, "1");
    } catch (error) {}

    var dpr = window.devicePixelRatio || 1;
    var cap = Math.min(BUDGET.balancedPixelRatio, dpr).toFixed(2);
    showNotice(
      "Phone mode: this 3D globe is drawn at " +
        cap +
        "x resolution and " +
        BUDGET.balancedFps +
        " fps instead of full, to keep the GPU cooler. It can still warm the phone: if it feels hot, drop it to low power or leave the page, and don't leave it running unattended.",
      14000
    );
  }

  function showChip() {
    if (!document.body) {
      document.addEventListener(
        "DOMContentLoaded",
        function () {
          showChip();
        },
        { once: true }
      );
      return;
    }
    ensureStyles();
    if (!state.chip) {
      state.chip = document.createElement("button");
      state.chip.type = "button";
      state.chip.className = "gev-heat-chip";
      state.chip.addEventListener("click", function () {
        restore();
      });
      document.body.appendChild(state.chip);
    }
    state.chip.textContent = "Cool mode · 1x · " + BUDGET.coolFps + " fps · tap to restore";
    state.chip.setAttribute("aria-label", "Low-power rendering is on. Activate to restore full quality.");
    state.chip.hidden = false;
  }

  function hideChip() {
    if (state.chip) state.chip.hidden = true;
  }

  function buildDialog() {
    ensureStyles();
    var backdrop = document.createElement("div");
    backdrop.className = "gev-heat-backdrop";
    backdrop.hidden = true;
    backdrop.setAttribute("role", "presentation");

    var dialog = document.createElement("div");
    dialog.className = "gev-heat-dialog";
    dialog.setAttribute("role", "alertdialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-labelledby", "gev-heat-title");
    dialog.setAttribute("aria-describedby", "gev-heat-body gev-heat-more");
    dialog.tabIndex = -1;

    var kicker = document.createElement("span");
    kicker.className = "gev-heat-kicker";
    kicker.textContent = "Thermal guard · estimated";

    var title = document.createElement("h2");
    title.id = "gev-heat-title";

    var body = document.createElement("p");
    body.id = "gev-heat-body";

    var more = document.createElement("p");
    more.id = "gev-heat-more";

    var readout = document.createElement("span");
    readout.className = "gev-heat-readout";

    var actions = document.createElement("div");
    actions.className = "gev-heat-actions";

    var primary = document.createElement("button");
    primary.type = "button";
    primary.setAttribute("data-heat-primary", "");
    primary.className = "primary";

    var cool = document.createElement("button");
    cool.type = "button";
    cool.addEventListener("click", function () {
      coolDown("manual");
    });

    var later = document.createElement("button");
    later.type = "button";
    later.className = "ghost";
    later.textContent = "Not now";
    later.addEventListener("click", function () {
      state.dismissedUntil = Date.now() + SNOOZE_MS;
      hideDialog();
    });

    var foot = document.createElement("p");
    foot.className = "gev-heat-foot";
    foot.textContent =
      "Estimated from frame timing and battery drain; a phone does not expose a real temperature. " +
      "Low power draws the globe at 1x resolution and " + BUDGET.coolFps + " fps.";

    actions.appendChild(primary);
    actions.appendChild(cool);
    actions.appendChild(later);
    dialog.appendChild(kicker);
    dialog.appendChild(title);
    dialog.appendChild(body);
    dialog.appendChild(more);
    dialog.appendChild(readout);
    dialog.appendChild(actions);
    dialog.appendChild(foot);
    backdrop.appendChild(dialog);

    backdrop.addEventListener("keydown", onDialogKeydown);
    dialog.addEventListener("keydown", trapFocus);
    document.body.appendChild(backdrop);
    document.body.classList.add("gev-heat-dialog-open");

    state.dialog = backdrop;
    state.dialogKind = null;
  }

  function fillDialog(kind) {
    var dialog = state.dialog;
    if (!dialog) return;
    var title = dialog.querySelector("#gev-heat-title");
    var body = dialog.querySelector("#gev-heat-body");
    var more = dialog.querySelector("#gev-heat-more");
    var readout = dialog.querySelector(".gev-heat-readout");
    var primary = dialog.querySelector("[data-heat-primary]");
    var cool = dialog.querySelector(".gev-heat-actions button:not(.primary):not(.ghost)");
    var minutes = Math.max(1, Math.round(state.visibleMs / 60000));

    if (kind === "critical") {
      title.textContent = "Still running hot";
      body.textContent =
        "Low power is on, but this page has held the GPU for " +
        minutes +
        " minutes and the phone is still working hard. Leaving the page is the reliable way for it to cool down.";
      more.textContent =
        "Take the phone out of a pocket or off a charger before you keep using it, and don't leave this view running where you can't feel it warming up.";
      primary.textContent = "Exit page";
      primary.onclick = exitPage;
      cool.textContent = "Keep cooling";
      cool.onclick = function () {
        state.dismissedUntil = Date.now() + SNOOZE_MS;
        applyBudget();
        hideDialog();
      };
    } else {
      title.textContent = "This page is heating your phone";
      body.textContent =
        "God's Eye View draws a full-screen 3D globe continuously, which keeps the phone's GPU busy. It has been at it for about " +
        minutes +
        " minutes, and handsets warm up under that load.";
      more.textContent =
        "Cool it down and keep watching, or leave the page. Don't leave it running unattended, in a pocket or on a charger, where you can't feel it getting warm.";
      primary.textContent = "Cool down & stay";
      primary.onclick = function () {
        coolDown("manual");
      };
      cool.textContent = "Exit page";
      cool.onclick = exitPage;
    }

    var metrics = state.lastMetrics;
    var line =
      "GPU duty ≈ " +
      Math.round((metrics.duty || 0) * 100) +
      "% · " +
      metrics.meanMs.toFixed(1) +
      " ms/frame · " +
      Math.round(metrics.fps) +
      " fps";
    if (metrics.drain !== null) line += " · battery −" + Math.round(metrics.drain) + "%/h";
    readout.textContent = line;
  }

  function openDialog(kind) {
    if (!document.body) {
      document.addEventListener(
        "DOMContentLoaded",
        function () {
          openDialog(kind);
        },
        { once: true }
      );
      return;
    }
    if (!state.dialog) buildDialog();
    if (state.dialogKind === kind && !state.dialog.hidden) return;
    fillDialog(kind);
    state.dialogKind = kind;
    state.dialog.hidden = false;
    document.body.classList.add("gev-heat-dialog-open");
    var primary = state.dialog.querySelector("[data-heat-primary]");
    if (primary && primary.focus) primary.focus({ preventScroll: true });
  }

  function hideDialog() {
    if (!state.dialog) return;
    state.dialog.hidden = true;
    state.dialogKind = null;
    if (document.body) document.body.classList.remove("gev-heat-dialog-open");
  }

  function onDialogKeydown(event) {
    if (event.key === "Escape") {
      state.dismissedUntil = Date.now() + SNOOZE_MS;
      hideDialog();
    }
  }

  // Keep Tab inside the alert, since the page behind it stays inert.
  function trapFocus(event) {
    if (event.key !== "Tab" || !state.dialog) return;
    var focusable = state.dialog.querySelectorAll("button");
    if (!focusable.length) return;
    var first = focusable[0];
    var last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }
})();
