import * as R from './rpgm.js';
import { makeZip } from './zip.js';

const $ = (id) => document.getElementById(id);
const els = {
  body: document.body,
  drop: $('drop'), fileInput: $('fileInput'), folderInput: $('folderInput'),
  workspace: $('workspace'), grid: $('grid'), empty: $('emptyMsg'), stats: $('stats'),
  progress: $('progress'), search: $('search'), kind: $('kindFilter'), folder: $('folderFilter'),
  sort: $('sort'), thumb: $('thumbSize'), pixelated: $('pixelated'),
  keyValue: $('keyValue'), keySource: $('keySource'), copyKey: $('copyKey'), keyForm: $('keyForm'), keyInput: $('keyInput'),
  zipBtn: $('downloadZip'), saveBtn: $('saveFolder'), overlay: $('dragOverlay'), toast: $('toast'), groupTools: $('groupTools'),
};

const freshState = () => ({ items: [], view: [], byId: new Map(), key: null, keySource: '', seen: new Set(), collapsed: new Set() });
const state = freshState();
let nextId = 1;

// The old Flutter build registered a service worker; drop it so it can't serve stale files.
navigator.serviceWorker?.getRegistrations().then((rs) => rs.forEach((r) => r.unregister())).catch(() => {});

/* ---------- small helpers ---------- */

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};

function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 ** 3) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 ** 3).toFixed(2) + ' GB';
}
const dirname = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

let toastTimer;
function toast(msg, ms = 3200) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), ms);
}

function progress(done, total, label) {
  const p = els.progress;
  if (total == null || done >= total) { p.hidden = true; return; }
  p.hidden = false;
  p.querySelector('.bar').style.setProperty('--p', ((done / total) * 100).toFixed(1) + '%');
  p.querySelector('.ptext').textContent = `${label} ${done.toLocaleString()} / ${total.toLocaleString()}`;
}

async function pool(list, size, fn) {
  let i = 0;
  const worker = async () => { while (i < list.length) { const k = i++; await fn(list[k], k); } };
  await Promise.all(Array.from({ length: Math.min(size, list.length) }, worker));
}

/* ---------- collecting files ---------- */

const wanted = (name) => !!R.typeOf(name) || name.toLowerCase() === 'system.json';

async function filesFromEntries(entries) {
  const out = [];
  let skipped = 0;
  const walk = async (entry, prefix) => {
    if (entry.isFile) {
      if (!wanted(entry.name)) { skipped++; return; }
      const file = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ file, path: prefix + entry.name });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const dir = prefix + entry.name + '/';
      for (;;) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        await Promise.all(batch.map((e) => walk(e, dir)));
      }
    }
  };
  await Promise.all(entries.map((e) => walk(e, '')));
  return { list: out, skipped };
}

// Folder opened with showDirectoryPicker: read straight from disk, recursively.
async function filesFromDirHandle(root, onFound) {
  const out = [];
  let skipped = 0;
  const walk = async (dir, prefix) => {
    const pending = [];
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'directory') pending.push(walk(handle, prefix + name + '/'));
      else if (!wanted(name)) skipped++;
      else pending.push(handle.getFile().then((file) => { out.push({ file, path: prefix + name }); onFound?.(out.length); }));
    }
    await Promise.all(pending);
  };
  await walk(root, root.name + '/');
  return { list: out, skipped };
}

function filesFromList(fileList) {
  const all = Array.from(fileList);
  const list = all.filter((f) => wanted(f.name)).map((f) => ({ file: f, path: f.webkitRelativePath || f.name }));
  return { list, skipped: all.length - list.length };
}

/* ---------- key handling ---------- */

function setKey(key, source) {
  state.key = key;
  state.keySource = source;
  els.keyValue.textContent = R.keyToHex(key);
  els.keySource.textContent = source;
  els.copyKey.hidden = false;
  let changed = false;
  for (const it of state.items) {
    if (it.type.kind === 'audio' && !it.type.plain && it.head) { finalize(it); dropCard(it); changed = true; }
  }
  if (changed) render();
}

els.copyKey.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(R.keyToHex(state.key)); toast('Key copied'); }
  catch { toast('Could not copy. Select the key and copy it by hand.'); }
});

