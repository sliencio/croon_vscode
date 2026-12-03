const vscode = require('vscode');
const { randomBytes } = require('node:crypto');
const { join } = require('node:path');
const { MediaProxy } = require('./media-proxy');

const sidebarId = 'croon.sidebar';

function seconds(value) {
  const total = Math.max(0, Math.floor(Number(value) || 0));
  const hours = Math.floor(total / 3600);
  const parts = [Math.floor(total / 60) % 60, total % 60].map((part) => String(part).padStart(2, '0'));
  return hours ? [hours, ...parts].join(':') : parts.join(':');
}

const icons = {
  chapters: '<path d="M9 6h11M9 12h11M9 18h11M4 6h.1M4 12h.1M4 18h.1"/>',
  previous: '<path d="M6 6h2v12H6zm3.5 6 8.5 6V6z" fill="currentColor" stroke="none"/>',
  next: '<path d="M16 6h2v12h-2zM6 18l8.5-6L6 6z" fill="currentColor" stroke="none"/>',
  rewind: '<path d="M4 11a8 8 0 1 1 1.5 6.5M4 5v6h6"/>',
  forward: '<path d="M20 11a8 8 0 1 0-1.5 6.5M20 5v6h-6"/>',
  play: '<path d="M8 5v14l11-7z" fill="currentColor" stroke="none"/>',
  pause: '<path d="M6 5h4v14H6zm8 0h4v14h-4z" fill="currentColor" stroke="none"/>',
  retry: '<path d="M20 6v5h-5m5 0a8 8 0 1 0-1 6"/>',
  speed: '<path d="M4 17a8 8 0 1 1 16 0m-8-3 4-4M12 18h.1"/>',
  volume: '<path d="M11 5 6 9H3v6h3l5 4zm4 4a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12"/>',
};

function icon(name) {
  return `<svg class="icon icon-${name}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${icons[name]}</svg>`;
}

