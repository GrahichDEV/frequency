// Frequency on the phone: library, playlists and a player that never stops.
// Served by the desktop app (src-tauri/src/phone/server.rs); no build step, no
// external requests apart from https artwork already in the library.
"use strict";

const ICONS = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l10.9-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4.5" width="4" height="15" rx="1.2"/><rect x="14" y="4.5" width="4" height="15" rx="1.2"/></svg>',
  prev: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="4.5" y="5" width="2.6" height="14" rx="1"/><path d="M19.5 6.15v11.7a1 1 0 0 1-1.53.85L9.4 13.35a1.6 1.6 0 0 1 0-2.7l8.57-5.35a1 1 0 0 1 1.53.85z"/></svg>',
  next: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="16.9" y="5" width="2.6" height="14" rx="1"/><path d="M4.5 6.15v11.7a1 1 0 0 0 1.53.85l8.57-5.35a1.6 1.6 0 0 0 0-2.7L6.03 5.3A1 1 0 0 0 4.5 6.15z"/></svg>',
  down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>',
  back: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 6l-6 6 6 6"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const view = $("#view");
const audio = $("#audio");
const video = $("#video");
const npSection = $("#np");

const state = {
  items: [],
  byId: new Map(),
  playlists: [],
  tab: "library",
  playlistId: null,
  query: "",
  queue: [],
  index: -1,
  /** The element that plays the current item (audio or video). */
  el: null,
  /** Consecutive items that failed to load; stops the skip loop when all fail. */
  failures: 0,
  seeking: false,
  /** False until the library loaded once (error states reload instead of render). */
  loaded: false,
};

// ---------------------------------------------------------------------------
// helpers

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

const isVideo = (item) => item && item.mode === "mp4";

/** Artwork box: an <img> when there is art, a note glyph otherwise (or when it fails). */
function artBox(item, className) {
  const box = el("span", `art ${className}`);
  if (item && item.art) {
    const img = el("img");
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.addEventListener("error", () => {
      img.remove();
      box.classList.add("is-empty");
    });
    img.src = item.art;
    box.append(img);
  } else {
    box.classList.add("is-empty");
  }
  return box;
}

function setArt(box, item, className) {
  const fresh = artBox(item, className);
  fresh.id = box.id;
  box.replaceWith(fresh);
  return fresh;
}

let toastTimer = 0;
function toast(message) {
  const node = $("#toast");
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (node.hidden = true), 3200);
}

// ---------------------------------------------------------------------------
// loading

async function load() {
  showState("loading");
  let response;
  try {
    response = await fetch("/api/library", { cache: "no-store", credentials: "same-origin" });
  } catch {
    showState("offline");
    return;
  }
  if (response.status === 401) {
    showState("expired");
    return;
  }
  if (!response.ok) {
    showState("offline");
    return;
  }
  const data = await response.json();
  state.items = data.items || [];
  state.playlists = (data.playlists || []).filter((playlist) => playlist.items.length > 0);
  state.byId = new Map(state.items.map((item) => [item.id, item]));
  state.loaded = true;
  render();
}

function showState(kind) {
  view.replaceChildren();
  const box = el("div", "state");
  if (kind === "loading") {
    box.append(el("div", "spinner"), el("p", null, "Loading your library…"));
  } else if (kind === "expired") {
    box.append(
      el("h2", null, "This link expired"),
      el("p", null, "Scan the new QR code in Frequency → Settings."),
    );
  } else {
    const retry = el("button", "btn-play", "Try again");
    retry.type = "button";
    retry.addEventListener("click", load);
    box.append(
      el("h2", null, "Frequency isn't reachable"),
      el("p", null, "Is the PC on, Frequency running, and this phone on the same Wi-Fi?"),
      retry,
    );
  }
  view.append(box);
}

// ---------------------------------------------------------------------------
// views

function render() {
  $$(".tab").forEach((tab) => {
    const on = tab.dataset.tab === state.tab;
    tab.classList.toggle("is-on", on);
    tab.setAttribute("aria-selected", String(on));
  });
  if (state.tab === "library") renderLibrary();
  else if (state.playlistId) renderPlaylist(state.playlistId);
  else renderPlaylists();
}

function filtered() {
  const query = state.query.trim().toLowerCase();
  if (!query) return state.items;
  return state.items.filter(
    (item) =>
      item.title.toLowerCase().includes(query) || (item.channel || "").toLowerCase().includes(query),
  );
}