els.keyForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const key = R.parseKeyHex(els.keyInput.value);
  if (!key) { toast('A key is 32 hex characters (0-9, a-f).'); return; }
  setKey(key, 'entered by you');
  els.keyInput.value = '';
  toast('Key applied');
});

/* ---------- processing ---------- */

function finalize(it) {
  if (it.url) URL.revokeObjectURL(it.url);
  it.url = it.blob = it.block = null;
  it.ready = false;
  it.warning = null;
  it.needsKey = false;
  if (it.error) return;
  if (it.type.plain) { it.ready = true; return; }
  if (it.type.kind === 'audio' && !state.key) { it.needsKey = true; return; }
  // Images never need their own bytes here: the first 16 are always the PNG header.
  it.block = R.restoredBlock(it.head, it.type, state.key);
  if (it.type.kind === 'audio' && !R.audioLooksValid(it.block, it.type)) it.warning = 'Wrong key?';
  else if (it.signed === false) it.warning = 'Odd header';
  it.ready = true;
}

// The decrypted Blob and its URL are made only when a file is shown, viewed or saved:
// creating them for 16k files up front takes seconds.
const blobOf = (it) => (it.blob ||= it.type.plain ? it.file : R.decryptedBlob(it.file, it.block, it.type));
const urlOf = (it) => (it.url ||= URL.createObjectURL(blobOf(it)));

/** Read the first 40 bytes: header check, PNG size, and (for audio) the bytes to decrypt. */
async function readMeta(it) {
  try {
    it.head = await R.readHead(it.file);
    it.signed = R.hasSignature(it.head);
    if (it.type.kind === 'image') Object.assign(it, R.pngSize(it.head));
  } catch (err) {
    it.error = err.message || 'Could not read file';
  }
}

// Image sizes are read in the background after the files are already on screen.
const meta = { queue: [], running: false, done: 0 };
function queueMeta(items) {
  for (const it of items) meta.queue.push(it);
  if (!meta.running) runMeta();
}
async function runMeta() {
  meta.running = true;
  meta.done = 0;
  while (meta.queue.length) {
    // Small batches with a pause between them keep clicks and scrolling responsive.
    await new Promise((r) => setTimeout(r, 0));
    const batch = meta.queue.splice(0, 200);
    await pool(batch, 16, async (it) => {
      if (!it.head && !it.error) await readMeta(it);
      if (it.signed === false && !it.warning) it.warning = 'Odd header';
      refreshCard(it);
    });
    meta.done += batch.length;
    progress(meta.done, meta.done + meta.queue.length, 'Reading image sizes');
  }
  progress();
  meta.running = false;
  if (els.sort.value === 'dims') render();
  else updateStats();
}

async function addFiles({ list, skipped }) {
  const systems = list.filter((x) => x.file.name.toLowerCase() === 'system.json');
  const fresh = list.filter((x) => {
    if (!R.typeOf(x.file.name)) return false;
    const sig = x.path + '|' + x.file.size + '|' + x.file.lastModified;
    if (state.seen.has(sig)) return false;
    state.seen.add(sig);
    return true;
  });

  if (!state.key) {
    for (const s of systems) {
      const key = R.keyFromSystemJson(await s.file.text());
      if (key) { setKey(key, 'from System.json'); break; }
    }
  }

  if (!fresh.length) {
    if (systems.length && state.key) toast('Key loaded from System.json');
    else if (list.length) toast('Those files are already loaded.');
    else toast(skipped ? 'No RPG Maker encrypted files found there.' : 'Nothing to add.');
    return;
  }

  els.body.classList.add('has-files');
  els.workspace.hidden = false;

  const added = fresh.map(({ file, path }) => {
    const type = R.typeOf(file.name);
    const it = {
      id: nextId++, file, path, type, size: file.size,
      name: R.outputName(file.name, type), outPath: R.outputName(path, type), folder: dirname(path),
    };
    if (!type.plain && file.size < 32) it.error = 'File is too small';
    state.byId.set(it.id, it);
    return it;
  });
  const encImages = added.filter((it) => !it.type.plain && it.type.kind === 'image' && !it.error);
  const encAudio = added.filter((it) => !it.type.plain && it.type.kind === 'audio' && !it.error);

  // Audio must be read up front (its first bytes get decrypted); usually far fewer files than images.
  let done = 0;
  if (encAudio.length) progress(0, encAudio.length, 'Reading audio');
  await pool(encAudio, 16, async (it) => {
    await readMeta(it);
    if (++done % 50 === 0) progress(done, encAudio.length, 'Reading audio');
  });
  progress();

  if (!state.key) {
    for (const img of encImages.slice(0, 8)) {
      await readMeta(img);
      if (img.signed) { setKey(R.keyFromImageHead(img.head), 'recovered from ' + img.name); break; }
    }
  }

  added.forEach(finalize);
  state.items.push(...added);
  rebuildFolderFilter();
  render();
  queueMeta(encImages.filter((it) => !it.head));

  const needKey = added.filter((it) => it.needsKey).length;
  if (needKey) toast(`${needKey} audio file(s) need the key. Add System.json or any image from the same game, or paste the key.`, 6000);
  else toast(`Added ${added.length.toLocaleString()} file(s)` + (skipped ? ` · ignored ${skipped.toLocaleString()} other file(s)` : ''));
}

