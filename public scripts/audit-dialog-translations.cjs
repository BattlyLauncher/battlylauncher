const fs = require('fs'),
  path = require('path'),
  ts = require('typescript');
const { languages } = require('../resources/locales/interface-translations.json');
function flatten(tree, prefix = '', result = {}) {
  for (const [key, value] of Object.entries(tree)) {
    const id = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') result[id] = value;
    else if (value && typeof value === 'object') flatten(value, id, result);
  }
  return result;
}
const packs = languages.map((code) =>
  flatten(require(`../src/renderer/i18n/locales/${code}.json`)),
);
const source = packs[languages.indexOf('es')],
  available = new Set(
    Object.entries(source)
      .filter(([key]) => packs.every((pack) => pack[key]?.trim()))
      .map(([, value]) => value),
  );
const ignored = new Set([
  'Battly Music',
  'MyBattly',
  'Battly AutoFix',
  'Battly × Google Drive',
  '{0} × {1} px',
]);
const missing = new Map();
let checked = 0;
function scan(file) {
  const ast = ts.createSourceFile(
    file,
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  function phrase(node) {
    let text;
    if (ts.isConditionalExpression(node)) {
      // Only the two results are visible. The condition often compares internal enum values.
      phrase(node.whenTrue);
      phrase(node.whenFalse);
      return;
    }
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'serverSlotText') {
      // The argument is a key into the servers catalogue, covered by the pack audit.
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text;
    else if (ts.isTemplateExpression(node))
      text =
        node.head.text + node.templateSpans.map((span, i) => `{${i}}` + span.literal.text).join('');
    else {
      ts.forEachChild(node, phrase);
      return;
    }
    if (!text || ignored.has(text) || !/\p{L}/u.test(text)) return;
    checked++;
    if (!available.has(text)) missing.set(text, file);
  }
  function visit(node) {
    if (ts.isCallExpression(node) && /^(askBattly|showToast)$/.test(node.expression.getText(ast))) {
      const args =
        node.expression.getText(ast) === 'showToast' ? node.arguments.slice(0, 2) : node.arguments;
      args.forEach((arg) => {
        if (ts.isObjectLiteralExpression(arg))
          arg.properties.forEach((prop) => {
            if (
              ts.isPropertyAssignment(prop) &&
              ['title', 'text', 'note', 'confirmText', 'cancelText'].includes(
                prop.name.getText(ast),
              )
            )
              phrase(prop.initializer);
          });
        else phrase(arg);
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
}
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (entry.name.endsWith('.ts')) scan(file);
  }
}
walk(path.resolve(__dirname, '../src/renderer'));
for (const [text, file] of missing) console.error(`${path.relative(process.cwd(), file)}: ${text}`);
console.log(
  `Checked ${checked} alert and confirmation strings in ${languages.length} languages. Missing: ${missing.size}.`,
);
if (missing.size) process.exitCode = 1;
