// Run with Electron from the project root. All room, clipboard and launch calls are simulated.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
const out = path.resolve(process.env.BATTLY_WORLDS_QA_DIR || 'artifacts/qa', 'worlds-guest');
fs.mkdirSync(out, { recursive: true });
app.setPath('userData', path.join(out, 'electron'));

(async () => {
  const build = await esbuild.build({
    entryPoints: ['src/renderer/social/battly-worlds-panel.ts'],
    format: 'iife',
    globalName: 'Worlds',
    bundle: true,
    write: false,
    outdir: out,
    loader: { '.png': 'dataurl', '.svg': 'dataurl' },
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
    build.outputFiles.find((file) => file.path.endsWith('.css')).text;
  await app.whenReady();
  for (const [width, height] of [
    [1024, 600],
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
      build.outputFiles.find((file) => file.path.endsWith('.js')).text +
        `;
      window.q=s=>document.querySelector(s);
      window.launches=[];window.attempts=[];window.fail=true;
      window.base={username:'Guest',version:'fabric-loader-0.16.10-1.21.1',code:'',state:'idle',members:[],invites:[],participants:[],inviteError:'',address:'',message:''};
      window.current=base;window.account=undefined;window.roomReads=0;window.catalogReads=0;
      window.instance={name:'Fabric 1.21.1',id:'existing',version:'1.21.1',loader:'fabric',loaderVersion:'0.16.10'};
      window.battly={
        faceImageUrl:()=> 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=',
        worldsDiagnostics:async action=>'Terracotta · '+action+' · UNKNOWN',
        writeClipboardText:async text=>{window.copied=text;return true},
        onWorldsEvent:fn=>window.emit=fn, onProtocolAction:()=>{},getAppInfo:async()=>({platform:'win32'}),
        getWorldsSnapshot:async()=>{roomReads++;return current},getWorldsPublicRooms:async()=>{catalogReads++;return []},getPlayVersions:async()=>({installed:[]}),getInstances:async()=>[instance],
        worldsAction:async action=>{
          if(action.type==='leave')return current=base;
          if(window.offline)return current={...base,version:'',state:'error',serviceReady:true,diagnosticReference:'BW-012345ABCDEF',message:'El anfitrión aún no está conectado a la sala. Comprueba si sigue en el mundo.'};
          if(fail)return current={...base,state:'error',serviceReady:true,deviceFailed:true,message:'No se pudo iniciar Terracotta en tu equipo. Reinicia Battly y, si vuelve a ocurrir, comparte el diagnóstico de Battly Worlds con soporte.'};
          if(window.allOmitted)return current={...base,state:'joined',serviceReady:true,code:'ABC123',version:'1.21.1',omittedFileCount:1,address:'127.0.0.1:53602'};
          return current={...base,state:'joined',serviceReady:true,code:'ABC123',sharedContentId:'files',omittedFileCount:2,address:'127.0.0.1:53602'};
        },
        getWorldsFiles:async()=>Array.from({length:1000},(_,i)=>({
          name:'mod-'+i+'.jar',kind:'mod',provider:'modrinth',
          size:i<9?512*1024**2:i===9?512*1024**2-990:1
        })),
        prepareWorldsInstance:async(id,choice)=>{
          attempts.push([id,choice]);
          if(choice!==null)throw new Error('Los mods o paquetes de recursos de esta instancia no coinciden con los de la sala. Crea una instancia nueva para este mundo.');
          emit({type:'content-progress',id:'files',completed:1,total:${width}===1024?1000:2});
          return new Promise(resolve=>{window.finish=()=>resolve({...instance,id:'new'})});
        }
      };
      if (${width}!==1024) {
        base.version='1.18.2-forge-40.3.12';
        instance={name:'Forge 1.18.2',id:'existing',version:'1.18.2',loader:'forge',loaderVersion:'40.3.12'};
        window.restricted={name:'c2me_betterlight-1.0.2-all.jar',kind:'mod',provider:'curseforge',size:348987,manual:true};
        battly.getWorldsFiles=async()=>[{name:'c2meforge-0.2.0-forge.8.3-all.jar',kind:'mod',provider:'curseforge',size:980000},restricted];
        window.actions=[];
        battly.worldsManualFile=async(id,index,action)=>{
          actions.push([id,index,action]);
          if (action==='select' && actions.length===2) throw new Error('El archivo no coincide con el de la sala.');
          if (action==='select') return new Promise((resolve,reject)=>{window.rejectLate=()=>reject(new Error('El archivo anterior ya no es válido.'))});
        };
        window.needFile=()=>emit({type:'content-manual',id:'files',index:1,name:restricted.name,size:restricted.size,completed:1,total:2});
      }
      Worlds.bindBattlyWorlds(()=>launches.push('general'),(inst,address)=>launches.push([inst.id,address.port]),()=>account);
      q('[data-worlds-open]').click();void 0`,
    );
    assert.equal(await js('roomReads'), 0, 'unlinked accounts must not poll Worlds');
    assert.equal(await js('catalogReads'), 0, 'the room directory also requires a linked account');
    await js("q('.bw-dialog').close()");
    await wait(50);
    await js(
      `window.account='player';window.dispatchEvent(new Event('battly:account-changed'));
      q('[data-worlds-open]').click();q('[data-tab=join]').click();q('input[name=code]').value='ABC123';
      window.joinRoom=()=>q('[data-join]').requestSubmit();void 0`,
    );
    await wait(50);
    assert.equal(await js('roomReads'), 1, 'linked account refreshes once on open');
    assert.equal(await js('catalogReads'), 1, 'one public room list on open');
    await js('joinRoom();void 0');
    await snap('device');
    assert.equal(await js("q('[data-route=device]').dataset.state"), 'error');
    assert.equal(await js("q('[data-route=host]').dataset.state"), 'pending');
    assert.equal(await js("q('[data-diagnostic]').hidden"), false);
    await js("q('[data-diagnostic]').click();void 0");
    assert.equal(await js('window.copied'), 'Terracotta · report · UNKNOWN');
    await js("window.offline=true;q('[data-retry-room]').click();void 0");
    await snap('incident');
    assert.equal(await js("q('[data-reference] code').textContent"), 'BW-012345ABCDEF');
    assert.equal(await js("q('[data-route=relay]').dataset.state"), 'done');
    assert.equal(await js("q('[data-route=host]').dataset.state"), 'error');
    assert.equal(await js("q('[data-diagnostic]').hidden"), false);
    await js('window.offline=false;');
    await js(
      "q('.bw-connection-dialog [data-leave]').click();fail=false;window.allOmitted=true;joinRoom();void 0",
    );
    await wait(100);
    assert.equal(await js("q('.bw-connection-dialog .bw-file-warning b').textContent"), '1');
    assert.equal(await js("q('[data-instance-choice]').hidden"), false);
    assert.equal(await js("q('[data-shared-files]').hidden"), true);
    assert.equal(await js('launches.length+attempts.length'), 0);
    await js("q('.bw-connection-dialog [data-leave]').click();void 0");
    await wait(100);
    await js('window.allOmitted=false;joinRoom();void 0');
    await wait(80);
    assert.equal(await js('launches.length+attempts.length'), 0);
    assert.equal(await js("q('[data-address]').hidden"), true);
    assert.equal(await js("q('#bw-join-instance').options.length"), 2);
    assert.equal(await js("q('.bw-connection-dialog .bw-file-warning b').textContent"), '2');
    assert.match(
      await js("q('.bw-connection-dialog .bw-file-warning').textContent"),
      /Pregunta al anfitrión/,
    );
    await snap('partial-guest');
    await js("q('[data-shared-files]').open=true;void 0");
    await snap('choice');
    if (width === 1024) {
      assert.equal(await js("document.querySelectorAll('[data-shared-files] li').length"), 1000);
      assert.match(await js("q('[data-shared-files] summary').textContent"), /1000.*5\.00 GB/);
    }
    assert.equal(await js("q('[data-manual-hint]').hidden"), width === 1024);
    assert.equal(
      await js("document.querySelectorAll('.bw-manual-label').length"),
      width === 1024 ? 0 : 1,
    );
    if (width !== 1024) {
      assert.equal(await js("q('.bw-manual-label').textContent"), 'Con Battly Mods');
      assert.match(await js("q('[data-manual-hint]').textContent"), /descargar automáticamente/);
    }
    await js("q('[data-launch-choice]').click();void 0");
    await wait(80);
    assert.equal(await js("q('[data-error]').hidden"), false);
    assert.equal(await js('launches.length'), 0);
    await js("q('[data-launch-choice]').click();void 0");
    await wait(80);
    assert.equal(
      await js("q('[data-game-percent]').textContent"),
      width === 1024 ? '1 / 1000' : '1 / 2',
    );
    assert.equal(await js("q('.bw-connection-dialog [data-leave]').disabled"), false);
    assert.deepEqual(await js('attempts'), [
      ['files', 'existing'],
      ['files', null],
    ]);
    if (width !== 1024) {
      await js(`emit({type:'content-manual',id:'stale',index:1});void 0`);
      assert.equal(await js("q('[data-manual]').hidden"), true);
      await js(`needFile();emit({type:'snapshot',snapshot:current});void 0`);
      await snap('manual');
      assert.equal(
        await js("q('[data-manual-name]').textContent"),
        'c2me_betterlight-1.0.2-all.jar',
      );
      assert.equal(
        await js("q('.bw-connection-dialog [data-title]').textContent"),
        'Descarga este archivo de CurseForge',
      );
      assert.equal(
        await js(
          "q('[data-manual-open]').getBoundingClientRect().bottom <= q('.bw-connection-dialog footer').getBoundingClientRect().top",
        ),
        true,
      );
      await js("q('[data-manual-open]').click();void 0");
      await js("q('[data-manual-select]').click();void 0");
      assert.deepEqual(await js('actions'), [
        ['files', 1, 'open'],
        ['files', 1, 'select'],
      ]);
      assert.equal(
        await js("q('[data-error]').textContent"),
        'El archivo no coincide con el de la sala.',
      );
      assert.equal(await js('launches.length'), 0);
      await js("q('[data-manual-select]').click();void 0");
      if (width === 1280) {
        await js(
          "emit({type:'content-progress',id:'files',completed:2,total:2});rejectLate();void 0",
        );
        assert.equal(await js("q('[data-manual]').hidden && q('[data-error]').hidden"), true);
        assert.equal(await js("q('[data-game-percent]').textContent"), '2 / 2');
      }
    }
    if (width === 390) {
      await js("q('.bw-connection-dialog [data-leave]').click();void 0");
      await wait(50);
      await js('rejectLate();needFile();finish();void 0');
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
      await js(
        "document.body.dataset.launchState='running';q('[data-worlds-open]').click();void 0",
      );
      await wait(100);
      assert.equal(await js("q('[data-address]').hidden"), false);
      assert.equal(await js("q('[data-connection-open]').hidden"), true);
      assert.equal(await js("q('[data-address] code').textContent"), '127.0.0.1:53602');
      await js("q('[data-copy-address]').click();void 0");
      assert.equal(await js('copied'), '127.0.0.1:53602');
      await js("q('[data-copy]').click();void 0");
      assert.equal(await js('copied'), 'ABC123');
      await wait(300);
      fs.writeFileSync(
        path.join(out, 'direct-' + width + '.png'),
        (await win.webContents.capturePage()).toPNG(),
      );
      await js("emit({type:'snapshot',snapshot:{...current,code:'DEF456'}});void 0");
      assert.equal(await js("q('[data-address]').hidden"), true);
      await js("q('[data-copy-address]').click();void 0");
      assert.equal(await js('copied'), 'ABC123');
    }
    // A previous account's response can arrive while a different profile
    // is already starting. It must not restore the old room or its invites.
    await js(`
      window.battly.faceImageUrl=()=> 'data:,';
      window.oldRoom={...base,invites:[{code:'ABC123',fromUsername:'Bea',version:'1.21.1',inviteId:'test'}]};
      emit({type:'snapshot',snapshot:oldRoom});
      window.battly.worldsAction=()=>new Promise(resolve=>{window.finishAction=()=>resolve({...oldRoom,state:'joined',code:'ABC123'})});
      q('[data-tab=invites]').click();
      q('.bw-invite .bw-primary').click();
      void 0`);
    assert.equal(await js("q('[data-invite-count]').textContent"), '1');
    await js(`
      window.account=undefined;window.dispatchEvent(new Event('battly:account-changed'));
      finishAction();emit({type:'snapshot', snapshot:oldRoom});void 0`);
    await wait(50);
    assert.equal(await js("q('[data-invite-count]').textContent"), '0');
    assert.equal(await js("q('[data-invites]').childElementCount"), 0);
    assert.equal(await js("q('[data-code]').textContent"), '');
    assert.equal(await js("q('.bw-connection-dialog').open"), false);
    win.destroy();
  }
  console.log(
    'PASS device error, preview, instance mismatch, manual CurseForge actions, stale events, direct connect and cancellation.',
  );
  app.exit(0);
})().catch((error) => {
  console.error(error);
  app.exit(1);
});