/* ---------- rendering ---------- */

function rebuildFolderFilter() {
  const current = els.folder.value;
  const folders = [...new Set(state.items.map((it) => it.folder))].sort(collator.compare);
  els.folder.replaceChildren(new Option('All folders', ''), ...folders.filter(Boolean).map((f) => new Option(f, f)));
  els.folder.hidden = folders.filter(Boolean).length < 2;
  els.folder.value = folders.includes(current) ? current : '';
}

const SORTS = {
  path: (a, b) => collator.compare(a.folder, b.folder) || collator.compare(a.name, b.name),
  name: (a, b) => collator.compare(a.name, b.name),
  size: (a, b) => b.size - a.size,
  dims: (a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0),
};

function computeView() {
  const q = els.search.value.trim().toLowerCase();
  const kind = els.kind.value;
  const folder = els.folder.value;
  const kindOk = {
    all: () => true,
    image: (it) => it.type.kind === 'image',
    audio: (it) => it.type.kind === 'audio',
    enc: (it) => !it.type.plain,
    plain: (it) => it.type.plain,
  }[kind];
  state.view = state.items
    .filter((it) => kindOk(it)
      && (!folder || it.folder === folder)
      && (!q || it.path.toLowerCase().includes(q)))
    .sort(SORTS[els.sort.value]);
}

const AUDIO_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';

const subText = (it) => [it.width ? `${it.width}×${it.height}` : it.type.ext.toUpperCase(), fmtSize(it.size), it.folder].filter(Boolean).join(' · ');

// Thumbnails only hold an image while near the screen, so 16k files don't keep 16k decoded images in memory.
const imgObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    const img = e.target._img;
    if (!img) continue;
    if (e.isIntersecting) { if (!img.getAttribute('src')) img.src = e.target._url; }
    else if (img.getAttribute('src')) img.removeAttribute('src');
  }
}, { rootMargin: '1200px 0px' });

function buildCard(it) {
  const card = document.createElement('div');
  card.className = 'card' + (it.type.kind === 'audio' ? ' audio' : '') + (it.error || it.needsKey ? ' bad' : '');
  card.dataset.id = it.id;

  let thumb;
  if (it.type.kind === 'image') {
    thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'thumb';
    thumb.setAttribute('aria-label', 'View ' + it.name);
    if (it.ready && !it.error) {
      const img = new Image();
      img.decoding = 'async';
      img.alt = '';
      thumb.append(img);
      card._img = img;
      card._url = urlOf(it);
      imgObserver.observe(card);
    } else {
      thumb.textContent = '⚠';
      thumb.disabled = true;
    }
  } else {
    thumb = document.createElement('div');
    thumb.className = 'thumb';
    thumb.innerHTML = AUDIO_ICON;
    if (it.ready) {
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.preload = 'none';
      audio.src = urlOf(it);
      thumb.append(audio);
    }
  }

  const metaEl = document.createElement('div');
  metaEl.className = 'meta';
  const name = document.createElement('div');
  name.className = 'name';
  name.textContent = it.name;
  name.title = it.outPath;
  const sub = document.createElement('div');
  sub.className = 'sub';
  sub.textContent = subText(it);
  sub.title = it.folder;

  const row = document.createElement('div');
  row.className = 'row';
  const badge = document.createElement('span');
  row.append(badge);
  setBadge(badge, it);
  if (it.ready) {
    const a = document.createElement('a');
    a.className = 'btn small dl';
    a.href = urlOf(it);
    a.download = it.name;
    a.textContent = 'Download';
    row.append(a);
  }
  metaEl.append(name, sub, row);
  card.append(thumb, metaEl);
  return card;
}

