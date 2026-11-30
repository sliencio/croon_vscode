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

  const openBook = run(async (bookId, section) => {
    if (!api || !Number.isSafeInteger(bookId) || bookId < 1 || player.revealBook(bookId)) return;
    await player.capture();
    const [{ work, position }, chapters] = await withProgress('正在加载章节', () => Promise.all([
      api.book(bookId), api.chapters(bookId),
    ]));
    if (!chapters.length) {
      void vscode.window.showInformationMessage('这本书还没有可播放的章节。');
      return;
    }
    await player.open(api, work, chapters, resumeIndex(chapters, position), position, section === 'browse');
  });

  let pendingCatalog;
  player.onCatalog = async (query) => {
    const { request, section, libraryId } = query;
    const session = api;
    if (!session || !['browse', 'recent'].includes(section)) return;
    pendingCatalog = query;
    try {
      let items;
      let libraries;
      if (section === 'recent') {
        items = (await session.recent()).map(({ work, position, chapter_ordinal: ordinal }) => ({
          id: work.id,
          title: work.title || '未命名书籍',
          detail: position.finished ? '已听完'
            : [ordinal ? `第 ${ordinal} 集` : '', seconds(position.offset_ms / 1000)].filter(Boolean).join(' · '),
          coverPath: work.cover_path,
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
        const entries = player.setCatalogCovers(session, items);
        player.post({ type: 'catalog', request, section, libraries, items: entries });
      }
    } catch (error) {
      if (api === session && pendingCatalog === query) {
        player.post({ type: 'catalog', request, section, error: error.message });
      }
    }
  };
  player.onOpenBook = openBook;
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
      player.post({ type: 'catalogInvalidated' });
      void vscode.window.setStatusBarMessage('Croon · 书库、续听和封面将从服务器重新同步', 4000);
    })),
    vscode.commands.registerCommand('croon.signIn', run(async () => {
      const session = await signIn(addressHint);
      if (session) {
        await player.capture();
        await context.secrets.store(sessionKey, JSON.stringify(session));
        player.clearPlayback();
        addressHint = session.address;
        api = new CroonApi(addressHint, session);
        player.setSignedIn(true);
        await player.reveal('recent');
      }
    })),
    vscode.commands.registerCommand('croon.signOut', run(async () => {
      await player.capture();
      player.clearPlayback();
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
