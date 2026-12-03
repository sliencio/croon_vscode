class ApiError extends Error {
  constructor(status) {
    super({
      401: '登录信息无效或已过期，请重新登录。',
      403: '当前账号没有访问权限。',
      404: '服务端找不到请求的内容，请检查服务器地址或刷新书库。',
      409: '其他设备已更新收听进度。请从书库或续听重新打开这本书。',
      429: '请求过于频繁，请稍后重试。',
    }[status] || `Croon 服务端返回 HTTP ${status}。`);
    this.status = status;
  }
}

function serverAddress(value) {
  const url = new URL(value.trim());
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.search || url.hash) {
    throw new Error('请输入 HTTP 或 HTTPS 服务地址，可包含反向代理路径。');
  }
  return url.href.replace(/\/+$/, '');
}

function segment(value) {
  return encodeURIComponent(value);
}

class CroonApi {
  constructor(address, { token, userId, rememberToken, serverId } = {}) {
    this.address = serverAddress(address);
    this.token = token;
    this.userId = userId;
    this.rememberToken = rememberToken;
    this.serverId = serverId;
  }

  async request(path, options, authenticated = true) {
    const token = this.token;
    const send = () => {
      const headers = new Headers(options.headers);
      if (authenticated && this.token) headers.set('authorization', `Bearer ${this.token}`);
      return fetch(this.address + path, { ...options, headers, redirect: 'manual' });
    };
    const response = await send();
    if (!authenticated || response.status !== 401 || !this.rememberToken) return response;
    await response.body?.cancel();
    if (token === this.token) {
      this.refreshing ||= this.restoreSession().finally(() => { this.refreshing = undefined; });
      await this.refreshing;
    }
    return send();
  }

  async json(path, { body, method = body === undefined ? 'GET' : 'POST', authenticated = true } = {}) {
    const headers = { accept: 'application/json' };
    headers['accept-language'] = 'zh-CN';
    if (body !== undefined) headers['content-type'] = 'application/json';

    let response;
    try {
      response = await this.request(path, {
        method,
        body: body === undefined ? undefined : JSON.stringify(body),
        headers,
        signal: AbortSignal.timeout(15000),
      }, authenticated);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new Error('无法连接 Croon，请检查地址、网络或 HTTPS 证书后重试。');
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new ApiError(response.status);
    }
    if (response.status === 204) return;
    try {
      return await response.json();
    } catch {
      throw new Error('服务器未返回有效的 Croon 数据，请检查服务地址。');
    }
  }

  async signIn(handle, secret) {
    const result = await this.json('/session', {
      body: { handle, secret, remember: true }, authenticated: false,
    });
    this.applySession(result);
    if (typeof result.remember_token !== 'string' || !result.remember_token) {
      throw new Error('服务端未返回有效的登录会话。');
    }
    const { address, token, userId, serverId } = this;
    return { address, token, userId, serverId, rememberToken: result.remember_token };
  }

  applySession(result) {
    if (!Number.isSafeInteger(result?.member?.id) || result.member.id < 1
        || typeof result.token !== 'string' || !result.token
        || (this.serverId && result.server_id !== this.serverId)
        || (this.userId && result.member.id !== this.userId)) {
      throw new Error('服务端未返回匹配的登录会话，请重新登录。');
    }
    this.token = result.token;
    this.userId = result.member.id;
    this.serverId = result.server_id;
  }

  async restoreSession() {
    const result = await this.json('/session/restore', {
      body: { remember_token: this.rememberToken }, authenticated: false,
    });
    this.applySession(result);
  }

  revokeSession() {
    if (!this.rememberToken) return;
    return this.json('/session/revoke', {
      body: { remember_token: this.rememberToken }, authenticated: false,
    });
  }

  async libraries(type = 'audiobook') {
    const { sources } = await this.json('/library/sources');
    return sources.filter(({ content_type }) => (content_type || 'audiobook') === type)
      .map(({ id, title }) => ({ id, name: title }));
  }

  async books(libraryId) {
    const query = new URLSearchParams({ content_type: 'audiobook', limit: '200' });
    if (libraryId) query.set('source_id', libraryId);
    return this.listAll('/works', 'works', query);
  }