function setBadge(badge, it) {
  const status = it.error || (it.needsKey && 'Needs key') || it.warning;
  badge.className = '';
  badge.textContent = '';
  if (status) {
    badge.className = 'badge ' + (it.error || it.needsKey ? 'err' : 'warn');
    badge.textContent = status;
  } else if (it.type.plain) {
    badge.className = 'badge plain';
    badge.textContent = 'Not encrypted';
  }
}

/** Update a card in place after its size / header info arrives. */
function refreshCard(it) {
  if (!it.el) return;
  it.el.querySelector('.sub').textContent = subText(it);
  setBadge(it.el.querySelector('.row > span'), it);
}

/** Throw away a card so it is rebuilt next time (e.g. its status changed). */
function dropCard(it) {
  if (!it.el) return null;
  imgObserver.unobserve(it.el);
  const old = it.el;
  it.el = null;
  return old;
}

/* Sections: one per folder (or one unnamed section when not sorted by folder).
   Cards are added in chunks as a section's end scrolls near the screen, and a
   collapse only hides that section, so nothing else is touched. */
const CHUNK = 120;
let sections = [];

const moreObserver = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) fillSection(e.target._section);
}, { rootMargin: '1500px 0px' });

function fillSection(sec) {
  if (sec.collapsed || sec.shown >= sec.items.length) return;
  const end = Math.min(sec.items.length, sec.shown + CHUNK);
  const frag = document.createDocumentFragment();
  for (let i = sec.shown; i < end; i++) {
    const it = sec.items[i];
    frag.append((it.el ||= buildCard(it)));
  }
  sec.shown = end;
  sec.body.append(frag);
  // Re-observing makes the observer report again if the end is still near the screen.
  moreObserver.unobserve(sec.sentinel);
  if (sec.shown < sec.items.length) moreObserver.observe(sec.sentinel);
  else sec.sentinel.remove();
}

function buildGroupHeader(sec) {
  const h = document.createElement('h2');
  h.className = 'group';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.dataset.folder = sec.folder;
  btn.setAttribute('aria-expanded', String(!sec.collapsed));
  btn.title = 'Click to show or hide this folder';
  btn._section = sec;
  const chevron = document.createElement('span');
  chevron.className = 'chev';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.textContent = '▾';
  const n = document.createElement('span');
  n.className = 'count';
  n.textContent = sec.items.length.toLocaleString();
  btn.append(chevron, sec.folder || 'Files', n);
  h.append(btn);
  sec.button = btn;
  return h;
}

function setSectionCollapsed(sec, collapse, fillNow = true) {
  if (!sec.button || sec.collapsed === collapse) return;
  sec.collapsed = collapse;
  collapse ? state.collapsed.add(sec.folder) : state.collapsed.delete(sec.folder);
  sec.el.classList.toggle('collapsed', collapse);
  sec.button.setAttribute('aria-expanded', String(!collapse));
  // One section opened by a click: show its first cards at once. For "Expand all",
  // leave it to the observer so only sections near the screen build cards.
  if (!collapse && sec.shown === 0 && fillNow) fillSection(sec);
}