/** A cloud instead of the file format: streamed through an add-on, not on the PC. */
function streamBadge() {
  const badge = el("span", "badge badge-stream");
  badge.setAttribute("aria-label", "Streams, not on the PC");
  badge.innerHTML =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M7 18.5h10a4 4 0 0 0 .6-7.95A5.5 5.5 0 0 0 7.1 9.1 4.75 4.75 0 0 0 7 18.5Z"/></svg>';
  return badge;
}

function trackRow(item, onPlay) {
  const li = el("li");
  const row = el("button", "row");
  row.type = "button";
  row.dataset.id = item.id;
  if (currentItem() && currentItem().id === item.id) row.classList.add("is-current");

  const text = el("span", "row-text");
  text.append(el("span", "row-title", item.title));
  const sub = el("span", "row-sub");
  sub.append(item.stream ? streamBadge() : el("span", "badge", item.format));
  if (item.channel) sub.append(el("span", "row-sub-text", item.channel));
  text.append(sub);

  row.append(artBox(item, "row-art"), text);
  if (item.duration) row.append(el("span", "row-time", formatTime(item.duration)));
  row.addEventListener("click", onPlay);
  li.append(row);
  return li;
}

function renderRows(list, items, queueIds) {
  const fragment = document.createDocumentFragment();
  items.forEach((item, index) => {
    fragment.append(trackRow(item, () => playQueue(queueIds(), index)));
  });
  list.replaceChildren(fragment);
}

function renderLibrary() {
  view.replaceChildren();
  if (state.items.length === 0) {
    const box = el("div", "state");
    box.append(
      el("h2", null, "Your library is empty"),
      el("p", null, "Save or add something in Frequency on your PC, then open this page again."),
    );
    view.append(box);
    return;
  }
  const search = el("input", "search");
  search.type = "search";
  search.placeholder = "Search titles and artists";
  search.value = state.query;
  search.setAttribute("aria-label", "Search");
  search.autocomplete = "off";
  const list = el("ul", "rows");
  const fill = () => {
    const items = filtered();
    if (items.length === 0) {
      list.replaceChildren(el("li", "state", "Nothing matches that search."));
      return;
    }
    renderRows(list, items, () => items.map((item) => item.id));
  };
  search.addEventListener("input", () => {
    state.query = search.value;
    fill();
  });
  fill();
  view.append(search, list);
}

function renderPlaylists() {
  view.replaceChildren();
  if (state.playlists.length === 0) {
    const box = el("div", "state");
    box.append(
      el("h2", null, "No playlists yet"),
      el("p", null, "Playlists you make in Frequency on your PC show up here."),
    );
    view.append(box);
    return;
  }
  const list = el("ul", "rows");
  for (const playlist of state.playlists) {
    const li = el("li");
    const row = el("button", "row");
    row.type = "button";
    const first = state.byId.get(playlist.items.find((id) => state.byId.get(id)?.art));
    const text = el("span", "row-text");
    text.append(
      el("span", "row-title", playlist.name),
      el("span", "row-sub", `${playlist.items.length} ${playlist.items.length === 1 ? "track" : "tracks"}`),
    );
    const chevron = el("span", "row-chevron");
    chevron.innerHTML = ICONS.chevron;
    row.append(artBox(first, "row-art"), text, chevron);
    row.addEventListener("click", () => {
      state.playlistId = playlist.id;
      render();
      window.scrollTo(0, 0);
    });
    li.append(row);
    list.append(li);
  }
  view.append(list);
}

function renderPlaylist(id) {
  const playlist = state.playlists.find((entry) => entry.id === id);
  if (!playlist) {
    state.playlistId = null;
    renderPlaylists();
    return;
  }
  const items = playlist.items.map((itemId) => state.byId.get(itemId)).filter(Boolean);
  view.replaceChildren();

  const head = el("div", "pl-head");
  const back = el("button", "back");
  back.type = "button";
  back.innerHTML = ICONS.back;
  back.append("Playlists");
  back.addEventListener("click", () => {
    state.playlistId = null;
    render();
  });

  const hero = el("div", "pl-hero");
  const heroText = el("div");
  heroText.append(
    el("h2", "pl-name", playlist.name),
    el("p", "pl-count", `${items.length} ${items.length === 1 ? "track" : "tracks"}`),
  );
  hero.append(artBox(items.find((item) => item.art), "pl-art"), heroText);

  const play = el("button", "btn-play");
  play.type = "button";
  play.innerHTML = ICONS.play.replace("<svg ", '<svg width="18" height="18" ');
  play.append("Play");
  play.addEventListener("click", () => playQueue(items.map((item) => item.id), 0));

  head.append(back, hero, play);
  const list = el("ul", "rows");
  renderRows(list, items, () => items.map((item) => item.id));
  view.append(head, list);
}

