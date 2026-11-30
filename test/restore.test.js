const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { CoverCache } = require('../src/cover-cache');
const { CroonApi } = require('../src/api');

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
    await api.stream(3, true, 'bytes=10-20');
    assert.equal(calls[0].url, 'https://example.com/croon/about');
    assert.equal(calls[0].options.headers.get('authorization'), null);
    assert.equal(calls[1].url, 'https://example.com/croon/works/2/cover');
    assert.equal(calls[1].options.headers.get('authorization'), 'Bearer token');
    assert.equal(calls[2].url, 'https://example.com/croon/tracks/3/transcode');
    assert.equal(calls[2].options.headers.get('range'), 'bytes=10-20');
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