function render() {
  computeView();
  moreObserver.disconnect();
  const grouped = els.sort.value === 'path';
  const groups = new Map();
  if (grouped) {
    for (const it of state.view) {
      let list = groups.get(it.folder);
      if (!list) groups.set(it.folder, (list = []));
      list.push(it);
    }
  } else if (state.view.length) {
    groups.set(null, state.view);
  }

  sections = [];
  const frag = document.createDocumentFragment();
  for (const [folder, items] of groups) {
    const sec = { folder, items, shown: 0, collapsed: grouped && state.collapsed.has(folder) };
    sec.el = document.createElement('section');
    sec.el.className = 'folder' + (sec.collapsed ? ' collapsed' : '');
    if (grouped) sec.el.append(buildGroupHeader(sec));
    sec.body = document.createElement('div');
    sec.body.className = 'cards';
    sec.sentinel = document.createElement('div');
    sec.sentinel.className = 'sentinel';
    sec.sentinel._section = sec;
    sec.el.append(sec.body, sec.sentinel);
    frag.append(sec.el);
    sections.push(sec);
  }
  els.grid.replaceChildren(frag);

  // Fill roughly the first screen right away (no blank flash), the rest as you scroll.
  let budget = CHUNK;
  for (const sec of sections) {
    if (budget <= 0) break;
    if (sec.collapsed) continue;
    fillSection(sec);
    budget -= sec.shown;
  }
  for (const sec of sections) if (sec.shown < sec.items.length) moreObserver.observe(sec.sentinel);

  els.groupTools.hidden = !grouped || !sections.length;
  els.empty.hidden = state.view.length > 0 || state.items.length === 0;
  updateStats();
}

function updateStats() {
  const items = state.items;
  let images = 0, needKey = 0, errors = 0, total = 0, plain = 0, ready = 0;
  const folders = new Set();
  for (const it of items) {
    if (it.type.kind === 'image') images++;
    if (it.needsKey) needKey++;
    if (it.error) errors++;
    if (it.type.plain) plain++;
    total += it.size;
    folders.add(it.folder);
  }
  for (const it of state.view) if (it.ready) ready++;
  const audio = items.length - images;
  const parts = [`${images.toLocaleString()} image${images === 1 ? '' : 's'}`];
  if (audio) parts.push(`${audio.toLocaleString()} audio`);
  if (plain) parts.push(`${plain.toLocaleString()} not encrypted`);
  if (folders.size > 1) parts.push(`${folders.size.toLocaleString()} folders`);
  parts.push(fmtSize(total));
  if (state.view.length !== items.length) parts.push(`showing ${state.view.length.toLocaleString()}`);
  els.stats.replaceChildren(parts.join(' · '));
  for (const [n, label] of [[needKey, 'need key'], [errors, 'failed']]) {
    if (!n) continue;
    const s = document.createElement('span');
    s.className = 'err';
    s.textContent = ` · ${n.toLocaleString()} ${label}`;
    els.stats.append(s);
  }
  els.zipBtn.textContent = `Download ZIP (${ready.toLocaleString()})`;
  els.zipBtn.disabled = !ready;
  els.saveBtn.disabled = !ready;
}

const itemOfCard = (el) => state.byId.get(+el.closest('.card')?.dataset.id);

// Unencrypted images (and images loaded before their size was read): take the size from the image.
els.grid.addEventListener('load', (e) => {
  if (e.target.tagName !== 'IMG') return;
  const it = itemOfCard(e.target);
  if (!it || it.width) return;
  it.width = e.target.naturalWidth;
  it.height = e.target.naturalHeight;
  refreshCard(it);
}, true);

// Images that turn out not to be valid.
els.grid.addEventListener('error', (e) => {
  if (e.target.tagName !== 'IMG' || !e.target.getAttribute('src')) return;
  const it = itemOfCard(e.target);
  if (!it || it.error) return;
  it.error = 'Not a valid image';
  const old = dropCard(it);
  old?.replaceWith((it.el = buildCard(it)));
  updateStats();
}, true);

$('collapseAll').addEventListener('click', () => sections.forEach((s) => setSectionCollapsed(s, true)));
$('expandAll').addEventListener('click', () => sections.forEach((s) => setSectionCollapsed(s, false, false)));

els.grid.addEventListener('click', (e) => {
  const group = e.target.closest('.group button');
  if (group) {
    setSectionCollapsed(group._section, !group._section.collapsed);
    return;
  }
  const thumb = e.target.closest('button.thumb');
  if (thumb) openViewer(+thumb.closest('.card').dataset.id);
});

let searchTimer;
els.search.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(render, 120); });
[els.kind, els.folder, els.sort].forEach((el) => el.addEventListener('change', render));

