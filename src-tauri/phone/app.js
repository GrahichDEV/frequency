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
// A second audio element: the next track loads in one while the other still holds the
// last one, so the phone's media controls never see an empty player and disappear.
const audio2 = document.createElement("audio");
audio2.preload = "metadata";
audio.after(audio2);
const audios = [audio, audio2];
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
  applyLibrary(await response.json());
  render();
}

function applyLibrary(data) {
  state.items = data.items || [];
  state.playlists = (data.playlists || []).filter((playlist) => playlist.items.length > 0);
  state.byId = new Map(state.items.map((item) => [item.id, item]));
  state.loaded = true;
}

/** Fetches the library again without a loading screen (after a sent link finished). */
async function refreshLibrary() {
  try {
    const response = await fetch("/api/library", { cache: "no-store", credentials: "same-origin" });
    if (!response.ok) return;
    applyLibrary(await response.json());
  } catch {
    return;
  }
  if (state.tab === "add") {
    renderSends();
    return;
  }
  // Don't pull the search box out from under someone typing.
  if (document.activeElement && document.activeElement.classList.contains("search")) return;
  const y = window.scrollY;
  render();
  window.scrollTo(0, y);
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
  if (state.tab === "add") renderAdd();
  else if (state.tab === "library") renderLibrary();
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
// "Add": send a link to the PC, which saves it or adds it for streaming exactly like
// a link pasted into its title bar.

const SEND_ICONS = {
  save: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14"/></svg>',
  stream: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18.5h10a4 4 0 0 0 .6-7.95A5.5 5.5 0 0 0 7.1 9.1 4.75 4.75 0 0 0 7 18.5Z"/></svg>',
  paste: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="4" width="10" height="4" rx="1.2"/><path d="M8.5 6H6.5A1.5 1.5 0 0 0 5 7.5v11A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5v-11A1.5 1.5 0 0 0 17.5 6h-2"/></svg>',
  clear: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>',
  check: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  alert: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 7v6M12 16.8v.2"/><circle cx="12" cy="12" r="9"/></svg>',
};

const ACTIVE_SENDS = new Set(["queued", "waiting", "saving", "processing"]);

const send = {
  /** `/api/capabilities`, or null until loaded. */
  caps: null,
  /** The phone's own choice; null = the PC's default. */
  action: null,
  mode: null,
  quality: null,
  url: "",
  busy: false,
  error: "",
  list: [],
  /** Ids that were already finished when last seen (no library refresh for those). */
  finished: null,
  timer: 0,
  /** False once a request failed because the link expired. */
  signedIn: true,
};

// Reading the clipboard needs a secure context (https), which the LAN page isn't:
// then the field and the keyboard's own paste are the way in.
const canPaste = () => Boolean(window.isSecureContext && navigator.clipboard && navigator.clipboard.readText);

const hasActiveSends = () => send.list.some((entry) => ACTIVE_SENDS.has(entry.status));

function shortUrl(url) {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return parsed.hostname.replace(/^www\./, "") + path + parsed.search;
  } catch {
    return url;
  }
}

function sendStatus(entry) {
  const list = entry.playlist;
  const percent = entry.percent != null ? `${Math.round(entry.percent)}%` : null;
  switch (entry.status) {
    case "queued":
      return "Sent to the PC";
    case "waiting":
      return "Waiting for a free slot";
    case "saving":
      if (list && list.total) return `Saving ${list.done} of ${list.total}${percent ? ` · ${percent}` : ""}`;
      return percent ? `Saving · ${percent}` : "Starting…";
    case "processing":
      return entry.action === "stream" ? "Adding…" : "Finishing…";
    case "done":
      if (list) return `Saved ${list.done} of ${list.total} · playlist “${list.name}”${entry.error ? ` · ${entry.error}` : ""}`;
      return "Saved on your PC";
    case "added":
      if (list) return `${list.done} of ${list.total} ready to stream${entry.error ? ` · ${entry.error}` : ""}`;
      return "Ready to play";
    default:
      if (/unsupported url/i.test(entry.error || "")) return "Nothing on that page Frequency can save or play.";
      return entry.error || "That didn't work.";
  }
}

