const http = require('node:http');
const { createHash, randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { CoverCache, coverType, maxCoverSize } = require('./cover-cache');

function cacheKey(values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

async function readStreamError(response) {
  if (!response.body) return;
  if (!response.headers.get('content-type')?.includes('application/json')) {
    await response.body.cancel();
    return;
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > 8192) return;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, length).toString()).error;
  } catch {
    return undefined;
  }
}

function streamErrorMessage(status, error, transcode) {
  switch (error?.code) {
    case 'missing_token':
    case 'invalid_token':
      return 'Croon 登录已失效，请重新登录后重试。';
    case 'file_missing':
      return 'Croon 服务端找不到或无法读取本集的音频文件。请检查文件位置和读取权限。';
    case 'strm_invalid':
    case 'strm_target_missing':
      return '本集的 STRM 链接无效，或链接指向的音频文件已不存在。';
    case 'remote_config':
    case 'vault_unavailable':
      return 'Croon 服务端无法读取远程音源的配置或凭据。';
    case 'remote_error':
      return 'Croon 服务端连接远程音源失败，请检查音源地址或网络。';
    case 'transcode_unavailable':
      if (error.message === 'transcoding is only supported for local sources and .strm targets') {
        return '当前音频无法直放，Croon 服务端暂不支持转码 WebDAV 音源。';
      }
      return '当前音频无法直放，Croon 服务端未启用 FFmpeg 转码。';
    case 'transcode_failed':
      return 'Croon 服务端转码失败，请查看服务端日志中的 FFmpeg 错误。';
  }
  switch (status) {
    case 401: return '音频请求未通过认证（HTTP 401）。请检查 Croon 登录或远程音源凭据。';
    case 403: return '服务端或远程音源拒绝访问该音频（HTTP 403）。';
    case 404: return '未找到该音轨，或当前账号无权访问（HTTP 404）。';
    case 416: return '音源无法提供播放器请求的音频片段（HTTP 416）。';
    default: return `Croon ${transcode ? '转码' : '音频'}请求失败（HTTP ${status}）。`;
  }
}

function audioContentType(value) {
  const type = value?.split(';')[0].trim().toLowerCase();
  if (/^(audio\/[\w.+-]+|video\/(mp4|ogg)|application\/ogg)$/.test(type || '')) return value;
  if (!type || /^(application\/(octet-stream|x-download|force-download)|binary\/octet-stream)$/.test(type)) {
    return 'application/octet-stream';
  }
}

class MediaProxy {
  constructor(cacheDirectory) {
    this.coverCache = new CoverCache(cacheDirectory);
  }