/* ---------- display preferences ---------- */

function setBg(bg) {
  els.body.classList.remove('bg-checker', 'bg-dark', 'bg-light');
  els.body.classList.add('bg-' + bg);
  document.querySelectorAll('.seg [data-bg]').forEach((b) => b.classList.toggle('active', b.dataset.bg === bg));
  store.set('bg', bg);
}
document.querySelectorAll('.seg [data-bg]').forEach((b) => b.addEventListener('click', () => setBg(b.dataset.bg)));
setBg(store.get('bg') || 'checker');

els.pixelated.checked = store.get('pixelated') === '1';
els.body.classList.toggle('pixelated', els.pixelated.checked);
els.pixelated.addEventListener('change', () => {
  els.body.classList.toggle('pixelated', els.pixelated.checked);
  store.set('pixelated', els.pixelated.checked ? '1' : '0');
});

els.thumb.value = store.get('thumb') || els.thumb.value;
const applyThumb = () => document.documentElement.style.setProperty('--thumb', els.thumb.value + 'px');
applyThumb();
els.thumb.addEventListener('input', () => { applyThumb(); store.set('thumb', els.thumb.value); });

$('themeBtn').addEventListener('click', () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  store.set('theme', root.dataset.theme);
});

/* ---------- input: pickers and drag & drop ---------- */

$('pickFiles').addEventListener('click', (e) => { e.stopPropagation(); els.fileInput.click(); });
// Prefer the File System Access API: Chrome / Edge then ask to *view* the folder
// instead of showing the classic "Upload N files to this site?" prompt.
// Other browsers fall back to the classic folder input (also local-only).
$('pickFolder').addEventListener('click', async (e) => {
  e.stopPropagation();
  if (!('showDirectoryPicker' in window)) { els.folderInput.click(); return; }
  let dir;
  try {
    dir = await window.showDirectoryPicker({ id: 'game-folder', mode: 'read' });
  } catch (err) {
    if (err.name !== 'AbortError') toast('Could not open that folder. Try dragging it onto the page instead.', 6000);
    return;
  }
  try {
    toast(`Scanning "${dir.name}"…`, 60_000);
    let last = 0;
    const found = await filesFromDirHandle(dir, (n) => {
      if (n - last >= 200) { last = n; toast(`Scanning "${dir.name}"… ${n.toLocaleString()} files found`, 60_000); }
    });
    await addFiles(found);
  } catch (err) {
    reportError(err);
  }
});
$('addMore').addEventListener('click', () => els.fileInput.click());
// Only clicks on the empty drop area open the file picker. The pickers' own
// synthetic clicks bubble up to here and must not trigger a second picker.
els.drop.addEventListener('click', (e) => {
  if (e.target.closest('button, input')) return;
  els.fileInput.click();
});
els.drop.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); els.fileInput.click(); }
});
for (const input of [els.fileInput, els.folderInput]) {
  input.addEventListener('change', () => {
    const files = filesFromList(input.files);
    input.value = '';
    addFiles(files).catch(reportError);
  });
}

let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if (dragDepth++ === 0) els.overlay.hidden = false;
});
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('dragleave', () => { if (dragDepth && --dragDepth === 0) els.overlay.hidden = true; });
window.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  els.overlay.hidden = true;
  // Entries must be taken synchronously, before any await.
  const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  const fallback = e.dataTransfer.files;
  try {
    await addFiles(entries.length ? await filesFromEntries(entries) : filesFromList(fallback));
  } catch (err) {
    reportError(err);
  }
});

function reportError(err) {
  console.error(err);
  progress();
  toast('Something went wrong: ' + (err?.message || err));
}

/* ---------- export ---------- */

function exportEntries() {
  const used = new Set();
  return state.view.filter((it) => it.ready).map((it) => {
    let name = it.outPath;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = it.outPath.replace(/(\.[^.]+)$/, ` (${n})$1`);
    used.add(name.toLowerCase());
    return { name, blob: blobOf(it) };
  });
}

function zipName() {
  const roots = new Set(state.view.map((it) => (it.path.includes('/') ? it.path.split('/')[0] : '')));
  const root = roots.size === 1 ? [...roots][0] : '';
  return (root || 'rpgmv') + '-decrypted.zip';
}

