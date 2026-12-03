const vscode = acquireVsCodeApi();
const byId = (id) => document.getElementById(id);
const audio = byId('audio');
const position = byId('position');
const speed = byId('speed');
const volume = byId('volume');
const barVolume = byId('bar-volume');
const barVolumeButton = byId('bar-volume-button');
const barVolumePop = byId('bar-volume-pop');
const status = byId('status');
const play = byId('play');
const lyrics = byId('lyrics');
const lyricsLines = byId('lyrics-lines');
const lyricsStatus = byId('lyrics-status');

const preferences = vscode.getState() || {};
if ([...speed.options].some((option) => option.value === preferences.speed)) speed.value = preferences.speed;
if (Number.isFinite(preferences.volume)) volume.value = preferences.volume;
if (barVolume) barVolume.value = volume.value;
audio.volume = Number(volume.value);

let source;
let ready = false;
let changing = false;
let auditioned = false;
let startPending = false;
let failed = false;
let dragging = false;
let lastReported = -1;
let lastEnded = false;
let signedIn = false;
let section = 'recent';
let activity;
let timedLyrics = [];
let activeLyric = -1;
const contentType = byId('content-type');
let bookLibrary = '';
let musicLibrarySource = '';
let musicTab = 'songs';
let musicGroup;
const musicTabs = byId('music-tabs');
const musicGroupHeader = byId('music-group');
// 点分组标题回到列表顶部，长列表滚下去以后不用一路往上拖。
byId('music-group-title').addEventListener('click', () => {
  byId('catalog').scrollTo({ top: 0, behavior: 'smooth' });
});
let sectionBeforeAbout = 'recent';
let aboutRequest = 0;
let request = 0;
let catalogItems = [];
let selectingSongs = false;
let selectionKey;
const selectedSongs = new Set();
const catalogCache = new Map();
let chapterItems = [];
const pageSize = 100;
let catalogLimit = pageSize;
let chapterPage = 0;