/** What to play or open for a finished send: the newest library item with its title. */
function sentTarget(entry) {
  if (entry.status !== "done" && entry.status !== "added") return null;
  if (entry.playlist) {
    const name = entry.playlist.name.trim().toLowerCase();
    const playlist = state.playlists.find((list) => list.name.trim().toLowerCase() === name);
    return playlist ? { playlist } : null;
  }
  if (!entry.title) return null;
  // The PC and the catalog tidy titles slightly differently (full-width letters, quotes).
  const plain = (text) => (text || "").normalize("NFKC").replace(/[“”"'‘’]/g, "").trim().toLowerCase();
  const wanted = plain(entry.title);
  const item = state.items.find((candidate) => plain(candidate.title) === wanted);
  return item ? { item } : null;
}

async function loadCapabilities() {
  try {
    const response = await fetch("/api/capabilities", { cache: "no-store", credentials: "same-origin" });
    if (response.status === 401) {
      send.signedIn = false;
      return;
    }
    if (!response.ok) return;
    send.caps = await response.json();
  } catch {
    // Offline: the send button says so when tapped.
  }
}

/** The phone's choice, falling back to what the PC's title bar has selected. */
function choices() {
  const caps = send.caps;
  if (!caps) return { action: "save", mode: "mp4", quality: null, options: [] };
  let action = send.action || caps.defaults.action;
  if (action === "stream" && !caps.stream) action = "save";
  let mode = send.mode || caps.defaults.mode;
  if (!caps.formats.includes(mode)) mode = caps.formats[0] || "mp4";
  const options = caps.qualities[mode] || [];
  let quality = send.quality;
  if (!options.some((option) => option.value === quality)) {
    quality = mode === caps.defaults.mode ? caps.defaults.quality : options[0] && options[0].value;
  }
  return { action, mode, quality, options };
}

function segmented(label, options, value, onChange) {
  const group = el("div", "seg");
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", label);
  for (const option of options) {
    const button = el("button", `seg-btn${option.value === value ? " is-on" : ""}`);
    button.type = "button";
    button.setAttribute("role", "radio");
    button.setAttribute("aria-checked", String(option.value === value));
    if (option.icon) button.innerHTML = option.icon;
    button.append(option.label);
    if (option.disabled) button.disabled = true;
    button.addEventListener("click", () => onChange(option.value));
    group.append(button);
  }
  return group;
}

function renderAdd() {
  view.replaceChildren();
  if (!send.signedIn) {
    showState("expired");
    return;
  }

  const form = el("form", "add");
  form.noValidate = true;
  form.append(el("h2", "add-title", "Send a link to your PC"));

  const field = el("div", "add-field");
  const input = el("input", "add-input");
  input.type = "url";
  input.inputMode = "url";
  input.placeholder = "Paste a link";
  input.autocomplete = "off";
  input.setAttribute("autocapitalize", "off");
  input.setAttribute("autocorrect", "off");
  input.spellcheck = false;
  input.enterKeyHint = "send";
  input.setAttribute("aria-label", "Link");
  input.value = send.url;
  const side = el("button", "add-side");
  side.type = "button";
  const syncSide = () => {
    const filled = input.value.length > 0;
    side.hidden = !filled && !canPaste();
    side.innerHTML = filled ? SEND_ICONS.clear : SEND_ICONS.paste;
    side.setAttribute("aria-label", filled ? "Clear" : "Paste");
  };
  input.addEventListener("input", () => {
    send.url = input.value;
    send.error = "";
    errorBox.hidden = true;
    syncSide();
  });
  side.addEventListener("click", async () => {
    if (input.value) {
      input.value = "";
      send.url = "";
      syncSide();
      input.focus();
      return;
    }
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) {
        input.value = text;
        send.url = text;
        syncSide();
      }
    } catch {
      toast("Couldn't read the clipboard. Long-press the field and paste.");
      input.focus();
    }
  });
  syncSide();
  field.append(input, side);

  const options = el("div", "add-options");
  const errorBox = el("p", "add-error");
  errorBox.setAttribute("role", "alert");
  errorBox.hidden = !send.error;
  errorBox.textContent = send.error;

  const submit = el("button", "btn-send");
  submit.type = "submit";

  const fillOptions = () => {
    const pick = choices();
    options.replaceChildren();
    const caps = send.caps;
    if (caps && caps.stream) {
      options.append(
        segmented(
          "Save or stream",
          [
            { value: "save", label: "Save", icon: SEND_ICONS.save },
            { value: "stream", label: "Stream", icon: SEND_ICONS.stream },
          ],
          pick.action,
          (value) => {
            send.action = value;
            fillOptions();
          },
        ),
      );
    }
    if (pick.action === "save") {
      const row = el("div", "add-row");
      row.append(
        segmented(
          "Format",
          [
            { value: "mp4", label: "MP4", disabled: caps ? !caps.formats.includes("mp4") : false },
            { value: "mp3", label: "MP3", disabled: caps ? !caps.formats.includes("mp3") : false },
          ],
          pick.mode,
          (value) => {
            send.mode = value;
            send.quality = null;
            fillOptions();
          },
        ),
      );
      if (pick.options.length) {
        const select = el("select", "add-select");
        select.setAttribute("aria-label", "Quality");
        for (const option of pick.options) {
          const node = el("option", null, option.label);
          node.value = option.value;
          node.selected = option.value === pick.quality;
          select.append(node);
        }
        select.addEventListener("change", () => {
          send.quality = select.value;
        });
        row.append(select);
      }
      options.append(row);
      options.append(el("p", "add-note", "Saved into your library on the PC. Playlists are saved whole, in their order."));
    } else {
      options.append(el("p", "add-note", "Added to your library on the PC without saving a file. Plays right away."));
    }
    if (caps && !caps.ready) options.append(el("p", "add-note", "Frequency on the PC is still starting…"));
    submit.innerHTML = pick.action === "stream" ? SEND_ICONS.stream : SEND_ICONS.save;
    submit.append(send.busy ? "Sending…" : "Send to PC");
    submit.disabled = send.busy;
  };
  fillOptions();

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submitSend(input, errorBox, fillOptions);
  });
  form.append(field, options, errorBox, submit);

  const recent = el("section", "sends-wrap");
  recent.id = "sends";
  view.append(form, recent);
  renderSends();

  // Fresh each time the tab opens: an add-on may have been switched on or off.
  loadCapabilities().then(() => {
    if (!form.isConnected) return;
    if (!send.signedIn) renderAdd();
    else fillOptions();
  });
  pollSends();
}