els.zipBtn.addEventListener('click', async () => {
  const entries = exportEntries();
  if (!entries.length) return;
  els.zipBtn.disabled = true;
  try {
    const zip = await makeZip(entries, (d, t) => { if (d % 20 === 0 || d === t) progress(d, t, 'Zipping'); });
    progress();
    const url = URL.createObjectURL(zip);
    const a = Object.assign(document.createElement('a'), { href: url, download: zipName() });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    toast(`ZIP ready: ${entries.length.toLocaleString()} file(s), ${fmtSize(zip.size)}`);
  } catch (err) {
    reportError(err);
  } finally {
    els.zipBtn.disabled = false;
  }
});

if ('showDirectoryPicker' in window) {
  els.saveBtn.hidden = false;
  els.saveBtn.addEventListener('click', async () => {
    const entries = exportEntries();
    if (!entries.length) return;
    let root;
    try { root = await window.showDirectoryPicker({ mode: 'readwrite' }); }
    catch { return; } // cancelled
    els.saveBtn.disabled = true;
    try {
      const dirs = new Map();
      const getDir = async (path) => {
        if (!path) return root;
        if (!dirs.has(path)) {
          dirs.set(path, (async () => {
            const parent = await getDir(dirname(path));
            return parent.getDirectoryHandle(path.split('/').pop(), { create: true });
          })());
        }
        return dirs.get(path);
      };
      let done = 0;
      await pool(entries, 8, async ({ name, blob }) => {
        const dir = await getDir(dirname(name));
        const fh = await dir.getFileHandle(name.split('/').pop(), { create: true });
        const w = await fh.createWritable();
        await w.write(blob);
        await w.close();
        if (++done % 20 === 0) progress(done, entries.length, 'Saving');
      });
      progress();
      toast(`Saved ${entries.length.toLocaleString()} file(s) to "${root.name}"`);
    } catch (err) {
      reportError(err);
    } finally {
      els.saveBtn.disabled = false;
    }
  });
}

$('clearAll').addEventListener('click', () => {
  for (const it of state.items) if (it.url) URL.revokeObjectURL(it.url);
  meta.queue.length = 0;
  imgObserver.disconnect();
  moreObserver.disconnect();
  sections = [];
  Object.assign(state, freshState());
  els.grid.replaceChildren();
  els.keyValue.textContent = 'not found yet';
  els.keySource.textContent = '';
  els.copyKey.hidden = true;
  els.search.value = '';
  els.kind.value = 'all';
  rebuildFolderFilter();
  els.workspace.hidden = true;
  els.body.classList.remove('has-files');
});

/* ---------- viewer ---------- */

const V = {
  dialog: $('viewer'), stage: $('stage'), img: $('vImg'),
  list: [], index: 0, s: 1, x: 0, y: 0, fit: 1, atFit: true,
};

function openViewer(id) {
  V.list = state.view.filter((it) => it.type.kind === 'image' && it.ready && !it.error);
  V.index = Math.max(0, V.list.findIndex((it) => it.id === id));
  if (!V.list.length) return;
  V.dialog.showModal();
  showImage();
}

function showImage() {
  const it = V.list[V.index];
  const img = V.img;
  img.style.visibility = 'hidden';
  const setMeta = (w, h) => {
    $('vMeta').textContent = [w ? `${w}×${h}` : '', fmtSize(it.size), it.folder].filter(Boolean).join(' · ');
  };
  img.onload = () => { setMeta(img.naturalWidth, img.naturalHeight); fitImage(); img.style.visibility = ''; };
  img.src = urlOf(it);
  $('vName').textContent = it.name;
  setMeta(it.width, it.height);
  $('vCounter').textContent = `${V.index + 1} / ${V.list.length}`;
  const multi = V.list.length > 1;
  $('vPrev').hidden = $('vNext').hidden = $('vCounter').hidden = !multi;
}

function step(d) {
  if (V.list.length < 2) return;
  V.index = (V.index + d + V.list.length) % V.list.length;
  showImage();
}

function applyTransform() {
  V.img.style.transform = `translate(${V.x}px, ${V.y}px) scale(${V.s})`;
  $('vZoomLabel').textContent = Math.round(V.s * 100) + '%';
}

