const vscode = require('vscode');
const { CroonApi, serverAddress } = require('./api');
const { Player, sidebarId, seconds } = require('./player');

const sessionKey = 'croon.session';

async function signIn(addressHint) {
  const address = await vscode.window.showInputBox({
    title: 'Croon 登录 · 1/3 服务器地址',
    prompt: '输入 Croon 服务器地址，包含协议、端口和代理路径（如有）。',
    value: addressHint,
    placeHolder: '服务器地址，例如 https://croon.example.com',
    ignoreFocusOut: true,
    validateInput(value) {
      try {
        serverAddress(value);
        return null;
      } catch {
        return '请输入有效的 HTTP 或 HTTPS 服务地址。';
      }
    },
  });
  if (address === undefined) return;
  const username = await vscode.window.showInputBox({
    title: 'Croon 登录 · 2/3 用户名',
    placeHolder: '输入 Croon 用户名',
    prompt: '使用你在 Croon 服务器上的用户名。',
    ignoreFocusOut: true,
    validateInput: (value) => value.trim() ? null : '请输入用户名。',
  });
  if (username === undefined) return;
  const password = await vscode.window.showInputBox({
    title: 'Croon 登录 · 3/3 密码',
    placeHolder: '输入 Croon 密码',
    prompt: '输入当前账号的密码，按 Enter 登录。',
    password: true,
    ignoreFocusOut: true,
    validateInput: (value) => value ? null : '请输入密码。',
  });
  if (password === undefined) return;
  return withProgress('正在登录', () => new CroonApi(address).signIn(username.trim(), password));
}

function withProgress(title, task) {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task);
}

function resumeIndex(chapters, progress) {
  const index = chapters.findIndex((chapter) => chapter.id === progress?.track_id);
  return progress?.finished ? 0 : Math.max(0, index);
}

