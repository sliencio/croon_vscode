const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { CoverCache } = require('../src/cover-cache');
const { CroonApi } = require('../src/api');
const { MediaProxy } = require('../src/media-proxy');

test('封面缓存跨实例保留，强制同步后重新获取', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'croon-cover-'));
  try {
    const cache = new CoverCache(dir);
    const revision = await cache.revision('account');
    await cache.write('book', revision, { type: 'image/png', body: Buffer.from('cover') });
    assert.equal((await new CoverCache(dir).read('book', revision)).body.toString(), 'cover');
    await cache.invalidate('account');
    const updated = await cache.revision('account');
    assert.notEqual(updated, revision);
    assert.equal(await cache.read('book', updated), undefined);
    await cache.write('book', updated, { type: 'image/jpeg', body: Buffer.from('new') });
    assert.equal((await cache.read('book', updated)).body.toString(), 'new');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('服务端版本、封面和转码请求使用当前路由，保留代理路径和 Range', async () => {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ version: '0.1.19' }), { status: 200 });
  };
  try {
    const api = new CroonApi('https://example.com/croon', { token: 'token', userId: 1 });
    assert.equal(await api.serverVersion(), '0.1.19');
    await api.cover(2);
    await api.cover(3, undefined, true);
    await api.stream(3, true, 'bytes=10-20', undefined, 12);
    assert.equal(calls[0].url, 'https://example.com/croon/about');
    assert.equal(calls[0].options.headers.get('authorization'), null);
    assert.equal(calls[1].url, 'https://example.com/croon/works/2/cover');
    assert.equal(calls[1].options.headers.get('authorization'), 'Bearer token');
    assert.equal(calls[2].url, 'https://example.com/croon/tracks/3/cover');
    assert.equal(calls[3].url, 'https://example.com/croon/tracks/3/transcode?format=mp3&stream=1&start=12');
    assert.equal(calls[3].options.headers.get('range'), 'bytes=10-20');
  } finally {
    global.fetch = original;
  }
});

test('登录使用设备令牌，进度和音频并发遇到过期令牌只续期一次', async (t) => {
  const reply = (body) => Response.json(body);
  const member = { id: 7 };
  const writes = [];
  let restores = 0;
  t.mock.method(global, 'fetch', async (url, options) => {
    const { pathname } = new URL(url);
    const auth = options.headers.get('authorization');
    if (pathname === '/session') {
      assert.deepEqual(JSON.parse(options.body), { handle: 'reader', secret: 'secret', remember: true });
      assert.equal(auth, null);
      return reply({ member, token: 'old', remember_token: 'device', server_id: 'server' });
    }
    if (pathname === '/session/restore') {
      restores++;
      assert.deepEqual(JSON.parse(options.body), { remember_token: 'device' });
      assert.equal(auth, null);
      return reply({ member, token: 'new', server_id: 'server' });
    }
    if (auth === 'Bearer old') return new Response(null, { status: 401 });
    assert.equal(auth, 'Bearer new');
    if (pathname === '/tracks/3/audio') return new Response('audio');
    assert.equal(pathname, '/works/2/position');
    assert.equal(options.method, 'PUT');
    writes.push(JSON.parse(options.body));
    return reply({ revision: 6 });
  });
  const address = 'https://example.com';
  const session = await new CroonApi(address).signIn('reader', 'secret');
  const api = new CroonApi(address, session);
  const [saved, stream] = await Promise.all([
    api.saveProgress(2, { track_id: 3, offset_ms: 12500, revision: 5, finished: false }),
    api.stream(3, false, 'bytes=0-4'),
  ]);
  assert.equal(saved.revision, 6);
  assert.equal(await stream.text(), 'audio');
  assert.equal(restores, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].offset_ms, 12500);
  assert.equal(writes[0].revision, 5);
  assert.equal(writes[0].client_type, 'vscode');
  assert.equal(writes[0].device_name, 'VS Code');
});

test('有声书列表按媒体源获取后续分页', async (t) => {
  const offsets = [];
  t.mock.method(global, 'fetch', async (url) => {
    const { pathname, searchParams } = new URL(url);
    assert.equal(pathname, '/works');
    assert.equal(searchParams.get('source_id'), '4');
    assert.equal(searchParams.get('content_type'), 'audiobook');
    const offset = Number(searchParams.get('offset'));
    offsets.push(offset);
    return Response.json({ works: [{ id: offset + 1 }], total: 2 });
  });
  const api = new CroonApi('https://example.com', { token: 'token' });
  assert.deepEqual(await api.books('4'), [{ id: 1 }, { id: 2 }]);
  assert.deepEqual(offsets, [0, 1]);
});