function time(value) {
  const total = Math.max(0, Math.floor(value));
  const hours = Math.floor(total / 3600);
  const minutes = String(Math.floor(total / 60) % 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${minutes.padStart(2, '0')}:${seconds}` : `${minutes}:${seconds}`;
}

function current() {
  if (!ready) return source?.position || 0;
  // offset 是流式转码的起点：服务端从这段开始转，音频自己的 0 秒对应源里的 offset 秒。
  return audio.currentTime + (source?.offset || 0);
}

function applyPlaybackRate() {
  const rate = source?.music ? 1 : Number(speed.value);
  audio.defaultPlaybackRate = rate;
  audio.playbackRate = rate;
}

function parseLyrics(text) {
  const offset = Number(text.match(/^\s*\[offset:\s*([+-]?\d+)\]/im)?.[1] || 0) / 1000;
  const stamp = /\[(\d+):(\d{2}(?:[.:]\d+)?)\]/g;
  const metadata = /^\s*\[(?:ar|al|ti|au|by|offset|re|ve|length|id):[^\]]*\]\s*$/i;
  const timed = [];
  const plain = [];
  for (const raw of text.split(/\r?\n/)) {
    if (metadata.test(raw)) continue;
    const timestamps = [...raw.matchAll(stamp)];
    const words = raw.replace(stamp, '').trim();
    if (!words) continue;
    if (!timestamps.length) plain.push({ text: words });
    for (const [, minutes, seconds] of timestamps) {
      timed.push({ text: words, time: Number(minutes) * 60 + Number(seconds.replace(':', '.')) - offset });
    }
  }
  return timed.length ? timed.sort((a, b) => a.time - b.time) : plain;
}

function renderLyrics(text, pending = false, failed = false) {
  const lines = parseLyrics(text);
  timedLyrics = lines[0]?.time === undefined ? [] : lines;
  activeLyric = -1;
  lyricsLines.replaceChildren(...lines.map(({ text: words }) => {
    const line = document.createElement('p');
    line.textContent = words;
    return line;
  }));
  lyricsLines.scrollTop = 0;
  lyricsLines.hidden = !lines.length;
  lyricsStatus.hidden = !!lines.length;
  lyricsStatus.textContent = pending ? '正在加载歌词…' : failed ? '歌词加载失败。' : '暂无歌词。';
  syncLyrics();
}

function syncLyrics(recenter = false) {
  if (lyrics.hidden || section !== 'playback' || !timedLyrics.length) return;
  const time = current();
  const index = timedLyrics.findLastIndex((line) => line.time <= time);
  if (index === activeLyric && !recenter) return;
  activeLyric = index;
  const timestamp = timedLyrics[index]?.time;
  let first;
  for (const [i, line] of timedLyrics.entries()) {
    const element = lyricsLines.children[i];
    if (line.time === timestamp) {
      element.setAttribute('aria-current', 'true');
      first ??= element;
    } else {
      element.removeAttribute('aria-current');
    }
  }
  lyricsLines.scrollTop = first ? first.offsetTop - (lyricsLines.clientHeight - first.offsetHeight) / 2 : 0;
}

function duration() {
  if (!source) return 0;
  const offset = source.offset || 0;
  const actual = Number.isFinite(audio.duration) ? audio.duration + offset : 0;
  return actual || source.duration;
}

// 流式转码没有 Content-Length，浏览器只能当直播流处理，拖动不可用。
function seekable() {
  return Number.isFinite(audio.duration);
}

function render() {
  const total = duration();
  const canSeek = seekable();
  position.disabled = !ready || !total || changing || failed || !canSeek;
  if (!dragging) {
    position.max = total;
    position.value = current();
    byId('elapsed').value = time(current());
  }
  byId('duration').value = total ? time(total) : '—';
  const loading = source && !failed && (changing || (!ready && source.autoplay) ||
    (!audio.paused && !audio.ended && audio.readyState < audio.HAVE_FUTURE_DATA));
  const mode = loading ? 'loading' : failed ? 'retry' : audio.paused ? 'play' : 'pause';
  if (play.dataset.mode !== mode) {
    const label = { loading: '正在加载…', play: '播放', pause: '暂停', retry: '重试' }[mode];
    play.dataset.mode = mode;
    play.title = label;
    play.setAttribute('aria-label', label);
  }
  play.disabled = !source || changing;
  byId('rewind').disabled = !ready || changing || failed || !canSeek;
  byId('forward').disabled = !ready || !total || changing || failed || !canSeek;
  syncLyrics();
}

function send(type, fields = {}) {
  vscode.postMessage({ type, serial: source?.serial, ...fields });
}

function updatePlaybackVisibility() {
  byId('playback-bar').hidden = !signedIn || !source;
  byId('now-playing').hidden = !signedIn || section !== 'playback' || !source;
  byId('no-playback').hidden = !signedIn || section !== 'playback' || Boolean(source);
}

function showSection(next, reload = false) {
  const changed = section !== next;
  if (next === 'about' && changed) sectionBeforeAbout = section;
  section = next;
  const about = section === 'about';
  const catalog = section === 'browse' || section === 'recent';
  byId('about').hidden = !about;
  byId('signed-out').hidden = signedIn || about;
  byId('navigation').hidden = !signedIn || about;
  byId('catalog').hidden = !signedIn || !catalog;
  updatePlaybackVisibility();
  for (const tab of ['browse', 'recent', 'playback']) {
    byId(tab).setAttribute('aria-pressed', String(tab === section));
  }
  if (about) {
    byId('server-version').textContent = signedIn ? '正在读取…' : '未连接服务器';
    if (signedIn) send('about', { request: ++aboutRequest });
    byId('about-back').focus({ preventScroll: true });
  } else if (signedIn && catalog && (changed || reload)) {
    byId('catalog-search').value = '';
    fetchCatalog();
  } else if (signedIn && section === 'playback' && changed) {
    syncLyrics(true);
  }
}

function fetchCatalog(refresh = false) {
  const library = byId('library');
  const key = catalogKey();
  if (key !== selectionKey) {
    selectionKey = key;
    selectingSongs = false;
    selectedSongs.clear();
  }
  const cached = catalogCache.get(key);
  const music = contentType.value === 'music';
  const musicLibrary = music && section === 'browse';
  musicTabs.hidden = !musicLibrary;
  byId('create-playlist').hidden = !musicLibrary || musicTab !== 'playlists' || !!musicGroup;
  musicGroupHeader.hidden = !musicLibrary || !musicGroup;
  byId('music-group-title').textContent = musicGroup?.title || '';
  for (const button of musicTabs.querySelectorAll('[data-music-tab]')) {
    button.setAttribute('aria-pressed', String(button.dataset.musicTab === musicTab));
  }
  const search = byId('catalog-search');
  const searchDialog = byId('catalog-search-dialog');
  const searchContainer = musicLibrary ? searchDialog.querySelector('form') : byId('catalog-search-inline');
  if (search.parentElement !== searchContainer) searchContainer.append(search);
  if (!musicLibrary && searchDialog.open) searchDialog.close();
  if (musicLibrary && library.parentElement !== musicTabs) musicTabs.prepend(library);
  if (!musicLibrary && library.parentElement === musicTabs) byId('refresh').before(library);
  catalogLimit = pageSize;
  catalogItems = cached || [];
  renderCatalog();
  if (!cached) byId('catalog-status').textContent = '正在加载…';
  library.hidden = section !== 'browse' || (music && musicTab === 'playlists') ||
    library.dataset.contentType !== contentType.value || library.options.length < (music ? 2 : 3);
  send('catalog', {
    request: ++request, section, contentType: contentType.value,
    libraryId: music ? musicLibrarySource : bookLibrary,
    catalogKey: key, musicTab, groupId: musicGroup?.id, refresh,
  });
}

function catalogKey() {
  if (section === 'recent') return 'recent:' + contentType.value;
  if (contentType.value === 'music') return JSON.stringify(['music', musicTab, musicGroup?.id,
    musicTab === 'playlists' ? '' : musicLibrarySource]);
  return 'browse:' + bookLibrary;
}

function selectMusicCategory(tab, group) {
  musicTab = tab;
  musicGroup = group;
  byId('catalog-search').value = '';
  fetchCatalog();
}

function receiveCatalog(items) {
  catalogCache.set(catalogKey(), items);
  const unchanged = catalogItems.length === items.length && items.every((item, index) => {
    const previous = catalogItems[index];
    return item.id === previous.id && item.group === previous.group && item.title === previous.title
      && item.detail === previous.detail && item.cover === previous.cover
      && item.position?.platform === previous.position?.platform
      && item.position?.client_type === previous.position?.client_type
      && item.position?.device_name === previous.position?.device_name;
  });
  catalogItems = items;
  if (selectedSongs.size) {
    const available = new Set(items.map(item => item.id));
    for (const id of selectedSongs) if (!available.has(id)) selectedSongs.delete(id);
  }
  if (!unchanged || !items.length) renderCatalog();
}

function matchingItems(kind, items) {
  const filter = byId(kind + '-search').value.trim().toLocaleLowerCase();
  if (kind === 'chapter' && filter) {
    const query = filter.replace(/\s+/g, '');
    return items.filter(({ title }) => title.replace(/\s+/g, '').includes(query));
  }
  return filter ? items.filter(({ title, detail }) =>
    (title + ' ' + detail).toLocaleLowerCase().includes(filter)) : items;
}

function playbackIcons(position) {
  const platform = position.platform?.trim() || '';
  const name = position.device_name?.trim() || '';
  const explicit = position.client_type?.trim().toLowerCase();
  const legacyVSCode = name.toLowerCase() === 'vs code';
  const type = explicit || (legacyVSCode ? 'vscode' : '');
  const paths = {
    windows: 'M3 5l8-1v7H3zm10-1 8-1v8h-8zM3 13h8v7l-8-1zm10 0h8v8l-8-1z',
    mac: 'M5 5h14v11H5zM2 18h20v2H2z',
    linux: 'M3 4h18v13h-8v2h4v2H7v-2h4v-2H3z',
    android: 'M6 9 4 5l1.5-1L8 8a9 9 0 0 1 8 0l2.5-4L20 5l-2 4a9 9 0 0 1 3 7v3H3v-3a9 9 0 0 1 3-7zM7 13v2h2v-2zm8 0v2h2v-2z',
    web: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm-7 9a7 7 0 0 1 14 0zm0 2h14a7 7 0 0 1-14 0z',
  };
  const icons = document.createElement('span');
  icons.className = 'playback-icons';

  function glyph(label, drawing) {
    const xml = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(xml, 'svg');
    const path = document.createElementNS(xml, 'path');
    const title = document.createElementNS(xml, 'title');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
    title.textContent = label;
    path.setAttribute('fill', 'currentColor');
    path.setAttribute('fill-rule', 'evenodd');
    path.setAttribute('d', drawing);
    svg.append(title, path);
    return svg;
  }

  const phone = 'M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm0 3v13h10V5zm4 14v1h2v-1z';
  const key = platform.toLowerCase();
  const deviceLabel = [platform, legacyVSCode && type === 'vscode' ? '' : name].filter(Boolean).join(' · ');
  icons.append(glyph(deviceLabel || '未知设备',
    Object.hasOwn(paths, key) ? paths[key] : /^(iphone|ipad|ios|harmonyos)$/.test(key) ? phone : paths.linux));

  const clients = { croon: 'Croon', vscode: 'VS Code', jetbrains: 'JetBrains' };
  if (Object.hasOwn(clients, type)) {
    const image = document.createElement('img');
    image.src = document.querySelector('main').dataset[type + 'Icon'];
    image.alt = clients[type];
    image.title = clients[type];
    icons.append(image);
  } else {
    icons.append(glyph('未知播放应用', 'M4 4h7v7H4zm9 0h7v7h-7zm-9 9h7v7H4zm9 0h7v7h-7z'));
  }
  return icons;
}

function renderItems(kind, items, onSelect) {
  const list = byId(kind + '-items');
  const fragment = document.createDocumentFragment();
  for (const item of items) {
    const entry = document.createElement('li');
    const button = document.createElement('button');
    const text = document.createElement('span');
    const title = document.createElement('span');
    button.type = 'button';
    title.textContent = item.title;
    text.className = 'item-text';
    text.append(title);
    if (kind === 'catalog' && (!item.group || item.cover)) {
      button.className = contentType.value === 'music' ? 'book-item song-item' : 'book-item';
      const cover = document.createElement('span');
      cover.className = 'book-cover';
      cover.setAttribute('aria-hidden', 'true');
      if (item.cover) {
        const image = document.createElement('img');
        image.alt = '';
        image.loading = 'lazy';
        image.decoding = 'async';
        image.addEventListener('error', () => image.remove(), { once: true });
        image.src = item.cover;
        cover.append(image);
      }
      button.append(cover);
    }
    button.append(text);
    if (item.detail && (kind !== 'catalog' || contentType.value !== 'music' || section !== 'browse' || item.group)) {
      const detail = document.createElement('small');
      detail.textContent = item.detail;
      text.append(detail);
    }
    if (kind === 'catalog' && section === 'recent') text.append(playbackIcons(item.position || {}));
    if (kind === 'chapter' && item.id === source?.index) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => onSelect(item));
    entry.append(button);
    if (kind === 'catalog' && contentType.value === 'music' && !item.group) {
      button.dataset.songId = item.id;
      const add = document.createElement(selectingSongs ? 'input' : 'button');
      if (selectingSongs) {
        add.type = 'checkbox';
        add.checked = selectedSongs.has(item.id);
        add.className = 'song-select';
        add.setAttribute('aria-label', item.title);
        add.addEventListener('change', () => {
          if (add.checked) selectedSongs.add(item.id);
          else selectedSongs.delete(item.id);
          updateSelectedSongs();
        });
      } else {
        add.type = 'button';
        add.className = 'song-add';
        add.textContent = '＋';
        add.title = '添加到歌单';
        add.setAttribute('aria-label', '添加到歌单 · ' + item.title);
        add.addEventListener('click', () => send('playlistAction', { id: item.id, catalogKey: catalogKey() }));
      }
      entry.className = 'song-actions';
      entry.append(add);
    }
    fragment.append(entry);
  }
  list.replaceChildren(fragment);
  if (kind === 'catalog') highlightCurrentSong();
}

function highlightCurrentSong() {
  const id = source?.music ? source.trackId : null;
  for (const button of byId('catalog-items').querySelectorAll('[data-song-id]')) {
    if (id === Number(button.dataset.songId)) button.setAttribute('aria-current', 'true');
    else button.removeAttribute('aria-current');
  }
}

function updateSelectedSongs() {
  const add = byId('add-selected-songs');
  add.disabled = selectedSongs.size === 0;
  add.textContent = selectedSongs.size ? `添加到歌单 (${selectedSongs.size})` : '添加到歌单';
  const matches = matchingItems('catalog', catalogItems).filter(item => !item.group);
  byId('select-all-songs').textContent = matches.length && matches.every(item => selectedSongs.has(item.id))
    ? '取消全选' : '全选';
}

function renderCatalog() {
  const matches = matchingItems('catalog', catalogItems);
  byId('song-selection').hidden = contentType.value !== 'music' || !catalogItems.some(item => !item.group);
  byId('play-all-songs').hidden = section !== 'browse' || selectingSongs || !matches.some(item => !item.group);
  byId('select-songs').setAttribute('aria-pressed', String(selectingSongs));
  byId('select-songs').textContent = selectingSongs ? '完成' : '选择';
  byId('select-all-songs').hidden = byId('add-selected-songs').hidden = !selectingSongs;
  updateSelectedSongs();
  renderItems('catalog', matches.slice(0, catalogLimit), (item) => {
    if (item.group) selectMusicCategory(musicTab, item);
    else if (selectingSongs) {
      if (selectedSongs.has(item.id)) selectedSongs.delete(item.id);
      else selectedSongs.add(item.id);
      renderCatalog();
    } else openCatalogItem(item, matches);
  });
  byId('catalog-more').hidden = matches.length <= catalogLimit;
  byId('catalog-status').textContent = matches.length ? ''
    : byId('catalog-search').value.trim() ? '没有匹配的结果。'
      : section === 'recent' ? '还没有播放记录。'
        : contentType.value === 'music' ? '暂无内容。' : '当前媒体库没有书籍。';
}

function openCatalogItem(item, matches) {
  send('openItem', {
    id: item.id, section, contentType: contentType.value, catalogKey: catalogKey(),
    queueIds: contentType.value === 'music' && section !== 'recent'
      ? matches.filter(entry => !entry.group).map(entry => entry.id) : undefined,
  });
}

function renderChapters(locateCurrent = false) {
  const matches = matchingItems('chapter', chapterItems);
  const pageCount = Math.max(1, Math.ceil(matches.length / pageSize));
  const currentIndex = locateCurrent ? matches.findIndex(({ id }) => id === source?.index) : -1;
  if (currentIndex >= 0) chapterPage = Math.floor(currentIndex / pageSize);
  chapterPage = Math.min(pageCount - 1, Math.max(0, chapterPage));
  const start = chapterPage * pageSize;
  const list = byId('chapter-items');
  const restoreFocus = list.contains(document.activeElement);
  renderItems('chapter', matches.slice(start, start + pageSize), (item) => switchChapter(item.id));
  byId('chapter-status').textContent = matches.length ? '' : source?.music ? '没有匹配的歌曲。' : '没有匹配的章节。';
  byId('chapter-pages').hidden = pageCount <= 1;
  byId('chapter-page-number').value = `${chapterPage + 1} / ${pageCount}`;
  byId('chapter-previous-page').disabled = chapterPage === 0;
  byId('chapter-next-page').disabled = chapterPage + 1 >= pageCount;

  const scroll = byId('chapter-scroll');
  const currentChapter = list.querySelector('[aria-current="true"]');
  if (currentIndex >= 0 && currentChapter) {
    const offset = currentChapter.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    scroll.scrollTop += offset - (scroll.clientHeight - currentChapter.offsetHeight) / 2;
    if (restoreFocus) currentChapter.focus({ preventScroll: true });
  } else {
    scroll.scrollTop = 0;
  }
}

function toggleChapters(show) {
  byId('chapter-list').hidden = !show;
  lyrics.hidden = show || !source?.music;
  if (!lyrics.hidden) syncLyrics(true);
  byId('chapters').setAttribute('aria-expanded', String(show));
  if (show) {
    byId('chapter-search').value = '';
    chapterPage = 0;
    renderChapters(true);
    byId('chapter-search').focus({ preventScroll: true });
  }
}

function startActivity() {
  activity ??= { startedAt: new Date(), elapsed: 0, lastSent: 0 };
  activity.since ??= performance.now();
}

function stopActivity() {
  if (activity?.since === undefined) return;
  activity.elapsed += performance.now() - activity.since;
  activity.since = undefined;
  activity.touchedAt = new Date();
}

function save({ started = false, ended = audio.ended } = {}) {
  if (!auditioned || !ready || failed) return;
  const total = duration();
  const elapsed = total > 0 ? (ended ? total : Math.min(total, current())) : current();
  const playing = activity?.since !== undefined;
  const listenedMs = activity ? Math.floor(activity.elapsed + (playing ? performance.now() - activity.since : 0)) : 0;
  const update = listenedMs > (activity?.lastSent || 0);
  if (!started && !update && elapsed === lastReported && ended === lastEnded) return;
  lastReported = elapsed;
  lastEnded = ended;
  const snapshot = update ? {
    startedAt: activity.startedAt.toISOString(),
    touchedAt: new Date(Math.max(activity.startedAt, playing ? Date.now() : activity.touchedAt)).toISOString(),
    listenedMs,
  } : undefined;
  if (update) activity.lastSent = listenedMs;
  send('progress', { position: elapsed, ended, activity: snapshot });
}

async function tryPlay() {
  if (!source || changing) return;
  const serial = source.serial;
  try {
    await audio.play();
  } catch (error) {
    if (source?.serial !== serial || error.name === 'AbortError' || failed || changing) return;
    if (error.name === 'NotAllowedError') status.textContent = '点击播放开始收听。';
  }
  render();
}

function load(message) {
  changing = true;
  audio.pause();
  const newChapter = source?.index !== message.index;
  activity = undefined;
  source = message;
  highlightCurrentSong();
  if (navigator.mediaSession && typeof MediaMetadata === 'function') {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: source.book,
      artist: source.author,
      artwork: source.cover ? [{ src: source.cover }] : [],
    });
  }
  updatePlaybackVisibility();
  ready = false;
  auditioned = false;
  startPending = false;
  failed = false;
  dragging = false;
  lastReported = -1;
  lastEnded = false;
  byId('book').textContent = source.book;
  const playingTitle = byId('show-playing');
  playingTitle.textContent = source.book;
  playingTitle.title = source.book;
  playingTitle.setAttribute('aria-label', '打开播放详情 · ' + source.book);
  byId('author').textContent = source.author;
  byId('author').hidden = !source.author;
  byId('rewind').hidden = source.music;
  byId('forward').hidden = source.music;
  byId('speed-control').hidden = source.music;
  lyrics.hidden = !source.music || !byId('chapter-list').hidden;
  renderLyrics('', source.music);
  byId('chapter-number').textContent = source.music
    ? `第 ${source.index + 1} 首 · 共 ${source.count} 首`
    : `第 ${source.index + 1} 集 · 共 ${source.count} 集`;
  for (const [id, label] of [
    ['chapters', source.music ? '播放队列' : '选章'],
    ['previous', source.music ? '上一首' : '上一章'],
    ['next', source.music ? '下一首' : '下一章'],
  ]) {
    byId(id).title = label;
    byId(id).setAttribute('aria-label', label);
  }
  const chapterSearch = source.music ? '搜索歌曲' : '搜索集数';
  byId('chapter-search').placeholder = chapterSearch;
  byId('chapter-search').setAttribute('aria-label', chapterSearch);
  byId('chapter-scroll').setAttribute('aria-label', source.music ? '播放队列' : '章节列表');
  byId('previous').disabled = source.index === 0;
  byId('next').disabled = source.index + 1 >= source.count;
  if (newChapter && !byId('chapter-list').hidden) renderChapters(true);
  status.textContent = source.transcode ? '正在加载转码音频…' : '正在加载音频…';
  audio.src = source.url;
  audio.load();
  applyPlaybackRate();
  changing = false;
  render();
}

function changeSource(type, nextPosition, autoplay) {
  if (!source || changing) return;
  stopActivity();
  save();
  changing = true;
  audio.pause();
  send(type, { position: nextPosition, autoplay, duration: duration(), mediaError: audio.error?.code });
  render();
}

function switchChapter(index) {
  if (!source || changing || index < 0 || index >= source.count || index === source.index) return;
  stopActivity();
  save({ ended: audio.ended });
  changing = true;
  audio.pause();
  render();
  send('switch', { index });
}

function seek(value) {
  if (!ready || changing || failed || !seekable()) return;
  const offset = source?.offset || 0;
  const nextPosition = Math.max(0, duration() ? Math.min(value, duration()) : value);
  audio.currentTime = Math.max(0, nextPosition - offset);
  render();
}

audio.addEventListener('loadedmetadata', () => {
  if (!source || changing || audio.currentSrc !== source.url) return;
  // 流式转码本身就从断点开始，不能再按绝对位置 seek。
  if (source.position > 0 && !source.offset) {
    const end = duration();
    audio.currentTime = end ? Math.min(source.position, Math.max(0, end - 0.1)) : source.position;
  }
  ready = true;
  status.textContent = source.transcode
    ? (seekable() ? '转码播放' : '转码播放中，转完后可拖动')
    : '';
  if (source.autoplay) void tryPlay();
  render();
});

audio.addEventListener('play', () => {
  startPending = true;
  render();
});
audio.addEventListener('playing', () => {
  if (!ready || changing) return;
  auditioned = true;
  startActivity();
  status.textContent = source.transcode
    ? (seekable() ? '转码播放' : '转码播放中，转完后可拖动')
    : '';
  if (startPending) {
    startPending = false;
    save({ started: true });
  }
  render();
});
audio.addEventListener('pause', () => {
  if (audio.paused) stopActivity();
  if (!changing && audio.paused && !audio.ended) save();
  render();
});
audio.addEventListener('seeking', stopActivity);
audio.addEventListener('seeked', () => {
  if (auditioned && !changing && !audio.paused && !audio.ended && audio.readyState >= audio.HAVE_FUTURE_DATA) {
    startActivity();
  }
  save();
  render();
});
audio.addEventListener('timeupdate', render);
audio.addEventListener('durationchange', render);
audio.addEventListener('waiting', () => {
  stopActivity();
  if (ready && !changing && !audio.paused) status.textContent = '正在缓冲…';
  render();
});
audio.addEventListener('ended', () => {
  if (!source || changing || !audio.ended) return;
  stopActivity();
  save({ ended: true });
  if (source.index + 1 < source.count) switchChapter(source.index + 1);
  else status.textContent = source.music ? '队列播放完毕。' : '已播到最后一集。';
  render();
});
audio.addEventListener('error', () => {
  if (!source || changing || failed || !audio.error || audio.src !== source.url) return;
  changeSource('audioError', current(), !ready ? source.autoplay : auditioned || !audio.paused);
});

for (const tab of ['browse', 'recent', 'playback']) {
  byId(tab).addEventListener('click', () => showSection(tab));
}
byId('sign-in').addEventListener('click', () => send('signIn'));
byId('about-back').addEventListener('click', () => {
  showSection(sectionBeforeAbout);
  byId(signedIn ? sectionBeforeAbout : 'sign-in').focus({ preventScroll: true });
});
byId('refresh').addEventListener('click', () => fetchCatalog(true));
byId('show-playing').addEventListener('click', () => showSection('playback'));
for (const button of musicTabs.querySelectorAll('[data-music-tab]')) {
  button.addEventListener('click', () => selectMusicCategory(button.dataset.musicTab));
}
byId('create-playlist').addEventListener('click', () => send('playlistAction'));
byId('music-back').addEventListener('click', () => {
  selectMusicCategory(musicTab);
  [...musicTabs.querySelectorAll('[data-music-tab]')].find((button) => button.dataset.musicTab === musicTab)?.focus();
});
const catalogSearchDialog = byId('catalog-search-dialog');
byId('catalog-search-open').addEventListener('click', () => {
  catalogSearchDialog.showModal();
  byId('catalog-search').focus();
});
catalogSearchDialog.addEventListener('click', event => {
  if (event.target === catalogSearchDialog) catalogSearchDialog.close();
});
catalogSearchDialog.querySelector('form').addEventListener('submit', event => {
  event.preventDefault();
  catalogSearchDialog.close();
});
byId('library').addEventListener('change', (event) => {
  if (contentType.value === 'music') {
    musicLibrarySource = event.target.value;
    musicGroup = undefined;
  } else {
    bookLibrary = event.target.value;
  }
  fetchCatalog();
});
contentType.addEventListener('change', () => {
  const search = byId('catalog-search');
  search.value = '';
  search.placeholder = contentType.value === 'music' ? '搜索歌曲、歌手或专辑' : '搜索书名、作者或演播者';
  search.setAttribute('aria-label', search.placeholder);
  fetchCatalog();
});
function bindFilter(id, renderResults) {
  const input = byId(id);
  input.addEventListener('input', event => {
    if (!event.isComposing) renderResults();
  });
  input.addEventListener('compositionend', renderResults);
}

bindFilter('catalog-search', () => {
  catalogLimit = pageSize;
  selectingSongs = false;
  selectedSongs.clear();
  renderCatalog();
});
byId('play-all-songs').addEventListener('click', () => {
  const matches = matchingItems('catalog', catalogItems).filter(item => !item.group);
  if (matches.length) openCatalogItem(matches[0], matches);
});
byId('select-songs').addEventListener('click', () => {
  selectingSongs = !selectingSongs;
  selectedSongs.clear();
  renderCatalog();
});
byId('select-all-songs').addEventListener('click', () => {
  const matches = matchingItems('catalog', catalogItems).filter(item => !item.group);
  const adding = matches.some(item => !selectedSongs.has(item.id));
  for (const item of matches) {
    if (adding) selectedSongs.add(item.id);
    else selectedSongs.delete(item.id);
  }
  renderCatalog();
});
byId('add-selected-songs').addEventListener('click', () => send('playlistAction', {
  ids: [...selectedSongs], catalogKey: catalogKey(),
}));
byId('catalog-more').addEventListener('click', () => {
  catalogLimit += pageSize;
  renderCatalog();
});
bindFilter('chapter-search', () => {
  chapterPage = 0;
  renderChapters();
});
byId('chapter-previous-page').addEventListener('click', () => {
  --chapterPage;
  renderChapters();
});
byId('chapter-next-page').addEventListener('click', () => {
  ++chapterPage;
  renderChapters();
});
byId('chapters').addEventListener('click', () => toggleChapters(byId('chapter-list').hidden));
byId('previous').addEventListener('click', () => switchChapter(source.index - 1));
byId('next').addEventListener('click', () => switchChapter(source.index + 1));
byId('rewind').addEventListener('click', () => seek(current() - 15));
byId('forward').addEventListener('click', () => seek(current() + 30));
play.addEventListener('click', () => {
  if (failed) changeSource('retry', current(), true);
  else if (audio.paused) void tryPlay();
  else audio.pause();
});

position.addEventListener('input', () => {
  dragging = true;
  byId('elapsed').value = time(Number(position.value));
});
position.addEventListener('change', () => {
  dragging = false;
  seek(Number(position.value));
});
position.addEventListener('blur', () => {
  dragging = false;
  render();
});
function updatePreferences() {
  applyPlaybackRate();
  audio.volume = Number(volume.value);
  if (barVolume) barVolume.value = volume.value;
  vscode.setState({ speed: speed.value, volume: audio.volume });
  send('preferences', { speed: speed.value, volume: audio.volume });
}
speed.addEventListener('change', updatePreferences);
volume.addEventListener('input', () => {
  audio.volume = Number(volume.value);
  if (barVolume) barVolume.value = volume.value;
});
volume.addEventListener('change', updatePreferences);
// 播放条上的音量滑杆和外接显示器场景：系统音量键未必管得到应用输出。
barVolume?.addEventListener('input', () => {
  volume.value = barVolume.value;
  audio.volume = Number(barVolume.value);
});
barVolume?.addEventListener('change', updatePreferences);
barVolumeButton?.addEventListener('click', () => {
  if (barVolumePop) barVolumePop.hidden = !barVolumePop.hidden;
});
document.addEventListener('click', (event) => {
  if (!barVolumePop || barVolumePop.hidden) return;
  if (event.target.closest?.('.bar-volume')) return;
  barVolumePop.hidden = true;
});

window.addEventListener('message', ({ data }) => {
  if (data.type === 'load') load(data);
  else if (data.type === 'lyrics' && source?.music && data.serial === source.serial) {
    renderLyrics(data.text, false, data.failed);
  } else if (data.type === 'audioError' && data.serial === source?.serial) {
    changing = false;
    failed = true;
    status.textContent = data.message;
    render();
  } else if (data.type === 'section') showSection(data.section);
  else if (data.type === 'about' && data.request === aboutRequest && section === 'about') {
    byId('server-version').textContent = data.version;
  } else if (data.type === 'session') {
    signedIn = data.signedIn;
    selectingSongs = false;
    selectedSongs.clear();
    catalogItems = [];
    catalogCache.clear();
    byId('catalog-search').value = '';
    byId('library').replaceChildren();
    bookLibrary = '';
    musicLibrarySource = '';
    musicTab = 'songs';
    musicGroup = undefined;
    ++request;
    showSection('recent', true);
  } else if (data.type === 'playlistChanged') {
    if (selectingSongs && data.done && data.catalogKey === catalogKey()) {
      selectingSongs = false;
      selectedSongs.clear();
      renderCatalog();
    }
    for (const key of catalogCache.keys()) {
      if (key.startsWith('["music","playlists",')) catalogCache.delete(key);
    }
    if (section === 'browse' && contentType.value === 'music' && musicTab === 'playlists') fetchCatalog();
  } else if (data.type === 'catalogInvalidated') {
    ++request;
    catalogCache.clear();
    catalogItems = [];
    if (section === 'browse' || section === 'recent') fetchCatalog();
  } else if (data.type === 'catalog' && data.request === request && data.section === section && data.contentType === contentType.value) {
    if (data.error) {
      byId('catalog-status').textContent = data.error;
      return;
    }
    const library = byId('library');
    if (data.libraries) {
      const music = contentType.value === 'music';
      const selected = music ? musicLibrarySource : bookLibrary;
      library.dataset.contentType = contentType.value;
      library.replaceChildren(new Option(music ? '全部' : '全部媒体库', ''),
        ...data.libraries.map(({ id, name }) => new Option(name, id)));
      library.value = data.libraries.some(({ id }) => String(id) === selected) ? selected : '';
      if (music) musicLibrarySource = library.value;
      else bookLibrary = library.value;
      library.hidden = data.libraries.length < (music ? 1 : 2);
      if (selected !== library.value) {
        if (music) musicGroup = undefined;
        fetchCatalog();
        return;
      }
    }
    receiveCatalog(data.items || []);
  } else if (data.type === 'chapters') {
    chapterItems = data.items;
    chapterPage = 0;
    byId('chapter-search').value = '';
    toggleChapters(false);
  } else if (data.type === 'reset') {
    source = undefined;
    highlightCurrentSong();
    if (navigator.mediaSession) navigator.mediaSession.metadata = null;
    activity = undefined;
    ready = false;
    audio.removeAttribute('src');
    audio.load();
    toggleChapters(false);
    renderLyrics('');
    byId('sync').hidden = true;
    showSection('recent');
  }
  else if (data.type === 'snapshot') {
    save();
    send('snapshotComplete', { id: data.id });
  }
  else if (data.type === 'sync') {
    byId('sync').textContent = data.warning;
    byId('sync').hidden = !data.warning;
  } else if (data.type === 'preferences') {
    if ([...speed.options].some((option) => option.value === data.speed)) speed.value = data.speed;
    if (Number.isFinite(data.volume)) volume.value = data.volume;
    if (barVolume) barVolume.value = volume.value;
    applyPlaybackRate();
    audio.volume = Number(volume.value);
  }
});
setInterval(() => {
  if (!audio.paused && !changing) save();
}, 10000);
const uiPlatform = navigator.userAgentData?.platform || navigator.platform || '';
const platform = /^win/i.test(uiPlatform) ? 'Windows' : /^mac/i.test(uiPlatform) ? 'Mac'
  : /^linux/i.test(uiPlatform) ? 'Linux' : undefined;
send('ready', { platform });