async function submitSend(input, errorBox, fillOptions) {
  if (send.busy) return;
  const showError = (message) => {
    send.error = message;
    errorBox.textContent = message;
    errorBox.hidden = false;
  };
  let url = input.value.trim();
  if (!url) {
    showError("Paste a link first.");
    input.focus();
    return;
  }
  // "example.com/watch?v=…" without a scheme is fine; anything else that isn't web is not.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
  if (!/^https?:\/\//i.test(url)) {
    showError("Only web links (http or https) can be sent.");
    return;
  }
  const pick = choices();
  const body = { url, action: pick.action };
  if (pick.action === "save") {
    body.mode = pick.mode;
    if (pick.quality) body.quality = pick.quality;
  }

  send.busy = true;
  fillOptions();
  let response;
  try {
    response = await fetch("/api/send", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    response = null;
  }
  send.busy = false;
  fillOptions();

  if (!response) {
    showError("Frequency isn't reachable. Is the PC on and Frequency running?");
    return;
  }
  if (response.status === 401) {
    send.signedIn = false;
    renderAdd();
    return;
  }
  if (!response.ok) {
    const answer = await response.json().catch(() => null);
    showError((answer && answer.error) || "The PC didn't take that link. Try again.");
    // Streaming may have just been switched off on the PC.
    loadCapabilities().then(fillOptions);
    return;
  }
  send.url = "";
  send.error = "";
  input.value = "";
  input.dispatchEvent(new Event("input"));
  input.blur();
  toast(pick.action === "stream" ? "Sent. The PC adds it for streaming." : "Sent. The PC is saving it.");
  pollSends();
}

function renderSends() {
  const box = document.getElementById("sends");
  if (!box) return;
  box.replaceChildren();
  if (send.list.length === 0) return;
  box.append(el("h3", "sends-title", "Recent"));
  const list = el("ul", "rows sends");
  for (const entry of send.list) {
    const li = el("li");
    const target = sentTarget(entry);
    const row = el(target ? "button" : "div", `row send-row is-${entry.status}`);
    if (target) row.type = "button";

    const icon = el("span", "send-icon");
    icon.innerHTML =
      entry.status === "failed"
        ? SEND_ICONS.alert
        : entry.status === "done" || entry.status === "added"
          ? SEND_ICONS.check
          : entry.action === "stream"
            ? SEND_ICONS.stream
            : SEND_ICONS.save;

    const text = el("span", "row-text");
    text.append(el("span", "row-title", entry.title || (entry.playlist && entry.playlist.name) || shortUrl(entry.url)));
    const sub = el("span", "row-sub");
    if (entry.action === "stream") sub.append(streamBadge());
    else if (entry.mode) sub.append(el("span", "badge", entry.mode.toUpperCase()));
    sub.append(el("span", "row-sub-text", sendStatus(entry)));
    text.append(sub);
    if (ACTIVE_SENDS.has(entry.status)) {
      const bar = el("span", `send-bar${entry.percent == null ? " is-busy" : ""}`);
      const fill = el("span");
      if (entry.percent != null) fill.style.width = `${Math.max(3, Math.min(100, entry.percent))}%`;
      bar.append(fill);
      text.append(bar);
    }
    row.append(icon, text);

    if (target) {
      const go = el("span", "row-chevron");
      go.innerHTML = target.item ? ICONS.play.replace("<svg ", '<svg width="18" height="18" ') : ICONS.chevron;
      row.append(go);
      row.setAttribute("aria-label", target.item ? `Play ${target.item.title}` : `Open ${target.playlist.name}`);
      row.addEventListener("click", () => {
        if (target.item) {
          const ids = state.items.map((item) => item.id);
          playQueue(ids, ids.indexOf(target.item.id));
        } else {
          state.tab = "playlists";
          state.playlistId = target.playlist.id;
          render();
          window.scrollTo(0, 0);
        }
      });
    }
    li.append(row);
    list.append(li);
  }
  box.append(list);
}

async function pollSends() {
  clearTimeout(send.timer);
  let answer = null;
  try {
    const response = await fetch("/api/sends", { cache: "no-store", credentials: "same-origin" });
    if (response.status === 401) send.signedIn = false;
    else if (response.ok) answer = await response.json();
  } catch {
    // Try again on the next tick.
  }
  if (answer && Array.isArray(answer.sends)) {
    const finishedNow = new Set(
      answer.sends.filter((entry) => entry.status === "done" || entry.status === "added").map((entry) => entry.id),
    );
    const fresh = send.finished ? [...finishedNow].filter((id) => !send.finished.has(id)) : [];
    send.finished = finishedNow;
    send.list = answer.sends;
    if (fresh.length) {
      // New items are in the library now (streamed ones play at once).
      const first = send.list.find((entry) => entry.id === fresh[0]);
      if (first) toast(`${first.status === "added" ? "Ready to play" : "Saved"}: “${first.title || shortUrl(first.url)}”`);
      await refreshLibrary();
    }
    if (state.tab === "add") renderSends();
  }
  clearTimeout(send.timer);
  if (document.visibilityState !== "visible") return;
  if (hasActiveSends()) send.timer = setTimeout(pollSends, 2000);
  else if (state.tab === "add") send.timer = setTimeout(pollSends, 15000);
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

/**
 * The sound always comes from an <audio> element, also for videos: phones pause a
 * <video> when the page is hidden (screen off, another app), and an audio element that
 * is already playing keeps going and keeps the lock-screen controls. The <video> only
 * shows the picture, muted and kept in step (see syncVideo), while "Now playing" is open.
 */

/** An audio element that isn't playing the current item. */
function freeAudio() {
  return state.el === audio ? audio2 : audio;
}

/**
 * Lets go of an element the current item no longer plays in. It is paused now and
 * emptied once the new one plays (or fails, or a few seconds pass), not before, so the
 * phone's media controls never see an empty player.
 */
function retire(old, next) {
  old.pause();
  const src = old.getAttribute("src");
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    next.removeEventListener("playing", finish);
    next.removeEventListener("error", finish);
    if (old !== state.el && old.getAttribute("src") === src) stopElement(old);
  };
  next.addEventListener("playing", finish);
  next.addEventListener("error", finish);
  setTimeout(finish, 8000);
}

/**
 * `reuse`: load the item into the element that just finished. Phones only let a hidden
 * page start an element the user started or one that is already playing, so when a track
 * ends on its own with the screen off, the next one has to go into the same element.
 */
function start(index, { reuse = false } = {}) {
  const item = state.byId.get(state.queue[index]);
  if (!item) return;
  state.index = index;
  state.intent = "play";
  const next = reuse && state.el ? state.el : freeAudio();
  state.el = next;
  // Streamed items come through their add-on; everything else is a file.
  next.src = item.src || `/media/${item.id}`;
  for (const other of audios) {
    if (other !== next && other.getAttribute("src")) retire(other, next);
  }
  next.play().catch(() => {
    // Autoplay refused (no gesture yet): the play button starts it.
    updateButtons();
  });
  updateNowPlaying(item);
  markCurrentRows();
  syncVideo();
}

/** Shows the picture of the current video, in step with its sound, when it can be seen. */
function syncVideo() {
  const item = currentItem();
  const sound = state.el;
  const show =
    item && sound && isVideo(item) && !npSection.hidden && document.visibilityState === "visible";
  if (!show) {
    if (video.getAttribute("src")) stopElement(video);
    return;
  }
  if (video.getAttribute("src") !== sound.getAttribute("src")) video.src = sound.getAttribute("src");
  if (video.readyState >= 1 && Math.abs(video.currentTime - sound.currentTime) > 0.35) {
    video.currentTime = sound.currentTime;
  }
  if (sound.paused || sound.readyState < 3) video.pause();
  else if (video.paused) video.play().catch(() => {});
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
  if (media.paused) play();
  else pause();
}

function play() {
  if (!state.el) return;
  state.intent = "play";
  state.el.play().catch(() => toast("Couldn't start playback."));
}

function pause() {
  if (!state.el) return;
  state.intent = "pause";
  state.el.pause();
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

video.muted = true;
video.addEventListener("loadedmetadata", syncVideo);

/**
 * When the screen goes off with "Now playing" open, Android pauses the (muted) picture
 * and can pause the sound with it. A pause the user didn't ask for, right after the page
 * was hidden, is undone. Later ones (a phone call, headphones out) are left alone.
 */
let hiddenAt = 0;
function resumeIfSystemPaused(event) {
  const media = event.target;
  if (media !== state.el || media.ended || state.intent !== "play") return;
  if (document.visibilityState === "visible" || Date.now() - hiddenAt > 3000) return;
  setTimeout(() => {
    if (state.el === media && media.paused && state.intent === "play") media.play().catch(() => {});
  }, 50);
}

for (const media of audios) {
  media.addEventListener("pause", resumeIfSystemPaused);
  media.addEventListener("ended", (event) => {
    if (event.target !== state.el || state.queue.length === 0) return;
    state.failures = 0;
    start((state.index + 1) % state.queue.length, { reuse: true });
  });
  media.addEventListener("error", onMediaError);
  media.addEventListener("playing", (event) => {
    if (event.target === state.el) state.failures = 0;
  });
  for (const type of ["play", "pause", "playing", "waiting"]) {
    media.addEventListener(type, (event) => event.target === state.el && updateButtons());
  }
  media.addEventListener("timeupdate", (event) => event.target === state.el && updateProgress());
  for (const type of ["play", "pause", "playing", "waiting", "seeked", "timeupdate"]) {
    media.addEventListener(type, (event) => event.target === state.el && syncVideo());
  }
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
  syncVideo();
}

function closeNowPlaying(fromHistory = false) {
  if (npSection.hidden) return;
  npSection.hidden = true;
  document.body.classList.remove("np-open");
  if (!fromHistory && history.state?.np === true) history.back();
  syncVideo();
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
    if (!state.loaded && state.tab !== "add") {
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
    play,
    pause,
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
  if (document.visibilityState !== "visible") {
    hiddenAt = Date.now();
    clearTimeout(send.timer);
    syncVideo();
    // If the sound was already paused along with the picture, start it again.
    if (state.el && state.el.paused && state.intent === "play" && !state.el.ended) {
      state.el.play().catch(() => {});
    }
    return;
  }
  const item = currentItem();
  if (item && state.el) {
    // Back on screen: a video shows its picture again, from where the sound got to.
    syncVideo();
    // Some browsers drop the lock-screen controls while the page was away.
    updateMediaSession(item);
    updateButtons();
  }
  if (!state.loaded && state.tab !== "add") load();
  if (state.tab === "add" || hasActiveSends()) pollSends();
});

load();
