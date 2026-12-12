/**
 * The original recording under the tab: play one midiCVT stem in time.
 *
 * midiCVT writes, beside a tab, the real time of every beat of the tab
 * (`<song>.sync.json`) and the song and its stems as MP3 (`<song>.stems/`).
 * The tab plays at one steady tempo; the band did not. So the stem plays in
 * its own <audio> element and follows the tab's cursor through the beat map:
 * alphaTab's tick position gives the sheet beat (960 ticks per beat), the
 * map gives the time in the recording.
 *
 * alphaTab's own backing-track mode cannot be used: it silences the
 * synthesizer, and the point is to hear the tab and the recording together.
 *
 * Keeping in time: every 200 ms the stem's position is compared with where
 * the map says it should be. Small errors are pulled in by nudging the
 * playback rate (up to 8%, or 25% just after a start); errors over 400 ms
 * (a seek, a loop starting over) jump. At the end of the empty first bar,
 * a timer starts the stem at the exact moment the recording begins. While the cursor does not move (count-in, pause), the stem
 * waits at the cursor. Measured in the spike: 21-29 ms average error at
 * full speed, at half speed and in a loop.
 *
 * Only for songs from the server (the static site and the browser library
 * have no recordings). A recording cannot be transposed, so transpose is
 * held at +0 while one plays (conductor.holdTranspose). A chosen stem gets
 * an "Original" row at the top of the Tracks list: its own volume and mute.
 */
