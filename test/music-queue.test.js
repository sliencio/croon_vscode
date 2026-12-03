const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const test = require('node:test');
const { compileFunction } = require('node:vm');

function extensionModule(name, overrides) {
  const filename = require.resolve('../src/' + name);
  const localRequire = createRequire(filename);
  const mod = { exports: {} };
  const load = compileFunction(readFileSync(filename, 'utf8'), ['require', 'module'], { filename });
  load((id) => Object.hasOwn(overrides, id) ? overrides[id] : localRequire(id), mod);
  return mod.exports;
}

test('歌曲列表按入口建立队列，跨专辑切歌时分别保存播放记录和版本号', async (t) => {
  let player;
  let pick = 0;
  const vscode = {
    ProgressLocation: { Notification: 1 },
    window: {
      registerWebviewViewProvider: (_, provider) => { player = provider; },
      showInputBox: async () => 'Commute',
      showQuickPick: async (items) => items[pick],
      showInformationMessage: () => {},
      showErrorMessage: (message) => assert.fail(message),
      withProgress: (_, task) => task(),
    },
    commands: { registerCommand() {} },
  };
  const { Player, sidebarId, seconds } = extensionModule('player', { vscode });
  const { activate } = extensionModule('extension', { vscode, './player': { Player, sidebarId, seconds } });
  const songs = [
    { id: 1, work_id: 10, title: 'First', album_title: 'Album A', album_key: 'a', artist: 'Singer A', duration_ms: 5000 },
    { id: 2, work_id: 20, title: 'Second', album_title: 'Album B', artist: 'Singer B', duration_ms: 5000 },
    { id: 3, work_id: 30, title: 'Third', album_title: 'Album A', album_key: 'a', artist: 'Singer A', duration_ms: 5000 },
  ];
  const messages = [];
  const reads = [];
  const positions = [];
  const activity = [];
  const playlistWrites = [];
  const revisions = new Map([[10, 5], [20, 9]]);
  t.mock.method(global, 'fetch', async (url, options) => {
    const { pathname: path, searchParams } = new URL(url);
    if (path === '/library/sources') {
      return Response.json({ sources: [{ id: 1, title: 'Music', content_type: 'music' }] });
    }
    if (path === '/music/songs') {
      const filtered = searchParams.get('source_id') === '1' ? [songs[1]] : songs;
      return Response.json({ songs: filtered, total: filtered.length });
    }
    if (path === '/music/artists') return Response.json({ artists: [{ name: 'Singer A' }], total: 1 });
    if (path === '/playlists') {
      if (options.method === 'POST') {
        const data = JSON.parse(options.body);
        playlistWrites.push(data);
        return Response.json({ id: 2, title: data.title });
      }
      return Response.json({ playlists: [{ id: 1, title: 'Favorites', item_count: 2 }] });
    }
    if (/^\/playlists\/\d+\/tracks\/\d+$/.test(path)) {
      assert.equal(options.method, 'PUT');
      playlistWrites.push(path);
      return new Response(null, { status: 204 });
    }
    if (path === '/playlists/1') return Response.json({ songs: [songs[2], songs[1]] });
    if (path.endsWith('/music-metadata')) return Response.json({ lyrics: '' });
    if (path.startsWith('/history/activity/')) {
      activity.push(JSON.parse(options.body));
      return new Response(null, { status: 204 });
    }
    const match = /^\/works\/(\d+)\/position$/.exec(path);
    assert.ok(match, path);
    const workId = Number(match[1]);
    const revision = revisions.get(workId);
    if (options.method === 'GET') {
      reads.push(workId);
      return Response.json({ revision });
    }
    const body = JSON.parse(options.body);
    assert.equal(body.revision, revision);
    positions.push([workId, body.track_id]);
    revisions.set(workId, revision + 1);
    return Response.json({ revision: revision + 1 });
  });

  await activate({
    secrets: { get: async () => JSON.stringify({ address: 'https://example.com', token: 'token', rememberToken: 'device' }) },
    globalStorageUri: { fsPath: '/mock-storage' }, subscriptions: [],
  });
  player.view = { show() {} };
  player.proxy.source = (_, id) => `audio:${id}`;
  player.post = (message) => messages.push(message);
  player.ready = true;
  t.after(() => player.dispose());

  let request = 0;
  async function browse(musicTab, groupId, libraryId) {
    const catalogKey = JSON.stringify([musicTab, groupId, libraryId]);
    await player.onCatalog({ request: ++request, section: 'browse', contentType: 'music', catalogKey, musicTab, groupId, libraryId });
    const message = messages.at(-1);
    assert.equal(message.type, 'catalog');
    assert.equal(message.error, undefined);
    return { catalogKey, items: message.items };
  }

  const all = await browse('songs');
  assert.deepEqual(all.items.map(({ id }) => id), [1, 2, 3]);
  const filtered = await browse('songs', undefined, '1');
  assert.deepEqual(filtered.items.map(({ id }) => id), [2]);
  await player.receive({ type: 'openItem', section: 'browse', contentType: 'music', catalogKey: all.catalogKey, id: 1 });
  assert.equal(player.source.count, 3);
  assert.equal(player.source.trackId, 1);
  const report = () => player.receive({
    type: 'progress', serial: player.source.serial, position: 1,
    activity: { startedAt: '2026-11-30T00:00:00Z', touchedAt: '2026-11-30T00:00:01Z', listenedMs: 1000 },
  });
  await report();
  await player.receive({ type: 'switch', serial: player.source.serial, index: 1 });
  assert.equal(player.source.book, 'Second');
  assert.equal(player.source.trackId, 2);
  await report();
  await player.receive({ type: 'switch', serial: player.source.serial, index: 0 });
  await report();
  await player.flush();
  assert.deepEqual(reads, [10, 20]);
  assert.deepEqual(positions, [[10, 1], [20, 2], [10, 1]]);
  assert.deepEqual(activity.map(({ work_id, track_id }) => [work_id, track_id]), positions);

  const albums = await browse('albums');
  assert.deepEqual(albums.items.map(({ id }) => id), ['album:a', 'work:20']);
  assert.deepEqual((await browse('albums', 'album:a')).items.map(({ id }) => id), [1, 3]);
  assert.equal((await browse('artists')).items[0].title, 'Singer A');
  assert.deepEqual((await browse('artists', 'Singer A')).items.map(({ id }) => id), [1, 3]);
  assert.equal((await browse('playlists')).items[0].title, 'Favorites');
  const playlist = await browse('playlists', 1);
  await player.receive({ type: 'openItem', section: 'browse', contentType: 'music', catalogKey: playlist.catalogKey, id: 3 });
  assert.equal(player.source.count, 2);
  assert.equal(player.source.book, 'Third');
  await player.receive({ type: 'switch', serial: player.source.serial, index: 1 });
  assert.equal(player.source.book, 'Second');

  await player.receive({ type: 'playlistAction', catalogKey: all.catalogKey, ids: [2, 1, 2] });
  pick = 1;
  await player.receive({ type: 'playlistAction', catalogKey: all.catalogKey, id: 3 });
  assert.deepEqual(playlistWrites, [
    { title: 'Commute', content_type: 'music' },
    '/playlists/2/tracks/1',
    '/playlists/2/tracks/2',
    '/playlists/1/tracks/3',
  ]);
  assert.equal(messages.filter(message => message.type === 'playlistChanged').length, 2);
});
