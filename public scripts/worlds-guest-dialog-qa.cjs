// Run with Electron from the project root. All room, clipboard and launch calls are simulated.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const out = path.resolve('artifacts/qa/worlds-guest');
fs.mkdirSync(out, { recursive: true });
app.setPath('userData', path.join(out, 'electron'));

(async () => {
  const build = await esbuild.build({
    entryPoints: ['src/renderer/social/battly-worlds-panel.ts'],
    format: 'iife',
    globalName: 'Worlds',
    bundle: true,
    write: false,
    loader: { '.png': 'dataurl', '.css': 'empty' },
  });
  const font = (name, weight) =>
    '@font-face{font-family:Poppins;font-weight:' +
    weight +
    ';src:url(data:font/woff2;base64,' +
    fs.readFileSync('src/renderer/assets/fonts/Poppins-' + name + '.woff2', 'base64') +
    ')}';
  const css =
    font('Regular', 400) +
    font('Bold', 700) +
    'body{font-family:Poppins,sans-serif;background:#061221;color:white;margin:0}' +
    ['battly-worlds', 'battly-worlds-panel']
      .map((name) => fs.readFileSync('src/renderer/social/' + name + '.css', 'utf8'))
      .join('\n');
  await app.whenReady();
  for (const [width, height] of [
    [1280, 720],
    [390, 610],
  ]) {
    const win = new BrowserWindow({
      show: false,
      width,
      height,
      useContentSize: true,
      webPreferences: { offscreen: true, backgroundThrottling: false },
    });
    await win.loadURL(
      'data:text/html,<body data-panel="home"><button data-worlds-open>Worlds</button></body>',
    );
    await win.webContents.insertCSS(css);
    const js = (s) => win.webContents.executeJavaScript(s);
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const snap = async (name) => {
      await wait(300);
      fs.writeFileSync(
        path.join(out, name + '-' + width + '.png'),
        (await win.webContents.capturePage()).toPNG(),
      );
      assert.equal(
        await js(
          "q('.bw-connection-content').scrollWidth <= q('.bw-connection-content').clientWidth",
        ),
        true,
      );
    };
    await js(
      build.outputFiles[0].text +
        `;
      window.q=s=>document.querySelector(s);
      window.launches=[];window.attempts=[];window.fail=true;
      window.base={username:'Guest',version:'fabric-loader-0.16.10-1.21.1',code:'',state:'idle',members:[],invites:[],participants:[],inviteError:'',address:'',message:''};
      window.current=base;
      window.instance={name:'Fabric 1.21.1',id:'existing',version:'1.21.1',loader:'fabric',loaderVersion:'0.16.10'};
      window.battly={
        worldsDiagnostics:async action=>'Terracotta · '+action+' · UNKNOWN',
        writeClipboardText:async text=>{window.copied=text;return true},
        onWorldsEvent:fn=>window.emit=fn, onProtocolAction:()=>{},getAppInfo:async()=>({platform:'win32'}),
        getWorldsSnapshot:async()=>current,getWorldsPublicRooms:async()=>[],getPlayVersions:async()=>({installed:[]}),getInstances:async()=>[instance],
        worldsAction:async action=>{
          if(action.type==='leave')return current=base;
          if(fail)return current={...base,state:'error',serviceReady:true,deviceFailed:true,message:'No se pudo iniciar Terracotta en tu equipo. Reinicia Battly y, si vuelve a ocurrir, comparte el diagnóstico de Battly Worlds con soporte.'};
          return current={...base,state:'joined',serviceReady:true,code:'ABC123',sharedContentId:'files',address:'127.0.0.1:53602'};
        },
        getWorldsFiles:async()=>[{name:'fabric-api-0.98.3.jar',kind:'mod',provider:'modrinth',size:5800400},{name:'Colección de texturas de la sala.zip',kind:'pack',provider:'curseforge',size:4700650}],
        prepareWorldsInstance:async(id,choice)=>{
          attempts.push([id,choice]);
          if(choice!==null)throw new Error('Los mods o paquetes de recursos de esta instancia no coinciden con los de la sala. Crea una instancia nueva para este mundo.');
          emit({type:'content-progress',id:'files',completed:1,total:2});
          return new Promise(resolve=>{window.finish=()=>resolve({...instance,id:'new'})});
        }
      };
      Worlds.bindBattlyWorlds(()=>launches.push('general'),(inst,address)=>launches.push([inst.id,address.port]));
      q('[data-worlds-open]').click();q('[data-tab=join]').click();q('input[name=code]').value='ABC123';
      window.joinRoom=()=>q('[data-join]').requestSubmit();void 0`,
    );
    await wait(50);
    await js('joinRoom();void 0');
    await snap('device');
    assert.equal(await js("q('[data-route=device]').dataset.state"), 'error');
    assert.equal(await js("q('[data-route=host]').dataset.state"), 'pending');
    assert.equal(await js("q('[data-diagnostic]').hidden"), false);
    await js("q('[data-diagnostic]').click();void 0");
    assert.equal(await js('window.copied'), 'Terracotta · report · UNKNOWN');
    await js("q('.bw-connection-dialog [data-leave]').click();fail=false;joinRoom();void 0");
    await wait(80);
    assert.equal(await js('launches.length+attempts.length'), 0);
    assert.equal(await js("q('#bw-join-instance').options.length"), 2);
    await js("q('[data-shared-files]').open=true;void 0");
    await snap('choice');
    await js("q('[data-launch-choice]').click();void 0");
    await wait(80);
    assert.equal(await js("q('[data-error]').hidden"), false);
    assert.equal(await js('launches.length'), 0);
    await js("q('[data-launch-choice]').click();void 0");
    await wait(80);
    assert.equal(await js("q('[data-game-percent]').textContent"), '1 / 2');
    assert.equal(await js("q('.bw-connection-dialog [data-leave]').disabled"), false);
    assert.deepEqual(await js('attempts'), [
      ['files', 'existing'],
      ['files', null],
    ]);
    if (width === 390) {
      await js("q('.bw-connection-dialog [data-leave]').click();void 0");
      await wait(50);
      await js('finish();void 0');
      await wait(50);
      assert.deepEqual(await js('launches'), []);
      assert.equal(await js('current.state'), 'idle');
      await js('joinRoom();void 0');
      await wait(80);
      await js(`
        window.battly.getInstances=()=>new Promise(resolve=>{window.finishLookup=()=>resolve([instance])});
        q('#bw-join-instance').value='';
        q('[data-launch-choice]').click();
        q('.bw-connection-dialog [data-close]').click();
        finishLookup();void 0`);
      await wait(80);
      assert.equal(await js('attempts.length'), 2, 'No installation after closing during lookup');
      assert.equal(await js('current.state'), 'idle');
    } else {
      await js('finish();void 0');
      await wait(50);
      assert.deepEqual(await js('launches'), [['new', 53602]]);
    }
    win.destroy();
  }
  console.log(
    'PASS device error, preview, instance mismatch, new instance approval, direct connect and cancellation.',
  );
  app.exit(0);
})().catch((error) => {
  console.error(error);
  app.exit(1);
});