async function activate(context) {
  const stored = await context.secrets.get(sessionKey);
  let api;
  let addressHint = '';
  if (stored) {
    try {
      const session = JSON.parse(stored);
      addressHint = serverAddress(session.address);
      if (session.token && session.rememberToken) api = new CroonApi(addressHint, session);
    } catch {
      await context.secrets.delete(sessionKey);
    }
  }
  const player = new Player(context);
  player.setSignedIn(Boolean(api));

  let busy = false;
  const run = (action) => async (...args) => {
    if (busy) return;
    busy = true;
    try {
      await action(...args);
    } catch (error) {
      void vscode.window.showErrorMessage(`Croon · ${error.message}`);
    } finally {
      busy = false;
    }
  };

  const musicQueues = new Map();
  let allSongs;
  function loadSongs(session) {
    if (allSongs) return allSongs;
    const request = session.songs().catch((error) => {
      if (allSongs === request) allSongs = undefined;
      throw error;
    });
    allSongs = request;
    return request;
  }
  const clearMusicCatalog = () => {
    musicQueues.clear();
    allSongs = undefined;
  };

  const openItem = run(async (id, section, contentType, catalogKey, queueIds) => {
    const session = api;
    if (!session || !Number.isSafeInteger(id) || id < 1) return;
    if (contentType === 'music') {
      let tracks = musicQueues.get(catalogKey);
      const song = tracks?.find((track) => track.id === id);
      if (!song) return;
      if (section === 'recent') {
        tracks = await withProgress('正在加载歌曲', () => loadSongs(session));
        if (!tracks.some((track) => track.id === id)) tracks = [song];
      } else if (Array.isArray(queueIds)) {
        const selected = new Set(queueIds);
        if (!selected.has(id)) return;
        tracks = tracks.filter(track => selected.has(track.id));
      }
      const index = tracks.findIndex((track) => track.id === id);
      if (!Array.isArray(queueIds) && player.revealSong(tracks, index)) return;
      await player.capture();
      const recent = await session.recent('music', id).catch(() => []);
      const position = recent.find(item => item.position?.track_id === id)?.position;
      if (session !== api) return;
      await player.open(session, { tracks, index, position, autoplay: true });
      return;
    }
    if (player.revealBook(id)) return;
    await player.capture();
    const [{ work: book, position }, tracks] = await withProgress('正在加载章节', () => Promise.all([
      session.book(id), session.chapters(id),
    ]));
    if (!tracks.length) {
      void vscode.window.showInformationMessage('这本书还没有可播放的章节。');
      return;
    }
    await player.open(session, {
      book, tracks, index: resumeIndex(tracks, position), position, autoplay: section === 'browse',
    });
  });

  function albumId(song) {
    return song.album_key ? 'album:' + song.album_key : 'work:' + song.work_id;
  }

  function albumItems(songs) {
    const albums = new Map();
    for (const song of songs) {
      const id = albumId(song);
      let album = albums.get(id);
      if (!album) {
        album = { cover: song, count: 0 };
        albums.set(id, album);
      }
      if (!album.cover.cover_path && song.cover_path) album.cover = song;
      album.count++;
    }
    return Array.from(albums, ([id, { cover, count }]) => ({
      ...songItem(cover),
      id,
      group: true,
      title: cover.album_title || '未命名专辑',
      detail: [cover.album_artist || cover.artist, `${count} 首`].filter(Boolean).join(' · '),
    }));
  }

  function songItem(song, position) {
    return {
      id: song.id,
      title: song.title || '未命名歌曲',
      detail: [song.artist, song.album_title].filter(Boolean).join(' · '),
      coverPath: song.cover_path,
      coverId: song.track_cover ? song.id : song.work_id,
      trackCover: song.track_cover,
      position,
    };
  }

  let pendingCatalog;
  player.onCatalog = async (query) => {
    const { request, section, libraryId, contentType, catalogKey, musicTab, groupId, refresh } = query;
    const session = api;
    if (!session || !['browse', 'recent'].includes(section) || !['audiobook', 'music'].includes(contentType)) return;
    pendingCatalog = query;
    try {
      let items;
      let libraries;
      let songs;
      if (contentType === 'music') {
        if (refresh) allSongs = undefined;
        if (section === 'browse' && musicTab !== 'playlists') {
          libraries = await session.libraries('music');
        }
        if (section === 'recent') {
          const recent = (await session.recent('music')).filter(({ song }) => song);
          songs = recent.map(({ song }) => song);
          items = recent.map(({ song, position }) => songItem(song, position));
        } else if (musicTab === 'playlists') {
          if (Number.isSafeInteger(groupId) && groupId > 0) {
            songs = await session.playlistSongs(groupId);
          } else {
            items = (await session.playlists()).map((playlist) => ({
              id: playlist.id, group: true, title: playlist.title, detail: `${playlist.item_count} 首`,
            }));
          }
        } else if (musicTab === 'artists' && typeof groupId !== 'string') {
          items = (await session.artists(libraryId)).map((artist) => ({
            id: artist.name, group: true, title: artist.name || '未知歌手',
            detail: `${artist.album_count} 张专辑 · ${artist.track_count} 首`,
          }));
        } else {
          const all = libraryId ? await session.songs(undefined, libraryId) : await loadSongs(session);
          if (musicTab === 'albums' && typeof groupId !== 'string') items = albumItems(all);
          else if (musicTab === 'albums') songs = all.filter((song) => albumId(song) === groupId);
          else if (musicTab === 'artists') songs = all.filter((song) => song.artist === groupId);
          else songs = all;
        }
        items ??= songs.map((song) => songItem(song));
      } else if (section === 'recent') {
        items = (await session.recent()).map(({ work, position, chapter_ordinal: ordinal }) => ({
          id: work.id,
          title: work.title || '未命名书籍',
          detail: position.finished ? '已听完'
            : [ordinal ? `第 ${ordinal} 集` : '', seconds(position.offset_ms / 1000)].filter(Boolean).join(' · '),
          coverPath: work.cover_path,
          position,
        }));
      } else {
        const [available, books] = await Promise.all([
          session.libraries(),
          session.books(typeof libraryId === 'string' ? libraryId : undefined),
        ]);
        libraries = available;
        items = books.map((book) => ({
          id: book.id,
          title: book.title || '未命名书籍',
          detail: [book.author, book.narrator, book.track_count ? `${book.track_count} 集` : '']
            .filter(Boolean).join(' · '),
          coverPath: book.cover_path,
        }));
      }
      if (api === session && pendingCatalog === query) {
        if (songs) musicQueues.set(catalogKey, songs);
        const entries = player.setCatalogCovers(session, items);
        player.post({ type: 'catalog', request, section, contentType, libraries, items: entries });
      }
    } catch (error) {
      if (api === session && pendingCatalog === query) {
        player.post({ type: 'catalog', request, section, contentType, error: error.message });
      }
    }
  };
  function askPlaylistTitle() {
    return vscode.window.showInputBox({
      title: '新建歌单',
      prompt: '输入歌单名称',
      validateInput: value => value.trim() ? null : '请输入歌单名称。',
    });
  }

  player.onPlaylistAction = run(async ({ id, ids, catalogKey }) => {
    const session = api;
    if (!session) return;
    let playlist;
    const addingSong = id !== undefined || Array.isArray(ids);
    const requested = new Set(ids || [id]);
    const tracks = addingSong ? (musicQueues.get(catalogKey) || []).filter(song => requested.has(song.id)) : [];
    if (addingSong) {
      if (!tracks.length || tracks.length !== requested.size) return;
      const lists = await session.playlists();
      if (lists.length) {
        const choice = await vscode.window.showQuickPick([
          { label: '新建歌单' },
          ...lists.map(list => ({ label: list.title, description: `${list.item_count} 首`, playlist: list })),
        ], { title: '添加到歌单', placeHolder: tracks.length === 1 ? tracks[0].title : `已选 ${tracks.length} 首` });
        if (!choice) return;
        playlist = choice.playlist;
      }
    }
    let changed = false;
    let done = false;
    try {
      if (!playlist) {
        const title = (await askPlaylistTitle())?.trim();
        if (!title) return;
        playlist = await session.createMusicPlaylist(title);
        changed = true;
      }
      if (addingSong) {
        for (const track of tracks) {
          await session.addPlaylistTrack(playlist.id, track.id);
          changed = true;
        }
      }
      done = true;
    } finally {
      if (changed) player.post({ type: 'playlistChanged', done, catalogKey });
    }
    void vscode.window.showInformationMessage(addingSong ? `已添加到歌单 · ${playlist.title}` : `已创建歌单 · ${playlist.title}`);
  });

  player.onOpenItem = openItem;
  player.onAbout = async (request) => {
    const session = api;
    let version = '未连接服务器';
    if (session) {
      try {
        version = await session.serverVersion() || '服务器未返回版本号';
      } catch {
        version = '无法读取服务器版本';
      }
    }
    if (api === session) player.post({ type: 'about', request, version });
  };

  context.subscriptions.push(
    player,
    vscode.window.registerWebviewViewProvider(sidebarId, player, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('croon.browse', () => player.reveal('browse')),
    vscode.commands.registerCommand('croon.recent', () => player.reveal('recent')),
    vscode.commands.registerCommand('croon.player', () => player.reveal('playback')),
    vscode.commands.registerCommand('croon.about', () => player.reveal('about')),
    vscode.commands.registerCommand('croon.forceSync', run(async () => {
      if (!api) {
        void vscode.window.showInformationMessage('请先登录 Croon。');
        return;
      }
      await player.invalidateCovers(api);
      pendingCatalog = undefined;
      clearMusicCatalog();
      player.post({ type: 'catalogInvalidated' });
      void vscode.window.setStatusBarMessage('Croon · 书库、曲库、播放记录和封面将从服务器重新同步', 4000);
    })),
    vscode.commands.registerCommand('croon.signIn', run(async () => {
      const session = await signIn(addressHint);
      if (session) {
        await player.capture();
        await context.secrets.store(sessionKey, JSON.stringify(session));
        player.clearPlayback();
        clearMusicCatalog();
        addressHint = session.address;
        api = new CroonApi(addressHint, session);
        player.setSignedIn(true);
        await player.reveal('recent');
      }
    })),
    vscode.commands.registerCommand('croon.signOut', run(async () => {
      await player.capture();
      player.clearPlayback();
      clearMusicCatalog();
      await context.secrets.delete(sessionKey);
      const session = api;
      api = undefined;
      player.setSignedIn(false);
      await session?.revokeSession();
      void vscode.window.showInformationMessage('已退出 Croon。');
    })),
  );
}

module.exports = { activate };