function markCurrentRows() {
  const id = currentItem()?.id;
  $$(".row[data-id]").forEach((row) => row.classList.toggle("is-current", row.dataset.id === id));
}

// ---------------------------------------------------------------------------
// playback

function currentItem() {
  return state.index >= 0 ? state.byId.get(state.queue[state.index]) : null;
}

function playQueue(ids, index) {
  if (ids.length === 0) return;
  state.queue = ids;
  state.failures = 0;
  start(index);
  // A tapped video goes straight to the big screen.
  if (isVideo(currentItem())) openNowPlaying();
}

function stopElement(media) {
  media.pause();
  media.removeAttribute("src");
  media.load();
}

function start(index) {
  const item = state.byId.get(state.queue[index]);
  if (!item) return;
  state.index = index;
  const next = isVideo(item) ? video : audio;
  const other = next === video ? audio : video;
  if (other.getAttribute("src")) stopElement(other);
  state.el = next;
  // Streamed items come through their add-on; everything else is a file.
  next.src = item.src || `/media/${item.id}`;
  next.play().catch(() => {
    // Autoplay refused (no gesture yet): the play button starts it.
    updateButtons();
  });
  updateNowPlaying(item);
  markCurrentRows();
}

/** Never stops: after the last item the queue starts over. */
function next(auto = false) {
  if (state.queue.length === 0) return;
  if (!auto) state.failures = 0;
  start((state.index + 1) % state.queue.length);
}

function previous() {
  if (state.queue.length === 0) return;
  if (state.el && state.el.currentTime > 3) {
    state.el.currentTime = 0;
    return;
  }
  state.failures = 0;
  start((state.index - 1 + state.queue.length) % state.queue.length);
}

function toggle() {
  const media = state.el;
  if (!media) {
    const items = filtered();
    if (items.length) playQueue(items.map((item) => item.id), 0);
    return;
  }
  if (media.paused) media.play().catch(() => toast("Couldn't start playback."));
  else media.pause();
}

function seekTo(seconds) {
  const media = state.el;
  if (!media || !Number.isFinite(media.duration)) return;
  media.currentTime = Math.max(0, Math.min(seconds, media.duration));
}

function onMediaError(event) {
  if (event.target !== state.el || !state.el.getAttribute("src")) return;
  state.failures += 1;
  if (state.failures >= state.queue.length) {
    state.el.pause();
    toast("Nothing in this list could be played. Is Frequency still running?");
    return;
  }
  const item = currentItem();
  toast(`Skipped “${item ? item.title : "a track"}”, it couldn't be loaded.`);
  next(true);
}

for (const media of [audio, video]) {
  media.addEventListener("ended", (event) => event.target === state.el && next());
  media.addEventListener("error", onMediaError);
  media.addEventListener("playing", (event) => {
    if (event.target === state.el) state.failures = 0;
  });
  for (const type of ["play", "pause", "playing", "waiting"]) {
    media.addEventListener(type, (event) => event.target === state.el && updateButtons());
  }
  media.addEventListener("timeupdate", (event) => event.target === state.el && updateProgress());
  media.addEventListener("durationchange", (event) => event.target === state.el && updateProgress(true));
  media.addEventListener("loadedmetadata", (event) => event.target === state.el && updateProgress(true));
}

// ---------------------------------------------------------------------------
// player UI

const mini = $("#mini");

function updateNowPlaying(item) {
  mini.hidden = false;
  $("#mini-title").textContent = item.title;
  $("#mini-sub").textContent = item.channel || item.format;
  setArt($("#mini-art"), item, "mini-art");
  $("#np-title").textContent = item.title;
  $("#np-sub").textContent = item.channel || item.format;
  const art = setArt($("#np-art"), item, "np-art");
  art.classList.toggle("is-video", isVideo(item));
  art.hidden = isVideo(item);
  video.hidden = !isVideo(item);
  updateButtons();
  updateProgress(true);
  updateMediaSession(item);
}

function updateButtons() {
  const playing = state.el && !state.el.paused;
  $$('[data-action="toggle"]').forEach((button) => {
    button.innerHTML = playing ? ICONS.pause : ICONS.play;
    button.setAttribute("aria-label", playing ? "Pause" : "Play");
  });
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = playing ? "playing" : "paused";
}

