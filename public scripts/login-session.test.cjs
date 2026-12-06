const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');

async function launcherAccountReads(api) {
  const file = path.join(__dirname, '../src/renderer/index.ts');
  const source = ts.createSourceFile(file, await readFile(file, 'utf8'), ts.ScriptTarget.Latest);
  const functions = source.statements
    .filter((node) =>
      ts.isFunctionDeclaration(node) &&
      ['selectInitialPanel', 'renderAccounts'].includes(node.name?.text),
    )
    .map((node) => node.getText(source));
  assert.equal(functions.length, 2);
  const code = ts.transpileModule(functions.join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function('window', `
    const document = { body: { dataset: {} } };
    let panel = 'login';
    let rendererHasAccount = false;
    let accountRenderRevision = 0;
    const showToast = () => {};
    const activatePanel = (next) => { panel = next; };
    const renderAccountCollection = (collection) => {
      accountRenderRevision++;
      rendererHasAccount = collection.accounts.length > 0;
      if (!rendererHasAccount) panel = 'login';
    };
    ${code}
    return {
      renderAccounts,
      selectInitialPanel,
      signIn: () => { renderAccountCollection({ accounts: [{}] }); panel = 'home'; },
      state: () => ({ panel, rendererHasAccount, status: document.body.dataset.accounts }),
    };
  `)({ battly: { getNewsState: async () => ({ seen: true }), ...api } });
}

test('a failed account refresh keeps the signed-in user on the current panel', async () => {
  const launcher = await launcherAccountReads({
    getAccounts: async () => { throw new Error('Local profile temporarily unavailable'); },
  });
  launcher.signIn();
  await launcher.renderAccounts();
  assert.deepEqual(launcher.state(), { panel: 'home', rendererHasAccount: true, status: 'error' });
});

test('a startup read begun before sign-in cannot restore an older empty account list', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const launcher = await launcherAccountReads({ getAccounts: () => promise });
  const startup = launcher.selectInitialPanel();
  launcher.signIn();
  resolve({ accounts: [], selectedAccountUuid: null });
  await startup;
  assert.equal(launcher.state().panel, 'home');
  assert.equal(launcher.state().rendererHasAccount, true);
});