function html(webview, media, origin, version) {
  const nonce = randomBytes(18).toString('base64');
  const resource = (name) => webview.asWebviewUri(vscode.Uri.joinPath(media, name));
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src ${origin}; img-src ${origin} ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <link href="${resource('player.css')}" rel="stylesheet">
  <title>Croon 播放器</title>
</head>
<body>
  <main class="player" data-croon-icon="${resource('croon-icon.png')}" data-vscode-icon="${resource('vscode.svg')}" data-jetbrains-icon="${resource('jetbrains.svg')}">
    <section id="signed-out" hidden>
      <p>登录 Croon 后即可听书、听音乐并同步播放记录。</p>
      <button class="primary" id="sign-in" type="button">登录 Croon</button>
    </section>
    <nav id="navigation" aria-label="Croon" hidden>
      <button id="browse" type="button">媒体库</button>
      <button id="recent" type="button">最近播放</button>
      <button id="playback" type="button">播放器</button>
    </nav>
    <section id="about" aria-labelledby="about-title" hidden>
      <header class="about-header">
        <h1 id="about-title">关于 Croon</h1>
        <button id="about-back" type="button">返回</button>
      </header>
      <dl class="versions">
        <div><dt>插件版本</dt><dd id="extension-version">${version}</dd></div>
        <div><dt>服务器版本</dt><dd id="server-version" aria-live="polite"></dd></div>
      </dl>
    </section>
    <section id="catalog" aria-label="媒体库与播放记录" hidden>
      <div class="catalog-controls">
        <select id="content-type" aria-label="媒体类型">
          <option value="audiobook">有声书</option>
          <option value="music">音乐</option>
        </select>
        <select id="library" aria-label="媒体库" hidden></select>
        <button id="refresh" type="button">刷新</button>
      </div>
      <div id="music-tabs" aria-label="音乐分类" role="group" hidden>
        <button type="button" data-music-tab="songs" aria-pressed="true">歌曲</button>
        <button type="button" data-music-tab="albums" aria-pressed="false">专辑</button>
        <button type="button" data-music-tab="artists" aria-pressed="false">歌手</button>
        <button type="button" data-music-tab="playlists" aria-pressed="false">歌单</button>
        <button type="button" id="catalog-search-open" aria-label="搜索" title="搜索" aria-haspopup="dialog"><svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/></svg></button>
      </div>
      <div id="music-group" hidden>
        <button id="music-back" type="button">返回</button>
        <h2 id="music-group-title"></h2>
      </div>
      <button id="create-playlist" type="button" hidden>新建歌单</button>
      <div id="catalog-search-inline"><input id="catalog-search" type="search" aria-label="搜索书籍" placeholder="搜索书名、作者或演播者"></div>
      <dialog id="catalog-search-dialog" aria-label="搜索"><form></form></dialog>
      <div id="song-selection" hidden>
        <button id="play-all-songs" type="button">播放全部</button>
        <span class="song-action-divider" aria-hidden="true"></span>
        <button id="select-all-songs" type="button" hidden>全选</button>
        <button id="select-songs" type="button" aria-pressed="false">选择</button>
        <button id="add-selected-songs" type="button" hidden>添加到歌单</button>
      </div>
      <p id="catalog-status" role="status"></p>
      <ul id="catalog-items" class="items"></ul>
      <button id="catalog-more" type="button" hidden>显示更多</button>
    </section>
    <p id="no-playback" hidden>从媒体库或最近播放选择要播放的内容。</p>
    <section id="now-playing" aria-labelledby="book" hidden>
      <header>
        <h1 id="book"></h1>
        <p id="author" hidden></p>
      </header>
      <div class="track">
        <h2 id="chapter-number"></h2>
        <button id="chapters" class="icon-button" type="button" aria-label="选章" title="选章" aria-expanded="false" aria-controls="chapter-list">${icon('chapters')}</button>
      </div>
      <div class="options">
        <label id="speed-control" title="倍速">${icon('speed')}
          <select id="speed" aria-label="倍速">
            <option value="0.75">0.75×</option>
            <option value="1" selected>1×</option>
            <option value="1.25">1.25×</option>
            <option value="1.5">1.5×</option>
            <option value="1.75">1.75×</option>
            <option value="2">2×</option>
            <option value="2.5">2.5×</option>
            <option value="3">3×</option>
          </select>
        </label>
        <label title="音量">${icon('volume')} <input id="volume" aria-label="音量" type="range" min="0" max="1" step="0.05" value="1"></label>
      </div>
      <p id="status" role="status"></p>
      <p id="sync" role="status" hidden></p>
      <section id="lyrics" aria-labelledby="lyrics-title" hidden>
        <h2 id="lyrics-title">歌词</h2>
        <p id="lyrics-status" role="status"></p>
        <div id="lyrics-lines" tabindex="0" aria-label="歌词正文" hidden></div>
      </section>
      <div id="chapter-list" hidden>
        <input id="chapter-search" type="search" aria-label="搜索集数" placeholder="搜索集数">
        <p id="chapter-status" role="status"></p>
        <div id="chapter-scroll" tabindex="0" aria-label="章节列表">
          <ul id="chapter-items" class="items"></ul>
        </div>
        <div id="chapter-pages" hidden>
          <button id="chapter-previous-page" type="button">上一页</button>
          <output id="chapter-page-number" aria-label="章节页码"></output>
          <button id="chapter-next-page" type="button">下一页</button>
        </div>
      </div>
    </section>
    <footer id="playback-bar" aria-label="播放条" hidden>
      <div class="playback-bar-main">
        <button id="show-playing" type="button" aria-label="打开播放详情"></button>
        <div class="transport">
          <button id="previous" class="icon-button" type="button" aria-label="上一章" title="上一章">${icon('previous')}</button>
          <button id="rewind" class="icon-button seek-button" type="button" aria-label="快退 15 秒" title="快退 15 秒">${icon('rewind')}<span aria-hidden="true">15</span></button>
          <button id="play" class="icon-button" type="button" aria-label="播放" title="播放" data-mode="play">${icon('play')}${icon('pause')}${icon('retry')}</button>
          <button id="forward" class="icon-button seek-button" type="button" aria-label="快进 30 秒" title="快进 30 秒">${icon('forward')}<span aria-hidden="true">30</span></button>
          <button id="next" class="icon-button" type="button" aria-label="下一章" title="下一章">${icon('next')}</button>
        </div>
        <div class="bar-volume">
          <button id="bar-volume-button" class="icon-button" type="button" aria-label="音量" title="音量">${icon('volume')}</button>
          <div id="bar-volume-pop" class="bar-volume-pop" hidden>
            <input id="bar-volume" aria-label="音量" type="range" min="0" max="1" step="0.05" value="1">
          </div>
        </div>
      </div>
      <label class="visually-hidden" for="position">播放进度</label>
      <input id="position" type="range" min="0" max="0" step="0.1" value="0" disabled>
      <div class="times"><output id="elapsed">0:00</output><output id="duration">0:00</output></div>
    </footer>
    <audio id="audio" preload="metadata"></audio>
  </main>
  <script nonce="${nonce}" src="${resource('player.js')}"></script>
</body>
</html>`;
}

class Player {
  constructor(context) {
    this.context = context;
    this.proxy = new MediaProxy(join(context.globalStorageUri.fsPath, 'covers'));
    this.writes = Promise.resolve();
    this.sequence = 0;
  }

  async reveal(section) {
    this.section = section;
    if (this.view) this.view.show(false);
    else await vscode.commands.executeCommand(sidebarId + '.focus');
    this.postSection();
  }

  revealBook(bookId) {
    if (this.book?.id !== bookId || this.syncState?.conflicted) return false;
    void this.reveal('playback');
    return true;
  }

  revealSong(tracks, index) {
    if (!this.music || this.chapters !== tracks || this.index !== index) return false;
    void this.reveal('playback');
    return true;
  }

  async resolveWebviewView(view) {
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    this.view = view;
    this.ready = false;
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const messages = view.webview.onDidReceiveMessage((message) => {
      void this.receive(message).catch((error) => {
        if (this.view === view) void vscode.window.showErrorMessage(`Croon · ${error.message}`);
      });
    });
    view.onDidDispose(() => {
      messages.dispose();
      this.view = undefined;
      this.ready = false;
      this.clearPlayback();
      this.proxy.clearCovers();
    });
    this.proxyReady ||= this.proxy.start().catch((error) => {
      this.proxyReady = undefined;
      throw error;
    });
    await this.proxyReady;
    if (this.view === view) {
      view.webview.html = html(view.webview, media, this.proxy.origin, this.context.extension.packageJSON.version);
    }
  }

  async open(api, { book, tracks, index, position, autoplay }) {
    await this.reveal('playback');
    await this.proxyReady;
    this.api = api;
    this.book = book;
    this.chapters = tracks;
    this.progress = position;
    this.syncState = book ? { revision: position?.revision ?? 0, conflicted: false } : { revisions: new Map() };
    this.post({ type: 'sync', warning: '' });
    this.postChapters();
    this.loadChapter(index, autoplay);
  }

  get music() {
    return !!this.chapters && !this.book;
  }

  get workId() {
    return this.book?.id ?? this.chapters?.[this.index]?.work_id;
  }

  loadChapter(index, autoplay = true) {
    const chapter = this.chapters?.[index];
    if (!chapter) return;
    const duration = chapter.duration_ms / 1000;
    const saved = this.progress?.track_id === chapter.id && !this.progress.finished
      ? this.progress.offset_ms / 1000 : 0;
    const position = this.music && duration > 0 && saved >= duration ? 0 : saved;
    if (this.music) this.progress = undefined;
    this.index = index;
    this.lyrics = undefined;
    this.loadSource(false, position, autoplay, duration);
    if (this.music) void this.loadLyrics(chapter.id);
  }

  loadSource(transcode, position, autoplay, duration = this.source?.duration || 0) {
    const chapter = this.chapters[this.index];
    const serial = ++this.sequence;
    // 转码流直接从断点开始转，避免续听时还要从第 0 秒开始等。
    const offset = transcode ? Math.max(0, Math.floor(position)) : 0;
    const url = this.proxy.source(this.api, chapter.id, transcode, offset);
    this.activityId = randomBytes(16).toString('hex');
    const coverPath = this.music ? chapter.cover_path : this.book.cover_path;
    const [{ cover }] = this.proxy.setCovers(this.api, [{
      coverPath,
      coverId: this.music && chapter.track_cover ? chapter.id : this.workId,
      trackCover: this.music && chapter.track_cover,
    }]);
    this.source = {
      type: 'load',
      serial,
      url,
      cover,
      book: this.music ? chapter.title || '未命名歌曲' : this.book.title || '未命名书籍',
      author: (this.music ? [chapter.artist, chapter.album_title] : [this.book.author, this.book.narrator])
        .filter(Boolean).join(' · '),
      music: this.music,
      trackId: chapter.id,
      index: this.index,
      count: this.chapters.length,
      transcode,
      position,
      offset,
      duration,
      autoplay,
    };
    this.postSource();
  }

  async loadLyrics(trackId) {
    const request = {};
    this.lyrics = request;
    try {
      request.text = await this.api.songLyrics(trackId);
    } catch (error) {
      request.text = '';
      request.failed = error.status !== 404;
    }
    if (this.lyrics === request) this.postLyrics();
  }

  postSource() {
    if (!this.source) return;
    this.post(this.source);
    this.postLyrics();
  }

  postLyrics() {
    if (this.lyrics?.text === undefined) return;
    this.post({
      type: 'lyrics', serial: this.source.serial,
      text: this.lyrics.text, failed: this.lyrics.failed,
    });
  }

  post(message) {
    if (this.ready) void this.view?.webview.postMessage(message);
  }

  postSection() {
    if (!this.ready || !this.section) return;
    this.post({ type: 'section', section: this.section });
    this.section = undefined;
  }

  setSignedIn(signedIn) {
    this.proxy.clearCovers();
    this.signedIn = signedIn;
    this.post({ type: 'session', signedIn });
  }

  setCatalogCovers(api, items) {
    return this.proxy.setCovers(api, items);
  }

  invalidateCovers(api) {
    return this.proxy.invalidateCovers(api);
  }

  postChapters() {
    if (!this.chapters) return;
    this.post({ type: 'chapters', items: this.chapters.map((chapter, index) => ({
      id: index,
      title: this.music ? chapter.title || `第 ${index + 1} 首` : `第 ${index + 1} 集`,
      detail: chapter.duration_ms > 0 ? seconds(chapter.duration_ms / 1000) : '',
    })) });
  }

  async receive(message) {
    const view = this.view;
    if (!view || !message) return;
    switch (message.type) {
      case 'ready':
        this.platform = ['Windows', 'Mac', 'Linux'].includes(message.platform) ? message.platform : undefined;
        this.ready = true;
        this.post({
          type: 'preferences', ...this.context.globalState.get('croon.playback'),
        });
        this.setSignedIn(this.signedIn);
        this.postChapters();
        this.postSource();
        this.postSection();
        return;
      case 'preferences':
        await this.context.globalState.update('croon.playback', {
          speed: message.speed, volume: message.volume,
        });
        return;
      case 'snapshotComplete':
        if (message.id === this.snapshot?.id) this.snapshot.finish();
        return;
      case 'signIn':
        await vscode.commands.executeCommand('croon.signIn');
        return;
      case 'catalog':
        await this.onCatalog(message);
        return;
      case 'about':
        await this.onAbout(message.request);
        return;
      case 'playlistAction':
        await this.onPlaylistAction(message);
        return;
      case 'openItem':
        await this.onOpenItem(message.id, message.section, message.contentType, message.catalogKey, message.queueIds);
        return;
    }
    const source = this.source;
    if (!source || message.serial !== source.serial) return;
    if (message.type === 'switch' && Number.isInteger(message.index)) {
      this.loadChapter(message.index);
    } else if (['audioError', 'retry'].includes(message.type)
        && Number.isFinite(message.position) && message.position >= 0) {
      const failure = this.proxy.audioFailure;
      if (message.type === 'audioError' && (source.transcode || (failure && !failure.tryTranscode))) {
        const browserError = message.mediaError === 2
          ? 'VS Code 在加载转码音频时连接中断，请重试。'
          : 'VS Code 无法解码服务端返回的音频，请更新插件或检查服务端版本。';
        this.post({
          type: 'audioError', serial: source.serial,
          message: failure?.message || browserError,
        });
        return;
      }
      const duration = source.duration || (Number.isFinite(message.duration) ? Math.max(0, message.duration) : 0);
      const position = duration ? Math.min(message.position, Math.max(0, duration - 0.1)) : message.position;
      this.loadSource(message.type === 'audioError', position, message.autoplay === true, duration);
    } else if (message.type === 'progress') {
      this.saveProgress(message, view);
      this.saveActivity(message);
    }
  }

  saveProgress(message, view) {
    const offset = Math.round(message.position * 1000);
    const sync = this.syncState;
    if (!Number.isSafeInteger(offset) || offset < 0 || sync.conflicted) return;
    const api = this.api;
    const workId = this.workId;
    const music = this.music;
    const next = !music && message.ended === true ? this.chapters[this.index + 1] : undefined;
    const payload = {
      track_id: (next || this.chapters[this.index]).id,
      offset_ms: next ? 0 : offset,
      finished: !music && message.ended === true && !next,
    };
    if (!music) this.progress = payload;

    const platform = this.platform;
    this.writes = this.writes.then(async () => {
      if (sync.conflicted) return;
      let warning = '';
      try {
        if (music) {
          await this.saveSongPosition(api, workId, payload, platform, sync.revisions);
        } else {
          const saved = await api.saveProgress(workId, { ...payload, revision: sync.revision }, platform);
          sync.revision = saved.revision;
        }
      } catch (error) {
        if (!music && error.status === 409) sync.conflicted = true;
        warning = `进度同步失败 · ${error.message}`;
      }
      if (this.view === view && this.syncState === sync) this.post({ type: 'sync', warning });
    });
  }

  async saveSongPosition(api, workId, payload, platform, revisions) {
    const save = async (revision) => {
      const saved = await api.saveProgress(workId, { ...payload, revision }, platform);
      revisions.set(workId, saved.revision);
    };
    try {
      await save(revisions.get(workId) ?? (await api.position(workId)).revision);
    } catch (error) {
      if (error.status !== 409) throw error;
      revisions.delete(workId);
      await save((await api.position(workId)).revision);
    }
  }

  saveActivity({ position, activity }) {
    if (!Number.isFinite(position) || position < 0 || !activity ||
        !Number.isSafeInteger(activity.listenedMs) || activity.listenedMs < 1) return;
    const { api, activityId, platform } = this;
    const snapshot = {
      work_id: this.workId,
      track_id: this.chapters[this.index].id,
      started_at: activity.startedAt,
      touched_at: activity.touchedAt,
      listened_ms: activity.listenedMs,
      offset_ms: Math.round(position * 1000),
    };
    this.writes = this.writes.then(() => api.saveActivity(activityId, snapshot, platform)).catch(() => {
      // Position sync still works with servers that lack the activity endpoint.
    });
  }

  flush() {
    return this.writes;
  }

  async capture() {
    if (this.source && this.view?.visible && this.ready) {
      const id = randomBytes(8).toString('hex');
      await new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          this.snapshot = undefined;
          resolve();
        };
        const timer = setTimeout(finish, 750);
        this.snapshot = { id, finish };
        this.post({ type: 'snapshot', id });
      });
    }
    return this.flush();
  }

  clearPlayback() {
    this.source = undefined;
    this.lyrics = undefined;
    this.book = undefined;
    this.chapters = undefined;
    this.api = undefined;
    this.progress = undefined;
    this.syncState = undefined;
    this.proxy.clear();
    this.post({ type: 'reset' });
  }

  dispose() {
    this.clearPlayback();
    this.proxy.dispose();
  }
}

module.exports = { Player, sidebarId, seconds };
