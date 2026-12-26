// Run with electron "public scripts/remote-home-bar.electron.cjs" from the repository root.
const { app, BrowserWindow } = require('electron');
const { readFileSync } = require('node:fs');
const ts = require('typescript');
const read = file => readFileSync('src/' + file, 'utf8');
const source = read('renderer/index.ts');
function section(start, end, from = 0) {
  const i = source.indexOf(start, from), j = source.indexOf(end, i + 1);
  if (i < 0 || j < 0) throw Error(start);
  return source.slice(i, j);
}
const bindings = section('  const bindings:', '  const friendsButton', source.indexOf('function mountLegacyHomePanel'));
const menus = section('  const serversButtons =', '  const musicToggle =', source.indexOf('function bindShellControls'));
const logic = [
  read('shared/social/support-launcher.ts'),
  read('renderer/social/support-launcher.ts').split('export function mountSupportLauncher')[0].replace(/^import .*$/m, ''),
  section('function legacyElement', 'function removeLegacyInlineHandlers'),
  'const panel = document.querySelector("[data-legacy-home]");',
  bindings,
  section('  const moreButton = legacyElement', '  const accountDropdown', source.indexOf('function mountLegacyHomePanel')),
  '{', menus, '}',
].join('\n').replace(/^export /gm, '');
const script = ts.transpile(logic, {target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.None});
function testBar() {
  const clicks = [];
  document.addEventListener('click', event => {
    event.preventDefault();
    clicks.push(event.target.closest('button,a')?.id);
  });
  const click = id => {
    const button = document.getElementById(id);
    const rect = button.getBoundingClientRect();
    const ok = useSharedPointer(sharedView(), {pointer:'click', frame:1,
      x: Math.floor(1000 * (rect.x + rect.width / 2) / innerWidth),
      y: Math.floor(1000 * (rect.y + rect.height / 2) / innerHeight)});
    if (!ok || clicks.at(-1) !== id) throw Error('Missed ' + id);
  };
  click('more-settings-btn');
  if (document.querySelector('[data-more-options-menu]').hidden) throw Error('More menu');
  click('btnShowNews');
  click('boton_abrir_mods');
  click('music-btn');
  click('servers-btn');
  if (document.querySelector('[data-servers-options-menu]').hidden) throw Error('Server menu');
  click('instancias-btn');
  click('download-btn');
  click('play-btn');
  const dialog = document.querySelector('[data-play-dialog]');
  dialog.hidden = false;
  if (sharedView().panel !== 'play') throw Error('Play selector');
  dialog.hidden = true;
  document.body.dataset.panel = 'music';
  if (sharedView().panel !== 'music') throw Error('Music');
  const password = document.createElement('input');
  password.type = 'password';
  document.body.append(password);
  if (sharedView().panel !== null) throw Error('Private view');
  return clicks;
}
app.whenReady().then(async () => {
  const win = new BrowserWindow({show:false,width:1400,height:800});
  win.webContents.on('console-message', event => console.log(event.message));
  const bar = read('renderer/legacy/panels/home.html').split('<div class="main-home-panel">')[0];
  const html = read('renderer/index.html');
  const play = html.slice(html.lastIndexOf('<div', html.indexOf('data-play-dialog')), html.indexOf('data-play-close')) + '></div></div>';
  const page = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>button,a{display:inline-block;width:90px;height:40px} [hidden]{display:none!important}</style>
    <body data-panel="home"><section data-legacy-home data-panel-view="home">${bar}</section>
    <section data-panel-view="music">Music</section>${play}`;
  await win.loadURL('data:text/html,' + encodeURIComponent(page));
  console.log(await win.webContents.executeJavaScript('try { '+script + '\n(' + testBar.toString() + ')() } catch(e) { console.error(e.message); throw e; }'));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
