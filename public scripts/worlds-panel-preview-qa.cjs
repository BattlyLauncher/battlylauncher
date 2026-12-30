// Run with Electron from the project root. --original loads the archived layout.
// --demo opens the interactive version. --demo-check tests that flow offscreen.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const original = process.argv.includes('--original');
const quick = process.argv.includes('--quick');
const demoCheck = process.argv.includes('--demo-check');
const demo = demoCheck || process.argv.includes('--demo');
const root =
  process.env.BATTLY_WORLDS_QA_DIR ||
  (fs.existsSync('D:/') ? 'D:/BattlyQA/WorldsPanel' : 'artifacts/qa/worlds-panel');
const out = path.resolve(root, original ? 'original' : 'launcher');
const profile = path.join(out, demo ? 'demo' : 'electron');
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.disableHardwareAcceleration();
if (!demo || demoCheck) app.on('window-all-closed', () => {});

// This function runs inside the isolated renderer with no preload or Node access.
function fixtures(demo) {
  const q = (s) => document.querySelector(s);
  const rows = [
    ['Aldea del cerezo', 'LunaCraft', '1.21.4', 5],
    ['Isle of Berk', 'Kai_27', '1.18.2-forge-40.3.12', 3],
    ['Survival con amigos', 'Mika', 'fabric-loader-0.16.10-1.21.1', 7],
    ['Construyendo una ciudad', 'TorresMC', '1.21.11', 2],
    ['Cobbleverse', 'Nerea', 'fabric-loader-0.16.10-1.21.1', 6],
    ['El reino de las nubes', 'Ryu', '1.20.1-forge-47.4.0', 4],
    ['Skyblock desde cero', 'Teo', '1.21.1', 1],
    ['La expedición al End', 'Azul', '1.21.11', 2],
  ];
  const rooms = rows.map(([title, hostUsername, version, playerCount], i) => ({
    title,
    hostUsername,
    version,
    playerCount,
    code: 'MC100' + i,
    premium: i === 1,
    maxGuests: 10,
  }));
  const invites = rooms.slice(1, 4).map(({ hostUsername, code, version }) => ({
    inviteId: 'inv-' + code,
    fromUsername: hostUsername,
    code,
    version,
    createdAt: Date.now() - 15000,
    expiresAt: Date.now() + 120000,
  }));
  const idle = {
    username: 'Dani',
    state: 'idle',
    code: '',
    version: '',
    address: '',
    message: '',
    participants: [],
    members: [],
    roomTitle: '',
    invites,
    isPublic: false,
    inviteError: '',
  };
  const hosting = {
    ...idle,
    state: 'hosting',
    code: 'BR7XM2',
    members: ['Dani', 'LunaCraft', 'Mika'],
    roomTitle: 'Nuestra base',
    hostContent: 'shared',
    version: rooms[2].version,
    participants: ['Dani', 'LunaCraft', 'Mika'].map((username, i) => ({
      username,
      userId: 'usuario_' + username,
      muted: i === 2,
      voiceConnected: i !== 1,
      voiceChannel: 'room',
    })),
  };
  // Eight-pixel sample faces keep the test independent of the avatar API.
  function faceImageUrl(name) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 8;
    const context = canvas.getContext('2d');
    const n = rooms.findIndex((r) => r.hostUsername === name) + 1;
    const hair = [
      '#493023',
      '#efaecc',
      '#7f4835',
      '#302c3f',
      '#805337',
      '#e48246',
      '#a7bacc',
      '#f6bc52',
      '#3a669b',
    ][n];
    const skin = ['#eab380', '#ffd3ac', '#c6875c'][n % 3];
    const colors = [
      hair,
      skin,
      '#fff',
      ['#346ab4', '#508627', '#483268'][n % 3],
      '#ae6445',
      '#282239',
    ];
    const pixels = [
      '00000000',
      '00000000',
      n % 2 ? '00010010' : '01001100',
      '01111110',
      '12311321',
      '11144111',
      '11111111',
      '51111115',
    ];
    pixels.forEach((row, y) =>
      [...row].forEach((value, x) => {
        context.fillStyle = colors[value];
        context.fillRect(x, y, 1, 1);
      }),
    );
    return canvas.toDataURL();
  }
  const qa = {
    q,
    idle,
    rooms,
    current: idle,
    hosting,
    actions: [],
    pages: [],
    copied: '',
    errors: [],
  };
  const instance = () => ({
    name: qa.current.roomTitle,
    id: 'preview',
    version: qa.current.version,
  });
  window.qa = qa;
  window.addEventListener('error', (event) => qa.errors.push(event.message));
  window.addEventListener('unhandledrejection', (event) => qa.errors.push(String(event.reason)));
  window.battly = {
    getAppInfo: async () => ({ platform: 'win32' }),
    getWorldsSnapshot: async () => qa.current,
    getPlayVersions: async () => {
      qa.versionReads++;
      return { installed: [] };
    },
    getInstances: async () => [instance()],
    getWorldsFiles: async () => [
      { name: 'Texturas.zip', size: 2474128, kind: 'pack', provider: 'modrinth' },
      ...(qa.current.version.startsWith('fabric-')
        ? [{ name: 'Sodium.jar', size: 1319200, kind: 'mod', provider: 'modrinth' }]
        : []),
    ],
    prepareWorldsInstance: async () => instance(),
    getWorldsPublicRooms: async (page) => {
      qa.pages.push(page);
      if (qa.directory === 'error') throw new Error('No se pudieron cargar las salas');
      if (qa.directory === 'empty') return [];
      if (qa.directory === 'full' && page === 1)
        return Array.from({ length: 24 }, (_, i) => ({
          ...rooms[i % rooms.length],
          code: 'BW' + (1000 + i),
          title:
            i === 0
              ? 'UnNombreDeSalaDemasiadoLargoParaCaberEnUnaSolaLínea'.repeat(2)
              : 'Sala ' + (i + 1),
        }));
      return rooms;
    },
    faceImageUrl,
    onProtocolAction: () => {},
    onWorldsEvent: (fn) => {
      qa.emit = fn;
    },
    writeClipboardText: async (text) => {
      qa.copied = text;
      return true;
    },
    worldsAction: async (action) => {
      qa.actions.push(action);
      if (demo && action.type === 'join') {
        const room = rooms.find((r) => r.code === action.code);
        const host = room?.hostUsername || 'LunaCraft';
        return (qa.current = {
          ...idle,
          state: 'joined',
          code: action.code,
          serviceReady: true,
          version: room?.version || rooms[2].version,
          address: '127.0.0.1:25565',
          members: [host, 'Dani'],
          sharedContentId: 'preview',
          roomTitle: room?.title || 'Sala de prueba',
        });
      }
      if (action.type === 'join')
        return (qa.current = {
          ...idle,
          state: 'error',
          serviceReady: true,
          message: 'La sala ya no está disponible.',
        });
      if (action.type === 'leave') return (qa.current = idle);
      if (action.type === 'dismiss')
        return (qa.current = {
          ...qa.current,
          invites: qa.current.invites.filter((i) => i.inviteId !== action.inviteId),
        });
      throw new Error('Unexpected action ' + action.type);
    },
  };
  qa.set = (snapshot) => {
    qa.current = snapshot;
    qa.emit({ type: 'snapshot', snapshot });
  };
  const onStart = () => {
    if (!demo) throw new Error('A preview must never launch Minecraft');
    q('#demo-status').textContent =
      'Conexión simulada. Puedes volver a la sala o probar otra vista.';
  };
  qa.versionReads = 0;
  const layout = Worlds.classicDialog ? { dialog: Worlds.classicDialog() } : undefined;
  Worlds.bindBattlyWorlds(onStart, onStart, () => 'Dani', layout);
  if (demo) {
    for (const [selector, state] of [
      ['#demo-host', hosting],
      ['#demo-reset', idle],
    ]) {
      q(selector).onclick = () => {
        q('#demo-status').textContent = '';
        qa.set(state);
        q('[data-worlds-open]').click();
        q(state === hosting ? '[data-tab=host]' : '[data-tab=public]').click();
      };
    }
  }
  q('[data-worlds-open]').click();
}