  async start() {
    this.server = http.createServer((request, response) => {
      void this.serve(request, response);
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.host = `127.0.0.1:${this.server.address().port}`;
    this.origin = `http://${this.host}`;
  }

  source(api, chapterId, transcode, start = 0) {
    this.clear();
    const path = '/audio/' + randomUUID();
    this.current = { path, api, chapterId, transcode, start, abort: new AbortController() };
    return this.origin + path;
  }

  get audioFailure() {
    return this.current?.failure;
  }

  clear() {
    this.current?.abort.abort();
    this.current = undefined;
  }

  setCovers(api, items) {
    if (this.covers?.api !== api) {
      this.clearCovers();
      this.covers = {
        api, prefix: '/cover/' + randomUUID() + '/', paths: new Map(),
        accountKey: cacheKey([api.address, api.userId || api.token]),
        pending: new Map(), abort: new AbortController(),
      };
    }
    const { prefix, paths } = this.covers;
    return items.map(({ coverPath, coverId, trackCover = false, ...item }) => {
      if (typeof coverPath !== 'string' || !coverPath.trim()) return item;
      const id = coverId ?? item.id;
      const key = cacheKey([api.address, api.userId || api.token, trackCover ? `track:${id}` : id, coverPath]);
      const path = prefix + key;
      paths.set(path, { key, id, trackCover });
      return { ...item, cover: this.origin + path };
    });
  }

  clearCovers() {
    this.covers?.abort.abort();
    this.covers = undefined;
  }

  async invalidateCovers(api) {
    await this.coverCache.invalidate(cacheKey([api.address, api.userId || api.token]));
    this.clearCovers();
  }

  dispose() {
    this.clear();
    this.clearCovers();
    this.server?.close();
    this.server?.closeAllConnections();
  }

  async serve(request, response) {
    if (request.method !== 'GET' || request.headers.host !== this.host) {
      response.writeHead(404).end();
      return;
    }
    const cover = this.covers?.paths.get(request.url);
    if (cover) {
      await this.serveCover(response, this.covers, cover);
      return;
    }
    const stream = this.current;
    if (!stream || request.url !== stream.path) {
      response.writeHead(404).end();
      return;
    }

    const disconnected = new AbortController();
    response.once('close', () => disconnected.abort());
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, stream.abort.signal, disconnected.signal]);
    const timeout = setTimeout(() => controller.abort(), stream.transcode ? 120000 : 20000);
    try {
      const upstream = await stream.api.stream(
        stream.chapterId, stream.transcode, request.headers.range, signal, stream.start,
      );
      const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
      if (!upstream.ok) {
        const error = await readStreamError(upstream);
        stream.failure = {
          message: streamErrorMessage(upstream.status, error, stream.transcode),
          tryTranscode: upstream.status === 416,
        };
        if (upstream.status === 416 && upstream.headers.has('content-range')) {
          headers['content-range'] = upstream.headers.get('content-range');
        }
        response.writeHead(upstream.status >= 400 ? upstream.status : 502, headers).end();
        return;
      }
      const type = audioContentType(upstream.headers.get('content-type'));
      if (!upstream.body || !type) {
        stream.failure = { message: '音源返回的内容不是可播放的音频。', tryTranscode: true };
        response.writeHead(502, headers).end();
        await upstream.body?.cancel();
        return;
      }
      clearTimeout(timeout);
      stream.failure = undefined;
      headers['content-type'] = type;
      if (!upstream.headers.has('content-encoding')) {
        for (const name of ['content-length', 'content-range', 'accept-ranges']) {
          const value = upstream.headers.get(name);
          if (value) headers[name] = value;
        }
      }
      response.writeHead(upstream.status, headers);
      await pipeline(Readable.fromWeb(upstream.body), response, { signal });
    } catch (error) {
      if (!stream.abort.signal.aborted && !disconnected.signal.aborted) {
        let message;
        if (error.status === 401) {
          message = streamErrorMessage(401, { code: 'invalid_token' }, stream.transcode);
        } else if (controller.signal.aborted) {
          message = stream.transcode
            ? '等待服务端转码超时。首次转码需要处理整集音频，可以稍后重试。'
            : '等待音源响应超时，请检查网络连接后重试。';
        } else {
          message = '读取音频时连接中断，请重试。';
        }
        stream.failure = { message };
      }
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    } finally {
      clearTimeout(timeout);
    }
  }

  async serveCover(response, catalog, cover) {
    try {
      let pending = catalog.pending.get(cover.key);
      if (!pending) {
        pending = this.loadCover(catalog, cover).finally(() => catalog.pending.delete(cover.key));
        catalog.pending.set(cover.key, pending);
      }
      const image = await pending;
      if (response.destroyed || catalog.abort.signal.aborted) {
        response.destroy();
        return;
      }
      if (!image) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        'content-type': image.type,
        'content-length': image.body.length,
        'cache-control': 'private, max-age=300',
        'x-content-type-options': 'nosniff',
      }).end(image.body);
    } catch {
      if (response.destroyed) return;
      response.writeHead(502).end();
    }
  }

  async loadCover(catalog, cover) {
    const revision = await this.coverCache.revision(catalog.accountKey).catch(() => undefined);
    const cached = revision === undefined ? undefined : await this.coverCache.read(cover.key, revision);
    if (cached) return cached;

    const signal = AbortSignal.any([catalog.abort.signal, AbortSignal.timeout(12000)]);
    const upstream = await catalog.api.cover(cover.id, signal, cover.trackCover);
    const type = upstream.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    const length = Number(upstream.headers.get('content-length'));
    if (!upstream.ok || !upstream.body || length > maxCoverSize || !coverType.test(type || '')) {
      await upstream.body?.cancel();
      return;
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of upstream.body) {
      bytes += chunk.length;
      if (bytes > maxCoverSize) return;
      chunks.push(chunk);
    }
    if (!bytes || signal.aborted) return;
    const image = { type, body: Buffer.concat(chunks, bytes) };
    if (revision !== undefined && revision === await this.coverCache.revision(catalog.accountKey).catch(() => undefined)) {
      await this.coverCache.write(cover.key, revision, image);
    }
    return image;
  }
}

module.exports = { MediaProxy };
