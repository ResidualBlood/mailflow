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
const { default: TelegramSettings, telegramErrorText } = await import('./TelegramSettings.jsx');
const host = document.getElementById('root');
let root, config, calls;
const TOKEN = '123456:AAbbCCddEEffGGhhIIjjKKllMMnnOOppQQ';
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
globalThis.fetch = async (url, init) => {
  const body = init.body && JSON.parse(init.body);
  calls.push({ url, method: init.method, body, headers: init.headers });
  if (init.method === 'DELETE') { config = { enabled: false, tokenConfigured: false, chatId: '', failures: 0, lastError: null }; return new Response(null, { status: 204 }); }
  if (url.endsWith('/test')) return json({ sent: true });
  if (init.method === 'PUT') config = { ...config, ...body, tokenConfigured: !!body.token || config.tokenConfigured, chatId: body.chatId ?? config.chatId };
  return json(config);
};
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
async function mount() {
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(TelegramSettings)); });
  await flush();
}
const click = el => act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
const button = text => [...host.querySelectorAll('button')].find(b => b.textContent === text);
const toggle = () => host.querySelector('[role="switch"]');
async function setValue(el, value) {
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(el, value);
  await act(async () => { el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); });
}
beforeEach(async () => {
  if (root) await act(async () => root.unmount());
  calls = [];
  config = { enabled: false, tokenConfigured: false, chatId: '', failures: 0, lastError: null };
});
after(async () => { if (root) await act(async () => root.unmount()); });

describe('Telegram settings', () => {
  test('enables with a token and chat ID, then clears the token field', async () => {
    await mount();
    assert.equal(button('webhooks.test'), undefined);
    await click(toggle());
    assert.equal(button('common.save').disabled, true);
    await setValue(host.querySelector('input[type=password]'), TOKEN);
    await setValue(host.querySelector('input[type=text]'), ' 424242 ');
    await click(button('common.save'));
    const write = calls.find(c => c.method === 'PUT');
    assert.deepEqual(write.body, { enabled: true, token: TOKEN, chatId: '424242' });
    assert.equal(write.headers['X-Requested-With'], 'MailFlow');
    assert.equal(host.querySelector('input[type=password]').value, '');
    assert.equal(host.querySelector('input[type=password]').placeholder, 'webhooks.secretKept');
    assert.match(host.textContent, /telegram.saved/);
    await click(button('webhooks.test'));
    assert.ok(calls.some(c => c.url.endsWith('/telegram/test') && c.method === 'POST'));
    assert.match(host.textContent, /webhooks.testSent/);
  });
  test('keeps the saved token and unchanged chat ID out of an enable-only save', async () => {
    config = { enabled: false, tokenConfigured: true, chatId: '42', failures: 5, lastError: 'Telegram returned HTTP 401: Unauthorized' };
    await mount();
    assert.match(host.textContent, /webhooks.disabled/);
    assert.match(host.textContent, /telegram.errors.delivery.*401: Unauthorized/);
    await click(toggle());
    await click(button('common.save'));
    assert.deepEqual(calls.find(c => c.method === 'PUT').body, { enabled: true });
  });
  test('deletes the configuration only after confirmation', async () => {
    config = { enabled: true, tokenConfigured: true, chatId: '42', failures: 0, lastError: null };
    await mount();
    await click(button('telegram.remove'));
    assert.ok(!calls.some(c => c.method === 'DELETE'));
    await click(button('common.delete'));
    assert.ok(calls.some(c => c.method === 'DELETE'));
    assert.match(host.textContent, /telegram.removed/);
    assert.equal(button('telegram.remove'), undefined);
  });
  test('translates server validation errors', () => {
    const t = (k, o) => (o ? k + ' ' + JSON.stringify(o) : k);
    assert.equal(telegramErrorText(new Error('Invalid Telegram chat ID'), t), 'telegram.errors.chatId');
    assert.equal(telegramErrorText(new Error('Telegram notifications are disabled'), t), 'telegram.errors.disabled');
    assert.equal(telegramErrorText(new Error('Something else'), t), 'webhooks.errors.request');
  });
});
