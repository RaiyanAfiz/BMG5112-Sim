// Wires the controls to the model and the three views (port of app.py).
(function (H) {
  "use strict";

  const model = new H.ClassicalHillModel();
  const $ = (id) => document.getElementById(id);

  // Same ranges, steps and defaults as the Python app.
  // `step` is the slider resolution; `spinStep` (if set) is the number box's arrow step.
  const CONTROLS = {
    F0:   { min: 100,  max: 2000, step: 0.01, decimals: 2, spinStep: 10 },    // N
    Vmax: { min: 1,    max: 20,   step: 0.01, decimals: 2, spinStep: 0.1 },   // L0/s
    k:    { min: 0.05, max: 1.0,  step: 0.01, decimals: 2 },
    v:    { min: 0,    max: 100,  step: 1,    decimals: 1 },                  // % of Vmax
  };

  const defaults = H.CONDITION_PRESETS.average;
  const state = { F0: defaults.F0, Vmax: defaults.Vmax, k: defaults.k, v: 20, showPower: true };

  const canvases = { fv: $("fv-canvas"), sarc: $("sarc-canvas"), arm: $("arm-canvas") };
  const readouts = { vmax: $("ro-vmax"), k: $("ro-k"), F: $("ro-F"), v: $("ro-v"), P: $("ro-P") };

  // ---- Linked slider + number box -------------------------------------------
  function showValue(key) {
    const c = CONTROLS[key];
    $(`${key}-range`).value = String(state[key]);
    $(`${key}-num`).value = state[key].toFixed(c.decimals);
  }

  function setValue(key, raw) {
    const c = CONTROLS[key];
    const val = Number(H.clip(Number(raw), c.min, c.max).toFixed(c.decimals));
    if (!Number.isFinite(val)) return false;
    state[key] = val;
    return true;
  }

  Object.keys(CONTROLS).forEach((key) => {
    const c = CONTROLS[key];
    const range = $(`${key}-range`);
    const num = $(`${key}-num`);
    [range, num].forEach((el) => {
      el.min = c.min;
      el.max = c.max;
    });
    range.step = c.step;
    num.step = c.spinStep || c.step;

    range.addEventListener("input", () => {
      if (setValue(key, range.value)) {
        num.value = state[key].toFixed(c.decimals);
        paramsChanged();
      }
    });
    // While typing: apply only values that are already in range
    num.addEventListener("input", () => {
      const v = Number(num.value);
      if (num.value !== "" && Number.isFinite(v) && v >= c.min && v <= c.max && setValue(key, v)) {
        range.value = String(state[key]);
        paramsChanged();
      }
    });
    // On commit (Enter / blur / spinner): clamp and tidy the display
    num.addEventListener("change", () => {
      if (!setValue(key, num.value === "" ? state[key] : num.value)) return;
      num.value = state[key].toFixed(c.decimals);
      range.value = String(state[key]);
      paramsChanged();
    });
  });

  // ---- Muscle condition presets ---------------------------------------------
  const conditionBox = $("conditions");
  Object.entries(H.CONDITION_PRESETS).forEach(([key, preset]) => {
    const label = document.createElement("label");
    label.className = "radio";
    label.title = preset.tooltip;
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "condition";
    input.value = key;
    input.checked = key === "average";
    // "click" also fires when re-clicking the selected option, which resets any
    // manual edits back to that preset (same as the Python app).
    input.addEventListener("click", () => applyCondition(key));
    label.append(input, document.createTextNode(" " + preset.label));
    conditionBox.append(label);
  });

  function applyCondition(key) {
    const p = H.CONDITION_PRESETS[key];
    setValue("F0", p.F0);
    setValue("Vmax", p.Vmax);
    setValue("k", p.k);
    ["F0", "Vmax", "k"].forEach(showValue);
    paramsChanged();
  }

  $("power-check").addEventListener("change", (e) => {
    state.showPower = e.target.checked;
    scheduleUpdate();
  });

  // ---- Arm animation ----------------------------------------------------------
  // The forearm lifts from horizontal to ARM_LIFT_RAD, drops back, pauses and repeats.
  // Lift speed follows the real joint speed for the operating velocity:
  //   angular speed = shortening velocity / moment arm,
  // slowed down by SLOWDOWN so it can be followed by eye.
  // Velocities are in optimal fibre lengths per second (L0/s), so they are turned
  // into mm/s with a typical biceps optimal fibre length first.
  const MUSCLE_L0_MM = 116;   // biceps optimal fibre length (about 11.6 cm)
  const MOMENT_ARM_MM = 40;   // biceps moment arm at the elbow (about 4 cm)
  const SLOWDOWN = 10;
  const RETURN_S = 0.5;       // lowering back down (not part of the model)
  const HOLD_S = 0.3;         // pause at the bottom before the next lift

  const anim = { playing: false, alpha: 0, phase: "lift", t: 0, last: null, raf: 0 };
  const playBtn = $("arm-play");
  let armArgs = null;         // latest [contractionRatio, FOp, F0, vOp] from update()

  function armPose() {
    return { alpha: anim.alpha, returning: anim.phase !== "lift", slowdown: anim.playing ? SLOWDOWN : 0 };
  }

  function drawArmNow() {
    if (armArgs) H.drawArm(canvases.arm, ...armArgs, armPose());
  }

  function step(dt) {
    const vOp = armArgs ? armArgs[3] : 0;
    const omega = (vOp * MUSCLE_L0_MM) / MOMENT_ARM_MM / SLOWDOWN;   // rad/s
    if (anim.phase === "lift") {
      if (omega <= 0) return;                       // isometric: no movement
      anim.alpha += omega * dt;
      if (anim.alpha >= H.ARM_LIFT_RAD) {
        anim.alpha = H.ARM_LIFT_RAD;
        anim.phase = "return";
        anim.t = 0;
      }
    } else if (anim.phase === "return") {
      anim.t += dt;
      const u = Math.min(anim.t / RETURN_S, 1);
      anim.alpha = H.ARM_LIFT_RAD * (1 - u * u * (3 - 2 * u));   // smooth ease
      if (u >= 1) {
        anim.phase = "hold";
        anim.t = 0;
      }
    } else {
      anim.t += dt;
      if (anim.t >= HOLD_S) {
        anim.phase = "lift";
        anim.t = 0;
      }
    }
  }

  function frame(now) {
    // First frame only sets the clock. Clamp so a stale timestamp can't go backwards,
    // and cap the step after a background tab.
    const dt = anim.last === null ? 0 : H.clip((now - anim.last) / 1000, 0, 0.1);
    anim.last = now;
    step(dt);
    drawArmNow();
    anim.raf = requestAnimationFrame(frame);
  }

  function setPlaying(on) {
    anim.playing = on;
    cancelAnimationFrame(anim.raf);
    if (on) {
      anim.last = null;
      anim.raf = requestAnimationFrame(frame);
    }
    playBtn.setAttribute("aria-pressed", String(on));
    playBtn.setAttribute("aria-label", on ? "Pause arm animation" : "Play arm animation");
    playBtn.title = on ? "Pause" : "Play";
    playBtn.classList.toggle("is-playing", on);
    drawArmNow();
  }

  /** Stops the animation and puts the arm back at the start position. */
  function stopAnimation() {
    anim.alpha = 0;
    anim.phase = "lift";
    anim.t = 0;
    if (anim.playing) setPlaying(false);
  }

  playBtn.addEventListener("click", () => setPlaying(!anim.playing));

  /** Any slider, number box or preset change stops the animation, then redraws. */
  function paramsChanged() {
    stopAnimation();
    scheduleUpdate();
  }

  // ---- Simulation update -----------------------------------------------------
  function update() {
    const params = { F0: state.F0, Vmax: state.Vmax, k: state.k };
    const vMax = model.getVmax(params);
    const vOp = (state.v / 100) * vMax;
    const FOp = model.evaluateForce(vOp, params);
    const POp = FOp * vOp;
    const contractionRatio = vMax > 0 ? vOp / vMax : 0;

    // Only numbers are inserted, so innerHTML is safe here (needed for the subscripts)
    const L0s = "L<sub>0</sub>/s";
    readouts.vmax.innerHTML = `${H.fmt(vMax, 2)} ${L0s}`;
    readouts.k.textContent = H.fmt(params.k, 2);
    readouts.F.textContent = `${H.fmt(FOp, 2)} N`;
    readouts.v.innerHTML = `${H.fmt(vOp, 2)} ${L0s}`;
    readouts.P.innerHTML = `${H.fmt(POp, 1)} N·${L0s}`;

    H.drawForceVelocity(canvases.fv, model, params, vOp, state.showPower);
    H.drawSarcomere(canvases.sarc, contractionRatio, FOp, params.F0);
    armArgs = [contractionRatio, FOp, params.F0, vOp];
    drawArmNow();
  }

  let pending = false;
  function scheduleUpdate() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      update();
    });
  }

  // Redraw on resize
  if ("ResizeObserver" in window) {
    const ro = new ResizeObserver(scheduleUpdate);
    Object.values(canvases).forEach((c) => ro.observe(c));
  } else {
    window.addEventListener("resize", scheduleUpdate);
  }

  Object.keys(CONTROLS).forEach(showValue);
  $("power-check").checked = state.showPower;
  update();

  H.app = { state, update, applyCondition, model, anim, setPlaying };
})(window.HillSim);