function center(scale) {
  const r = V.stage.getBoundingClientRect();
  V.s = scale;
  V.x = (r.width - V.img.naturalWidth * scale) / 2;
  V.y = (r.height - V.img.naturalHeight * scale) / 2;
  applyTransform();
}

function fitImage() {
  const r = V.stage.getBoundingClientRect();
  const w = V.img.naturalWidth || 1;
  const h = V.img.naturalHeight || 1;
  V.fit = Math.min((r.width - 32) / w, (r.height - 32) / h, 4);
  V.atFit = true;
  center(V.fit);
}

function zoomAt(scale, cx, cy) {
  const r = V.stage.getBoundingClientRect();
  if (cx == null) { cx = r.width / 2; cy = r.height / 2; }
  const ns = Math.min(64, Math.max(0.02, scale));
  V.x = cx - (cx - V.x) * (ns / V.s);
  V.y = cy - (cy - V.y) * (ns / V.s);
  V.s = ns;
  V.atFit = false;
  applyTransform();
}

$('vZoomIn').addEventListener('click', () => zoomAt(V.s * 1.25));
$('vZoomOut').addEventListener('click', () => zoomAt(V.s / 1.25));
$('vZoomLabel').addEventListener('click', fitImage);
$('vActual').addEventListener('click', () => { V.atFit = false; center(1); });
$('vPrev').addEventListener('click', () => step(-1));
$('vNext').addEventListener('click', () => step(1));
$('vClose').addEventListener('click', () => V.dialog.close());
$('vDownload').addEventListener('click', () => {
  const it = V.list[V.index];
  const a = Object.assign(document.createElement('a'), { href: urlOf(it), download: it.name });
  document.body.append(a);
  a.click();
  a.remove();
});
V.dialog.addEventListener('close', () => { V.img.removeAttribute('src'); });
window.addEventListener('resize', () => { if (V.dialog.open && V.atFit) fitImage(); });

V.dialog.addEventListener('keydown', (e) => {
  if (e.target.closest('input, select')) return;
  const map = {
    ArrowLeft: () => step(-1), ArrowRight: () => step(1),
    '+': () => zoomAt(V.s * 1.25), '=': () => zoomAt(V.s * 1.25), '-': () => zoomAt(V.s / 1.25),
    0: fitImage, 1: () => { V.atFit = false; center(1); },
  };
  if (map[e.key]) { e.preventDefault(); map[e.key](); }
});

V.stage.addEventListener('wheel', (e) => {
  e.preventDefault();
  const r = V.stage.getBoundingClientRect();
  zoomAt(V.s * Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
}, { passive: false });

V.stage.addEventListener('dblclick', (e) => {
  if (e.target.closest('button')) return;
  const r = V.stage.getBoundingClientRect();
  if (V.atFit) zoomAt(V.fit < 1 ? 1 : V.fit * 2, e.clientX - r.left, e.clientY - r.top);
  else fitImage();
});

// Drag to pan, two fingers to pinch-zoom.
const pointers = new Map();
let pinch = null;
V.stage.addEventListener('pointerdown', (e) => {
  if (e.target.closest('button')) return;
  V.stage.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  V.stage.classList.add('dragging');
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), s: V.s };
  }
});
V.stage.addEventListener('pointermove', (e) => {
  const prev = pointers.get(e.pointerId);
  if (!prev) return;
  const cur = { x: e.clientX, y: e.clientY };
  pointers.set(e.pointerId, cur);
  if (pointers.size === 2 && pinch) {
    const [a, b] = [...pointers.values()];
    const r = V.stage.getBoundingClientRect();
    zoomAt(pinch.s * (Math.hypot(a.x - b.x, a.y - b.y) / pinch.dist), (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
  } else if (pointers.size === 1) {
    V.x += cur.x - prev.x;
    V.y += cur.y - prev.y;
    V.atFit = false;
    applyTransform();
  }
});
const endPointer = (e) => {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinch = null;
  if (!pointers.size) V.stage.classList.remove('dragging');
};
V.stage.addEventListener('pointerup', endPointer);
V.stage.addEventListener('pointercancel', endPointer);