let lastPosition = 0;
function updateProgress(force = false) {
  const media = state.el;
  const duration = media && Number.isFinite(media.duration) ? media.duration : currentItem()?.duration || 0;
  const current = media ? media.currentTime : 0;
  if (!state.seeking) {
    const ratio = duration > 0 ? current / duration : 0;
    $$(".seek-bar").forEach((bar) => {
      bar.value = String(Math.round(ratio * 1000));
      bar.style.setProperty("--fill", `${ratio * 100}%`);
    });
    $$('[data-time="current"]').forEach((node) => (node.textContent = formatTime(current)));
  }
  $$('[data-time="total"]').forEach((node) => (node.textContent = formatTime(duration)));

  // Lock-screen position, a few times a minute is plenty.
  const now = Date.now();
  if ((force || now - lastPosition > 4000) && "mediaSession" in navigator && duration > 0) {
    lastPosition = now;
    try {
      navigator.mediaSession.setPositionState({
        duration,
        position: Math.min(current, duration),
        playbackRate: media ? media.playbackRate || 1 : 1,
      });
    } catch {
      // Older browsers: no position state.
    }
  }
}

$$(".seek-bar").forEach((bar) => {
  bar.addEventListener("input", () => {
    state.seeking = true;
    const media = state.el;
    const duration = media && Number.isFinite(media.duration) ? media.duration : 0;
    const ratio = Number(bar.value) / 1000;
    bar.style.setProperty("--fill", `${ratio * 100}%`);
    $$('[data-time="current"]').forEach((node) => (node.textContent = formatTime(ratio * duration)));
  });
  bar.addEventListener("change", () => {
    const media = state.el;
    state.seeking = false;
    if (media && Number.isFinite(media.duration)) seekTo((Number(bar.value) / 1000) * media.duration);
    updateProgress(true);
  });
});

$$("[data-action]").forEach((button) => {
  const action = button.dataset.action;
  if (action === "prev") button.innerHTML = ICONS.prev;
  if (action === "next") button.innerHTML = ICONS.next;
  if (action === "toggle") button.innerHTML = ICONS.play;
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    if (action === "prev") previous();
    else if (action === "next") next();
    else toggle();
  });
});

function openNowPlaying() {
  if (!currentItem()) return;
  npSection.hidden = false;
  document.body.classList.add("np-open");
  if (history.state?.np !== true) history.pushState({ np: true }, "");
}

function closeNowPlaying(fromHistory = false) {
  if (npSection.hidden) return;
  npSection.hidden = true;
  document.body.classList.remove("np-open");
  if (!fromHistory && history.state?.np === true) history.back();
}

$("#mini-open").addEventListener("click", openNowPlaying);
$("#np-close").innerHTML = ICONS.down;
$("#np-close").addEventListener("click", () => closeNowPlaying());
// The phone's back gesture closes "Now playing" instead of leaving the app.
window.addEventListener("popstate", () => closeNowPlaying(true));

$$(".tab").forEach((tab) =>
  tab.addEventListener("click", () => {
    if (state.tab === tab.dataset.tab && tab.dataset.tab === "playlists") state.playlistId = null;
    state.tab = tab.dataset.tab;
    if (!state.loaded) {
      load();
      return;
    }
    render();
    window.scrollTo(0, 0);
  }),
);

// ---------------------------------------------------------------------------
// lock screen / notification controls

function updateMediaSession(item) {
  if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
  const artwork = item.art
    ? [{ src: new URL(item.art, location.href).href, sizes: "512x512" }]
    : [{ src: new URL("/icon-512.png", location.href).href, sizes: "512x512", type: "image/png" }];
  navigator.mediaSession.metadata = new MediaMetadata({
    title: item.title,
    artist: item.channel || "",
    album: "Frequency",
    artwork,
  });
}

if ("mediaSession" in navigator) {
  const handlers = {
    play: () => state.el && state.el.play(),
    pause: () => state.el && state.el.pause(),
    previoustrack: previous,
    nexttrack: () => next(),
    seekto: (details) => seekTo(details.seekTime),
    seekbackward: (details) => state.el && seekTo(state.el.currentTime - (details.seekOffset || 10)),
    seekforward: (details) => state.el && seekTo(state.el.currentTime + (details.seekOffset || 10)),
  };
  for (const [action, handler] of Object.entries(handlers)) {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      // Action not supported on this browser.
    }
  }
}

// Coming back to the app (e.g. after the PC was asleep) refreshes the list.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !state.loaded) load();
});

load();