const demoControls = `
  <style>
    #demo-controls { max-width:min(90vw,600px); position:fixed; top:50%; left:50%; transform:translate(-50%,-50%); padding:28px; color:#f5faff; background:#0f1623; border:1px solid #2e465d; border-radius:16px; }
    #demo-controls h1 { font-size:22px; font-weight:700; color:inherit; }
    #demo-controls p { font-size:14px; margin:10px 0; color:#cad7ec; }
    #demo-controls button { border:1px solid #44607e; border-radius:8px; padding:10px 16px; margin:8px 4px 0 0; color:white; background:#192d44; cursor:pointer; font:inherit; font-size:14px; }
    #demo-controls button:hover, #demo-controls [data-worlds-open] { background:#235d94; }
  </style>
  <main id="demo-controls">
    <h1>Battly Worlds</h1>
    <p>Esta demo usa salas y jugadores de ejemplo. Puedes probar cualquier código de seis caracteres. Minecraft no se abrirá.</p>
    <p id="demo-status" role="status"></p>
    <button data-worlds-open>Volver a Worlds</button>
    <button id="demo-host">Ver mi sala</button>
    <button id="demo-reset">Volver al inicio</button>
  </main>`;

async function run(bundle, width, height) {
  const title = 'Battly Worlds · Demo local' + (original ? ' (original)' : '');
  const win = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    show: false,
    title,
    autoHideMenuBar: true,
    webPreferences: {
      offscreen: !demo || demoCheck,
      backgroundThrottling: demo && !demoCheck,
      partition: 'worlds-qa-' + width,
    },
  });
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const click = (selector) => js('qa.q(' + JSON.stringify(selector) + ').click()');
  const tab = async (name) => {
    await click('[data-tab=' + name + ']');
    assert.equal(await js("qa.q('.bw-dialog').dataset.view"), name);
  };
  const issues = [];
  const snap = async (name) => {
    await js('document.fonts.ready.then(()=>true)');
    await wait(340);
    const filename = name + '-' + width + '.png';
    fs.writeFileSync(path.join(out, filename), (await wc.capturePage()).toPNG());
    const overflow =
      await js(`[...document.querySelectorAll('dialog[open],dialog[open] .bw-body,dialog[open] [role=tabpanel],dialog[open] .bw-public-room,dialog[open] .bw-invite,dialog[open] [data-session]')]
      .filter(el=>el.clientWidth && el.scrollWidth>el.clientWidth+2)
      .map(el=>(el.id||el.className)+': '+el.scrollWidth+' > '+el.clientWidth)`);
    if (overflow.length) issues.push(filename + ' ' + [...new Set(overflow)].join(', '));
    assert.deepEqual(await js('qa.errors'), []);
  };
  try {
    wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, cb) =>
      cb({ cancel: true }),
    );
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (event) => event.preventDefault());
    wc.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    const controls = demo ? demoControls : '<button data-worlds-open hidden>Worlds</button>';
    await win.loadURL(
      'data:text/html;charset=utf-8,' +
        encodeURIComponent(
          '<!doctype html><html lang="es" style="--theme-color:#3e8ed0"><title>' +
            title +
            '</title><body data-panel="home">' +
            controls +
            '</body></html>',
        ),
    );
    await wc.insertCSS(bundle.css);
    await js(bundle.js + '\n(' + fixtures.toString() + ')(' + demo + ');void 0');
    await wait(100);
    if (demo && !demoCheck) {
      win.show();
      await new Promise((resolve) => win.once('closed', resolve));
      return [];
    }
    assert.deepEqual(await js('[innerWidth,innerHeight]'), [width, height]);
    assert.equal(await js("!!qa.q('#battly-worlds[open]')"), !original);
    assert.equal(await js('qa.versionReads'), 0);
    assert.equal(await js("document.querySelectorAll('.bw-public-room').length"), 8);
    assert.equal(
      await js("document.querySelectorAll('.bw-room-version')[1].textContent"),
      'Forge 1.18.2 (40.3.12)',
    );
    if (demoCheck) {
      await click('.bw-dialog [data-close]');
      await click('#demo-host');
      assert.equal(await js("qa.q('[data-session]').hidden"), false);
      await click('.bw-dialog [data-close]');
      await click('#demo-reset');
      await click('.bw-public-room .bw-primary');
      await wait(200);
      assert.equal(await js("qa.q('.bw-connection-dialog').open"), true);
      await click('[data-launch-choice]');
      await wait(100);
      assert.ok(await js("qa.q('#demo-status').textContent.includes('simulada')"));
      await click('[data-worlds-open]');
      assert.equal(await js("qa.q('.bw-dialog').open"), true);
      assert.deepEqual(await js('qa.errors'), []);
      console.log('Demo passed offscreen.');
      return [];
    }
    await snap('public');
    if (!original) {
      await js(`qa.key = key => qa.q('[data-tab][aria-selected="true"]').dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}));
        qa.tabs = [...document.querySelectorAll('.bw-dialog [data-tab]')].map(tab=>tab.dataset.tab);void 0`);
      for (const [key, index] of [
        ['Home', 0],
        ['ArrowRight', 1],
        ['ArrowLeft', 0],
        ['End', -1],
        ['Home', 0],
      ]) {
        await js("qa.key('" + key + "')");
        assert.equal(
          await js('document.activeElement.dataset.tab'),
          await js('qa.tabs.at(' + index + ')'),
          key,
        );
      }
      await tab('public');
      await js(`qa.filter = value=>{const el=qa.q('[data-room-filter]'); el.value=value; el.dispatchEvent(new Event('input',{bubbles:true}))};
        qa.change = (selector, value)=>{const el=qa.q(selector);el.value=value;el.dispatchEvent(new Event('change',{bubbles:true}))};
        qa.visibleRooms = ()=>Array.from(document.querySelectorAll('.bw-public-room')).filter(r=>r.getClientRects().length);
        qa.filter('LunaCraft');void 0`);
      assert.equal(await js('qa.visibleRooms().length'), 1);
      await js("qa.filter('EXPEDICION')");
      assert.ok(await js("qa.visibleRooms()[0].textContent.includes('Azul')"));
      await js("qa.filter('');qa.change('[data-room-version-filter]','1.21.1')");
      assert.equal(await js('qa.visibleRooms().length'), 3);
      await click('[data-refresh]');
      assert.equal(await js('qa.visibleRooms().length'), 3);
      await js("qa.filter('LunaCraft')");
      assert.equal(await js('qa.visibleRooms().length'), 0);
      if (!quick) await snap('no-matches');
      await click('.sky-no-matches button');
      assert.equal(await js('qa.visibleRooms().length'), 8);
      await js("qa.change('[data-room-sort]','players')");
      assert.ok(await js("qa.q('.bw-public-room').textContent.includes('Survival con amigos')"));
      await js("qa.change('[data-room-sort]','name')");
      assert.ok(await js("qa.q('.bw-public-room').textContent.includes('Aldea del cerezo')"));
      await js("qa.change('[data-room-sort]','default')");
    }
    await tab('join');
    if (!original) {
      await js(`const transfer = new DataTransfer();
        transfer.setData('text/plain',' br7-xm2 ');
        qa.q('input[name=code]').dispatchEvent(new ClipboardEvent('paste',{clipboardData:transfer,cancelable:true}));`);
      assert.equal(await js("qa.q('input[name=code]').value"), 'BR7XM2');
    }
    await js(
      "qa.q('input[name=code]').value='br7xm2';qa.q('input[name=code]').dispatchEvent(new Event('input',{bubbles:true}))",
    );
    await snap('join');
    await tab('host');
    await snap('host');
    await tab('invites');
    await snap('invites');
    await click('.bw-invite .bw-secondary');
    assert.equal(await js('qa.current.invites.length'), 2);
    await js('qa.set({...qa.idle,invites:[]})');
    await snap('inbox-empty');
    await tab('host');
    if (!original) {
      await click('.bw-dialog [data-close]');
      await wait(50);
      // The service sends the notification before the room containing the invitation.
      await js(`qa.emit({type:'invite',invite:qa.idle.invites[0]});
        qa.q('.bw-invitation-toast').click();qa.set(qa.idle);void 0`);
      assert.equal(await js("qa.q('.bw-dialog').dataset.view"), 'invites');
      assert.equal(await js("qa.q('[data-invite-count]').textContent"), '3');
      await tab('host');
    }
    // Let an old idle response arrive after the host event.
    await js(`qa.q('[data-worlds-open]').click();qa.set(qa.hosting);void 0`);
    assert.equal(await js("qa.q('[data-session]').hidden"), false);
    if (!original) {
      assert.equal(await js("qa.q('[data-room-title]').textContent"), 'Nuestra base');
      assert.equal(await js("qa.q('[data-roster]').children.length"), 3);
      assert.equal(await js("document.querySelectorAll('.sky-muted, .sky-mic').length"), 2);
      assert.equal(await js("qa.q('[data-tab=join]').disabled"), true);
    }
    await snap('hosting');
    await js(`qa.set({...qa.hosting, hostContent:'partial', omittedFileCount:2,
      omittedFileNames:['mi-mod-local-1.0.jar','texturas-de-la-sala.zip']})`);
    await snap('partial');
    assert.equal(await js("document.querySelectorAll('.bw-dialog .bw-file-warning li').length"), 2);
    assert.match(
      await js("qa.q('.bw-dialog .bw-file-warning').textContent"),
      /no se hace responsable/,
    );
    await click('.bw-dialog [data-copy]');
    assert.equal(await js('qa.copied'), 'BR7XM2');
    assert.equal(await js("qa.q('.bw-file-warning li').textContent"), 'mi-mod-local-1.0.jar');
    await js(`qa.set({...qa.hosting, hostContent:'unshared', omittedFileCount:1,
      omittedFileNames:['privado.jar']})`);
    assert.match(await js("qa.q('[data-instructions]').textContent"), /ningún archivo/);
    await click('.bw-dialog [data-leave]');
    assert.equal(await js('qa.current.state'), 'idle');
    assert.equal(await js("document.querySelectorAll('.bw-file-warning').length"), 0);
    await tab('public');
    if (!quick) {
      for (const style of ['empty', 'error', 'full']) {
        await js("qa.directory='" + style + "';void 0");
        await click('[data-refresh]');
        await snap(style);
      }
      await js("qa.directory='error'");
      await click('[data-next]');
      assert.equal(await js('qa.pages.at(-1)'), 2);
      assert.equal(await js("qa.q('[data-page]').textContent"), 'Página 1');
      await js("qa.directory='full'");
      await click('[data-next]');
      assert.equal(await js('qa.pages.at(-1)'), 2);
      await click('[data-prev]');
      assert.equal(await js('qa.pages.at(-1)'), 1);
      await click('.bw-public-room .bw-primary');
      assert.equal(await js('qa.actions.at(-1).code'), 'BW1000');
      await snap('closed');
      await click('.bw-connection-dialog [data-leave]');
      await tab('join');
      await js(
        "qa.q('input[name=code]').value='br7xm2';qa.q('input[name=code]').dispatchEvent(new Event('input',{bubbles:true}))",
      );
      await js("qa.q('[data-join]').requestSubmit()");
      assert.equal(await js('qa.actions.at(-1).code'), 'BR7XM2');
      await click('.bw-connection-dialog [data-leave]');
      await tab('invites');
      await click('.bw-invite .bw-primary');
      assert.equal(await js('qa.actions.at(-1).code'), 'MC1001');
      await click('.bw-connection-dialog [data-leave]');
    }
    await click('.bw-dialog [data-close]');
    assert.equal(await js("qa.q('.bw-dialog').open"), false);
    assert.deepEqual(await js('qa.errors'), []);
    console.log(width + 'x' + height + ' passed. ' + issues.length + ' overflow warnings.');
    return issues;
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