  songs(albumId, libraryId) {
    const query = new URLSearchParams({ limit: '200' });
    if (albumId) query.set('album_id', albumId);
    if (libraryId) query.set('source_id', libraryId);
    return this.listAll('/music/songs', 'songs', query);
  }

  artists(libraryId) {
    const query = new URLSearchParams({ limit: '200' });
    if (libraryId) query.set('source_id', libraryId);
    return this.listAll('/music/artists', 'artists', query);
  }

  async playlists() {
    const { playlists } = await this.json('/playlists?content_type=music');
    return playlists;
  }

  createMusicPlaylist(title) {
    return this.json('/playlists', { body: { title, content_type: 'music' } });
  }

  addPlaylistTrack(playlistId, trackId) {
    return this.json('/playlists/' + segment(playlistId) + '/tracks/' + segment(trackId), { method: 'PUT' });
  }

  async playlistSongs(id) {
    const { songs } = await this.json('/playlists/' + segment(id));
    return songs || [];
  }

  async listAll(path, key, query) {
    const items = [];
    while (items.length <= 1_048_576) {
      query.set('offset', items.length);
      const { [key]: page, total } = await this.json(path + '?' + query);
      items.push(...page);
      if (!page.length || items.length >= total) return items;
    }
    throw new Error('媒体数量超过服务端的分页范围。');
  }

  book(id) {
    return this.json('/works/' + segment(id));
  }

  position(workId) {
    return this.json('/works/' + segment(workId) + '/position');
  }

  async chapters(bookId) {
    const { tracks } = await this.json('/works/' + segment(bookId) + '/tracks');
    return tracks;
  }

  async songLyrics(trackId) {
    const data = await this.json('/tracks/' + segment(trackId) + '/music-metadata');
    return typeof data?.lyrics === 'string' ? data.lyrics : '';
  }

  async recent(contentType = 'audiobook', trackId) {
    const query = new URLSearchParams({ content_type: contentType, limit: '100' });
    if (trackId != null) query.set('track_id', segment(trackId));
    const { items } = await this.json('/recent?' + query);
    return items;
  }

  async serverVersion() {
    const about = await this.json('/about', { authenticated: false });
    return typeof about?.version === 'string' ? about.version.trim() : '';
  }

  playbackDevice(platform) {
    // Croon Server versions before client_type stored this marker as the device name.
    return { client_type: 'vscode', device_name: 'VS Code', platform: platform || {
      win32: 'Windows', darwin: 'Mac', linux: 'Linux',
    }[process.platform] };
  }

  saveProgress(workId, position, platform) {
    return this.json('/works/' + segment(workId) + '/position', {
      method: 'PUT',
      body: { ...position, ...this.playbackDevice(platform) },
    });
  }

  saveActivity(eventId, activity, platform) {
    return this.json('/history/activity/' + segment(eventId), {
      method: 'PUT',
      body: { ...activity, ...this.playbackDevice(platform) },
    });
  }

  cover(id, signal, trackCover = false) {
    const path = trackCover ? '/tracks/' : '/works/';
    return this.request(path + segment(id) + '/cover', { signal });
  }

  stream(chapterId, transcode, range, signal, start = 0) {
    const headers = { 'accept-encoding': 'identity', 'accept-language': 'en' };
    if (range) headers.range = range;
    let target = '/tracks/' + segment(chapterId) + '/audio';
    if (transcode) {
      // 插件跑在 VS Code 自己的 Electron 里，那份精简 ffmpeg.dll 没有 AAC 解码器，
      // 所以要服务端转成 MP3 —— 它的 mp3 解码器是有的。
      // stream=1 让服务端边转边发，远程音源不必等整集下载完；
      // start 从断点开始转，续听不用从头等。
      target = '/tracks/' + segment(chapterId) + '/transcode?format=mp3&stream=1';
      if (start >= 1) target += '&start=' + Math.floor(start);
    }
    return this.request(target, { headers, signal });
  }
}

module.exports = { CroonApi, serverAddress };
