import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { JSDOM } from 'jsdom';
import { transform } from 'sucrase';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('react-i18next/dist/es/index.js') || url.endsWith('/react-i18next')) {
      return { format: 'module', shortCircuit: true, source: [
        'export const useTranslation = () => ({ t: (k, o) => (o ? k + " " + JSON.stringify(o) : k), i18n: { language: "en", changeLanguage: () => {} } });',
        'export const initReactI18next = { type: "3rdParty", init: () => {} };',
        'export const Trans = ({ children }) => children ?? null;',
        'export const I18nextProvider = ({ children }) => children ?? null;',
        'export default { useTranslation, initReactI18next };',
      ].join('\n') };
    }
    if (url.endsWith('.json')) {
      return { format: 'module', shortCircuit: true, source: `export default ${readFileSync(new URL(url), 'utf8')}` };
    }
    const shimViteEnv = (code) => code.replaceAll('import.meta.env', 'globalThis.__VITE_ENV__');
    const path = url.split('?')[0];
    if (path.endsWith('.jsx')) {
      const out = transform(readFileSync(new URL(path), 'utf8'), { transforms: ['jsx'], jsxRuntime: 'automatic', filePath: path });
      return { format: 'module', shortCircuit: true, source: shimViteEnv(out.code) };
    }
    if (url.startsWith('file:') && url.endsWith('.js')) {
      const code = readFileSync(new URL(url), 'utf8');
      if (code.includes('import.meta.env')) return { format: 'module', shortCircuit: true, source: shimViteEnv(code) };
    }
    return nextLoad(url, context);
  },
});

const dom = new JSDOM('<div id="root"></div>', { url: 'https://mail.example.invalid', pretendToBeVisual: true });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
  CustomEvent: dom.window.CustomEvent, Node: dom.window.Node, Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement, getComputedStyle: dom.window.getComputedStyle,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
globalThis.requestAnimationFrame ??= cb => setTimeout(() => cb(Date.now()), 0);
globalThis.cancelAnimationFrame ??= id => clearTimeout(id);
globalThis.__VITE_ENV__ = { MODE: 'test', DEV: false, PROD: true };


const { default: React, act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { default: RuleNotifyOptions, setNotifyOption } = await import('./RuleNotifyOptions.jsx');
const host = document.getElementById('root');
const DEST = '00000000-0000-4000-8000-000000000002';
let root, changes, destinations;
globalThis.fetch = async () => new Response(JSON.stringify({ destinations }), { status: 200 });
const aiActions = [{ id: 'act-research', label: 'Research note', prompt: 'Explain' }];
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
async function mount(action, actions = aiActions) {
  changes = [];
  root = createRoot(host);
  const render = a => root.render(React.createElement(RuleNotifyOptions, { action: a, aiActions: actions, inputStyle: {}, onChange: next => { changes.push(next); render(next); } }));
  await act(async () => render(action));
  await flush();
}
const select = id => host.querySelector(`#${id}`);
async function choose(el, value) {
  Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set.call(el, value);
  await act(async () => { el.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
}
async function type(el, value) {
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(el, value);
  await act(async () => { el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); });
}
beforeEach(async () => {
  if (root) await act(async () => root.unmount());
  destinations = [
    { id: 'default-id', name: 'Telegram', isDefault: true },
    { id: DEST, name: 'Research topic', isDefault: false },
  ];
});
after(async () => { if (root) await act(async () => root.unmount()); });

describe('Notify me settings in the rule editor', () => {
  test('offers the default and the other destinations, the AI modes and the user\'s AI actions', async () => {
    await mount({ type: 'notify', value: '' });
    assert.deepEqual([...select('rule-notify-destination').options].map(o => [o.value, o.textContent]), [['', 'admin.rules.notifyDestinationDefault'], [DEST, 'Research topic']]);
    assert.deepEqual([...select('rule-notify-ai').options].map(o => o.value), ['global', 'on', 'off']);
    assert.deepEqual([...select('rule-notify-ai-action').options].map(o => [o.value, o.textContent]), [['', 'admin.rules.notifyAiActionNone'], ['act-research', 'Research note']]);
  });

  test('sets each setting on the notify action and drops it again when back to the default', async () => {
    await mount({ type: 'notify', value: '' });
    await choose(select('rule-notify-destination'), DEST);
    await choose(select('rule-notify-ai'), 'on');
    await choose(select('rule-notify-ai-action'), 'act-research');
    await type(select('rule-notify-label'), 'VIP\nresearch');
    assert.deepEqual(changes.at(-1), { type: 'notify', value: '', destinationId: DEST, ai: 'on', aiActionId: 'act-research', label: 'VIPresearch' });
    await choose(select('rule-notify-destination'), '');
    await choose(select('rule-notify-ai'), 'global');
    assert.deepEqual(changes.at(-1), { type: 'notify', value: '', aiActionId: 'act-research', label: 'VIPresearch' });
  });

  test('turning AI off disables the action choice', async () => {
    await mount({ type: 'notify', ai: 'off' });
    assert.equal(select('rule-notify-ai-action').disabled, true);
  });

  test('says so when the chosen destination or AI action was deleted', async () => {
    await mount({ type: 'notify', destinationId: '00000000-0000-4000-8000-00000000dead', aiActionId: 'gone' });
    assert.equal(select('rule-notify-destination').selectedOptions[0].textContent, 'admin.rules.notifyDestinationMissing');
    assert.equal(select('rule-notify-ai-action').selectedOptions[0].textContent, 'admin.rules.notifyAiActionMissing');
  });

  test('setNotifyOption keeps other settings', () => {
    assert.deepEqual(setNotifyOption({ type: 'notify', label: 'x' }, 'ai', 'off'), { type: 'notify', label: 'x', ai: 'off' });
    assert.deepEqual(setNotifyOption({ type: 'notify', label: 'x', ai: 'off' }, 'ai', 'global'), { type: 'notify', label: 'x' });
  });
});