test('音频代理保留具体的播放失败原因并区分能否回退转码', async (t) => {
  const proxy = new MediaProxy();
  await proxy.start();
  t.after(() => proxy.dispose());
  const cases = [
    { status: 404, code: 'file_missing', output: /无法读取/, tryTranscode: false },
    { status: 401, code: 'invalid_token', output: /登录已失效/, tryTranscode: false },
    { status: 401, output: /远程音源凭据/, tryTranscode: false },
    { status: 416, output: /音频片段/, tryTranscode: true, range: 'bytes */1024' },
    { status: 501, code: 'transcode_unavailable', transcode: true, output: /未启用 FFmpeg/, tryTranscode: false },
    {
      status: 501, code: 'transcode_unavailable', transcode: true, output: /WebDAV/, tryTranscode: false,
      message: 'transcoding is only supported for local sources and .strm targets',
    },
    { status: 500, code: 'transcode_failed', transcode: true, output: /转码失败/, tryTranscode: false },
  ];
  for (const item of cases) {
    const api = { stream: async () => item.code
      ? Response.json({ error: { code: item.code, message: item.message } }, { status: item.status })
      : new Response(null, { status: item.status, headers: item.range ? { 'content-range': item.range } : {} }) };
    const url = proxy.source(api, 1, item.transcode === true);
    const response = await fetch(url);
    assert.equal(response.status, item.status);
    if (item.range) assert.equal(response.headers.get('content-range'), item.range);
    assert.match(proxy.audioFailure.message, item.output);
    assert.equal(proxy.audioFailure.tryTranscode, item.tryTranscode);
  }
});

test('音频代理转发通用二进制流和 Range，拒绝音源的 HTML 页面', async (t) => {
  const proxy = new MediaProxy();
  await proxy.start();
  t.after(() => proxy.dispose());
  const api = { stream: async (_id, _transcode, range) => {
    assert.equal(range, 'bytes=0-2');
    return new Response('ID3', { status: 206, headers: {
      'content-type': 'application/x-download', 'content-range': 'bytes 0-2/42',
    } });
  } };
  const response = await fetch(proxy.source(api, 1, false), { headers: { range: 'bytes=0-2' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-type'), 'application/octet-stream');
  assert.equal(response.headers.get('content-range'), 'bytes 0-2/42');
  assert.equal(await response.text(), 'ID3');
  assert.equal(proxy.audioFailure, undefined);

  const invalid = await fetch(proxy.source({ stream: async () =>
    new Response('<html>', { headers: { 'content-type': 'text/html' } }) }, 2, false));
  assert.equal(invalid.status, 502);
  assert.match(proxy.audioFailure.message, /不是可播放的音频/);
  assert.equal(proxy.audioFailure.tryTranscode, true);
});

test('歌曲分页、歌词、最近播放和详细活动使用各自的服务端接口', async (t) => {
  const song = { id: 21, work_id: 3, title: 'Set Fire to the Rain' };
  const offsets = [];
  const event = 'c0de'.repeat(8);
  t.mock.method(global, 'fetch', async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/music/songs') {
      assert.equal(searchParams.get('album_id'), '3');
      const offset = Number(searchParams.get('offset'));
      offsets.push(offset);
      return Response.json({ songs: [{ ...song, id: song.id + offset }], total: 2 });
    }
    if (pathname === '/recent') {
      assert.equal(searchParams.get('content_type'), 'music');
      return Response.json({ items: [{ song }] });
    }
    if (pathname === '/tracks/21/music-metadata') {
      assert.equal(options.method, 'GET');
      assert.equal(options.headers.get('authorization'), 'Bearer token');
      return Response.json({ lyrics: '[00:01.00]第一行' });
    }
    assert.equal(pathname, '/history/activity/' + event);
    assert.equal(options.method, 'PUT');
    assert.deepEqual(JSON.parse(options.body), {
      work_id: 3, track_id: 21, listened_ms: 100, platform: 'Mac', client_type: 'vscode', device_name: 'VS Code',
    });
    return new Response(null, { status: 204 });
  });
  const api = new CroonApi('https://example.com', { token: 'token' });
  assert.deepEqual(await api.songs(3), [song, { ...song, id: 22 }]);
  assert.deepEqual(offsets, [0, 1]);
  assert.deepEqual(await api.recent('music'), [{ song }]);
  assert.equal(await api.songLyrics(song.id), '[00:01.00]第一行');
  await api.saveActivity(event, { work_id: 3, track_id: 21, listened_ms: 100 }, 'Mac');
});