(function () {
  const Guitarz = (window.Guitarz = window.Guitarz || {});

  const wrap = document.getElementById("stem-wrap");
  const menu = document.getElementById("stem");
  const tabVol = document.getElementById("tabvol");
  const row = document.getElementById("stem-row");
  const rowLabel = document.getElementById("stem-label");
  const rowMute = document.getElementById("stem-mute");
  const rowVol = document.getElementById("stem-vol");

  /** localStorage keys: the chosen stem and the tab's volume (0-100). */
  const STEM_KEY = "guitarz.stem";
  const VOLUME_KEY = "guitarz.tabVolume";
  /** localStorage key: the recording's own volume (0-100). */
  const STEM_VOLUME_KEY = "guitarz.stemVolume";
  /** alphaTab MIDI resolution: ticks per quarter-note beat. */
  const TICKS_PER_BEAT = 960;
  /** How often to compare the stem with the cursor, in milliseconds. */
  const CHECK_MS = 200;
  /** Errors above this many seconds jump instead of being pulled in. */
  const JUMP_S = 0.4;
  /** Largest playback-rate nudge right after a start (25%). */
  const SETTLE_NUDGE = 0.25;
  /** How many checks after a start may use SETTLE_NUDGE. */
  const SETTLE_CHECKS = 8;
  /** Largest playback-rate nudge while pulling in (8%). */
  const MAX_NUDGE = 0.08;
  /** Menu labels, by stem name. */
  const LABELS = {
    mix: "Whole song", guitar: "Guitar", bass: "Bass", drums: "Drums",
    vocals: "Vocals", piano: "Piano", other: "Other",
  };

  const audio = new Audio();
  audio.preload = "auto";
  // Slow practice keeps the pitch (Safari still knows the prefixed name).
  audio.preservesPitch = true;
  audio.webkitPreservesPitch = true;

  /**
   * The recording's volume control: audio element -> gain -> speakers.
   *
   * iPads ignore an audio element's volume property, so the volume goes
   * through a Web Audio gain instead, which works everywhere. Built on
   * first use, from a user action (choosing a stem), as browsers require
   * for audio.
   */
  let graph = null;
  let muted = false;

  /**
   * Get the recording's gain node, building the audio graph on first use.
   *
   * @returns {GainNode} the gain the recording plays through.
   */
  function gain() {
    if (!graph) {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const node = ctx.createGain();
      ctx.createMediaElementSource(audio).connect(node).connect(ctx.destination);
      graph = { ctx, node };
      applyVolume();
    }
    return graph.node;
  }

  /** Wake the audio graph up after a suspend (browsers do this on idle). */
  function resume() {
    if (graph && graph.ctx.state !== "running") graph.ctx.resume().catch(() => {});
  }

  /** Push the row's volume and mute into the gain. */
  function applyVolume() {
    if (graph) graph.node.gain.value = muted ? 0 : rowVol.value / 100;
    rowMute.classList.toggle("on", muted);
  }

  /**
   * Module state.
   *
   * @property {object|null} api - the AlphaTabApi.
   * @property {string|null} song - server path of the song with a recording.
   * @property {number[]|null} beats - recording time (s) of each sheet beat.
   * @property {number} token - bumped on every song change, so a late fetch
   *           for an older song is dropped.
   * @property {boolean} playing - alphaTab is playing.
   * @property {number} lastCheck - performance.now() of the last comparison.
   * @property {number} lastTick - tick at the last comparison.
   * @property {boolean} seeking - a jump is under way (wait for "seeked").
   * @property {number} settle - checks left that may use SETTLE_NUDGE.
   * @property {number} startTimer - timer that starts the stem after bar 1.
   * @property {string|null} url - object URL of the loaded stem.
   */
  const state = {
    api: null, song: null, beats: null, token: 0, playing: false,
    lastCheck: 0, lastTick: -1, seeking: false, settle: 0, startTimer: 0, url: null,
  };

  /**
   * Read a saved preference; storage may throw in private windows.
   *
   * @param {string} key - localStorage key.
   * @returns {string|null} the saved value, or null.
   */
  function load(key) {
    try {
      return localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  /**
   * Save a preference (best effort).
   *
   * @param {string} key - localStorage key.
   * @param {string} value - value to store.
   */
  function save(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (e) {
      /* storage unavailable */
    }
  }

  /**
   * Where in the recording a tab position is, through the beat map.
   *
   * Linear between the mapped beats; before the first or after the last
   * mapped beat, it stays at that end (midiCVT maps the whole tab plus a
   * margin, so this only matters for a broken map).
   *
   * @param {number} tick - alphaTab tick position.
   * @returns {number} seconds in the recording; can be below 0 (bar 1 is
   *          an empty bar that may start before the recording does).
   */
  function audioTime(tick) {
    const t = state.beats;
    if (!t || !t.length) return 0;
    const b = tick / TICKS_PER_BEAT;
    const i = Math.floor(b);
    if (i < 0) return t[0];
    if (i >= t.length - 1) return t[t.length - 1];
    return t[i] + (b - i) * (t[i + 1] - t[i]);
  }

  /**
   * Keep the stem in time with the cursor (called on position changes).
   *
   * Jumps (setting currentTime) stall the audio element for a moment, so
   * they are kept for real moves: a seek, or a loop starting over. Smaller
   * errors are pulled in through the playback rate: up to 8% normally, up
   * to 25% for the first checks after a start, when the element starts a
   * few hundred ms late.
   *
   * @param {number} tick - alphaTab's current tick position.
   */
  function follow(tick) {
    if (!state.playing || !audio.src || state.seeking) return;
    const now = performance.now();
    if (now - state.lastCheck < CHECK_MS) return;
    state.lastCheck = now;
    const moving = tick !== state.lastTick;
    state.lastTick = tick;
    const want = audioTime(tick);
    const speed = state.api.playbackSpeed;
    clearTimeout(state.startTimer);
    if (!moving) {
      // Count-in or a stall: wait at the cursor.
      audio.pause();
      return;
    }
    if (want < 0) {
      // The empty first bar: start exactly when the recording begins.
      audio.pause();
      if (audio.currentTime !== 0) audio.currentTime = 0;
      if (want > -CHECK_MS / 1000 * speed * 1.5) {
        state.startTimer = setTimeout(() => {
          if (!state.playing) return;
          audio.playbackRate = speed;
          resume();
          audio.play().catch(() => {});
          state.settle = SETTLE_CHECKS;
        }, (-want / speed) * 1000);
      }
      return;
    }
    const diff = audio.currentTime - want;
    if (audio.paused || Math.abs(diff) > JUMP_S) {
      if (Math.abs(diff) > 0.05) {
        state.seeking = true;
        audio.currentTime = want;
      }
      audio.playbackRate = speed;
      if (audio.paused) {
        resume();
        audio.play().catch(() => {});
      }
      state.settle = SETTLE_CHECKS;
      return;
    }
    const max = state.settle > 0 ? SETTLE_NUDGE : MAX_NUDGE;
    if (state.settle > 0) state.settle--;
    const nudge = Math.max(-max, Math.min(max, diff * 0.8));
    audio.playbackRate = speed * (1 - nudge);
  }

  /** Stop the stem and forget its audio. */
  function unload() {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    if (state.url) URL.revokeObjectURL(state.url);
    state.url = null;
  }

  /**
   * Switch to one stem, or to none ("").
   *
   * The MP3 is fetched whole and played from an object URL: seeking in it
   * then needs no HTTP range support, on any browser.
   *
   * @param {string} name - stem name, or "" for off.
   */
  async function choose(name) {
    save(STEM_KEY, name);
    unload();
    Guitarz.conductor.holdTranspose(Boolean(name));
    row.hidden = !name;
    if (!name) return;
    rowLabel.textContent = "Original: " + (LABELS[name] || name);
    gain();
    resume();
    const token = state.token;
    menu.disabled = true;
    try {
      const url = "api/stem?path=" + encodeURIComponent(state.song) +
        "&name=" + encodeURIComponent(name);
      const res = await fetch(url);
      if (!res.ok) throw new Error("server returned " + res.status);
      const blob = await res.blob();
      if (token !== state.token) return; // the song changed meanwhile
      state.url = URL.createObjectURL(blob);
      audio.src = state.url;
      state.lastTick = -1; // next check places it
    } catch (e) {
      console.warn("guitarz: stem not loaded", e);
      menu.value = "";
      row.hidden = true;
      Guitarz.conductor.holdTranspose(false);
    } finally {
      if (token === state.token) menu.disabled = false;
    }
  }

  /**
   * A new song is opening: drop the old recording, look for this one's.
   *
   * @param {{path: string, local?: boolean}|null} file - the song.
   */
  async function songChanged(file) {
    state.token++;
    state.song = null;
    state.beats = null;
    unload();
    wrap.hidden = true;
    row.hidden = true;
    Guitarz.conductor.holdTranspose(false);
    if (!file || file.local || window.GuitarzStatic) return;
    const token = state.token;
    let data;
    try {
      const res = await fetch("api/companion?path=" + encodeURIComponent(file.path));
      if (!res.ok) return; // most songs have no recording
      data = await res.json();
    } catch (e) {
      return;
    }
    if (token !== state.token || !data.stems || !data.stems.length) return;
    state.song = file.path;
    state.beats = data.beats;
    menu.innerHTML = "";
    for (const [value, label] of [["", "Original: off"], ...data.stems.map((s) => [s, LABELS[s] || s])]) {
      const opt = document.createElement("option");
      opt.value = value;
      opt.textContent = label;
      menu.appendChild(opt);
    }
    wrap.hidden = false;
    const saved = load(STEM_KEY);
    menu.value = saved && data.stems.includes(saved) ? saved : "";
    if (menu.value) choose(menu.value);
  }

  /**
   * Hook the module to the player and the page.
   *
   * @param {object|null} api - AlphaTabApi instance; null leaves this inert.
   */
  function init(api) {
    if (!api) return;
    state.api = api;
    api.playerStateChanged.on((e) => {
      state.playing = e.state === alphaTab.synth.PlayerState.Playing;
      state.lastTick = -1;
      if (!state.playing) audio.pause();
    });
    api.playerPositionChanged.on((e) => follow(e.currentTick));
    audio.addEventListener("seeked", () => { state.seeking = false; });

    const vol = Number(load(VOLUME_KEY));
    tabVol.value = Number.isFinite(vol) && load(VOLUME_KEY) !== null ? vol : 100;
    api.masterVolume = tabVol.value / 100;
    tabVol.oninput = () => {
      api.masterVolume = tabVol.value / 100;
      save(VOLUME_KEY, tabVol.value);
    };
    menu.onchange = () => choose(menu.value);

    const stemVol = load(STEM_VOLUME_KEY);
    if (stemVol !== null && Number.isFinite(Number(stemVol))) rowVol.value = stemVol;
    rowVol.oninput = () => {
      save(STEM_VOLUME_KEY, rowVol.value);
      applyVolume();
    };
    rowMute.onclick = () => {
      muted = !muted;
      applyVolume();
    };
    // Any user action may wake a suspended audio graph (iPad needs one).
    for (const type of ["pointerdown", "keydown"]) {
      document.addEventListener(type, resume, true);
    }
    document.addEventListener("guitarz:song", (e) => songChanged(e.detail));
  }

  Guitarz.stems = { init, songChanged, audioTime, audio, gain, state };
})();