(async () => {
  const classic = original ? "export {classicDialog} from './social/battly-worlds-classic';" : '';
  // Keep the launcher's global resets, theme and relative CSS import order.
  const styles = fs
    .readFileSync('src/renderer/index.ts', 'utf8')
    .match(/^import ['"].+\.css['"];/gm);
  const build = await esbuild.build({
    stdin: {
      contents: `export {bindBattlyWorlds} from './social/battly-worlds-panel';\n${classic}\n${styles.join('\n')}`,
      resolveDir: path.resolve('src/renderer'),
    },
    bundle: true,
    format: 'iife',
    globalName: 'Worlds',
    write: false,
    outdir: out,
    loader: Object.fromEntries(
      ['png', 'jpg', 'jpeg', 'webp', 'woff', 'woff2', 'ttf', 'avif', 'svg', 'gif'].map((ext) => [
        '.' + ext,
        'dataurl',
      ]),
    ),
  });
  const output = (ext) => build.outputFiles.find((file) => file.path.endsWith(ext)).text;
  const bundle = { js: output('.js'), css: output('.css') };
  await app.whenReady();
  console.log(out);
  const issues = [];
  const sizes =
    quick || demo
      ? [[1280, 720]]
      : [
          [1280, 720],
          [1024, 600],
          [768, 660],
          [390, 610],
          [320, 568],
          [1440, 900],
        ];
  for (const [width, height] of sizes) issues.push(...(await run(bundle, width, height)));
  if (issues.length) console.warn(issues.join('\n'));
  if (!demo || demoCheck) app.exit(issues.length && !original ? 1 : 0);
})().catch((err) => {
  console.error(err);
  app.exit(1);
});
