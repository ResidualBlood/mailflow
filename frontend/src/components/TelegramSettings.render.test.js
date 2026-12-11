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
const { default: TelegramSettings, parseTopicLink, telegramErrorText } = await import('./TelegramSettings.jsx');
const host = document.getElementById('root');
let root, destinations, calls, failTest;
const TOKEN = `1:${'test-token-'.repeat(3)}`;
const ID = '00000000-0000-4000-8000-000000000001';
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
const stored = (fields = {}) => ({ id: ID, name: 'Telegram', isDefault: true, enabled: true, tokenConfigured: true, chatId: '42', threadId: null, excerptLength: 1500, splitLong: true, batchLimit: 5, markReadAfterPush: false, failures: 0, lastError: null, ...fields });
globalThis.fetch = async (url, init) => {
  const body = init.body && JSON.parse(init.body);
  calls.push({ url, method: init.method, body, headers: init.headers });
  const id = url.match(/destinations\/([^/]+)/)?.[1];
  if (url.endsWith('/test')) return failTest ? json({ error: failTest }, 502) : json({ sent: true });
  if (init.method === 'DELETE') { destinations = destinations.filter(d => d.id !== id); return new Response(null, { status: 204 }); }
  if (init.method === 'POST') {
    const created = stored({ id: `new-${destinations.length}`, isDefault: !destinations.length, tokenConfigured: !!(body.token || body.botFrom), ...body });
    delete created.token;
    delete created.botFrom;
    destinations = [...destinations, created];
    return json(created, 201);
  }
  if (init.method === 'PUT') {
    destinations = destinations.map(d => d.id === id ? { ...d, ...body, ...(body.isDefault ? { isDefault: true } : {}) } : (body.isDefault ? { ...d, isDefault: false } : d));
    return json(destinations.find(d => d.id === id));
  }
  return json({ destinations });
};
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
async function mount() {
  root = createRoot(host);
  await act(async () => { root.render(React.createElement(TelegramSettings)); });
  await flush();
}
const click = el => act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
const card = id => host.querySelector(`[data-destination="${id}"]`);
const button = (text, scope = host) => [...scope.querySelectorAll('button')].find(b => b.textContent === text);
const input = (scope, label) => {
  const l = [...scope.querySelectorAll('label')].find(x => x.textContent === label);
  return scope.querySelector(`#${CSS.escape(l.htmlFor)}`);
};
globalThis.CSS ??= { escape: v => v.replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`) };
async function setValue(el, value) {
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(el, value);
  await act(async () => { el.dispatchEvent(new dom.window.Event('input', { bubbles: true })); });
}
beforeEach(async () => {
  if (root) await act(async () => root.unmount());
  calls = [];
  failTest = null;
  destinations = [];
});
after(async () => { if (root) await act(async () => root.unmount()); });

describe('Telegram destinations', () => {
  test('adds a first destination with its token, chat and limits', async () => {
    await mount();
    assert.match(host.textContent, /telegram.empty/);
    await click(button('+ telegram.add'));
    const form = card('new');
    assert.equal(button('common.save', form).disabled, true);
    await setValue(input(form, 'telegram.name'), 'Main');
    await setValue(form.querySelector('input[type=password]'), TOKEN);
    await setValue(input(form, 'telegram.chatId'), ' 424242 ');
    await setValue(input(form, 'telegram.batchLimit'), '3');
    await click(button('common.save', form));
    const write = calls.find(c => c.method === 'POST');
    assert.deepEqual(write.body, { name: 'Main', enabled: true, token: TOKEN, chatId: '424242', excerptLength: 1500, splitLong: true, markReadAfterPush: false, batchLimit: 3, archiveAfterDays: null });
    assert.equal(write.headers['X-Requested-With'], 'MailFlow');
    assert.match(host.textContent, /telegram.saved/);
    assert.equal(card('new'), null);
    const saved = card('new-0');
    assert.match(saved.textContent, /telegram.default/);
    assert.equal(saved.querySelector('input[type=password]').value, '');
    assert.equal(saved.querySelector('input[type=password]').placeholder, 'webhooks.secretKept');
  });

  test('a new destination uses an existing bot unless a new token is chosen', async () => {
    destinations = [stored()];
    await mount();
    await click(button('+ telegram.add'));
    let form = card('new');
    const source = input(form, 'telegram.botSource');
    assert.deepEqual([...source.options].map(o => [o.value, o.textContent]), [[ID, 'telegram.botSourceReuse {"name":"Telegram"}'], ['', 'telegram.botSourceNew']]);
    assert.equal(form.querySelector('input[type=password]'), null);
    await setValue(input(form, 'telegram.name'), 'Research');
    await setValue(input(form, 'telegram.chatId'), 'https://t.me/c/1234567890/15');
    await click(button('common.save', form));
    const write = calls.find(c => c.method === 'POST');
    assert.equal(write.body.botFrom, ID);
    assert.equal('token' in write.body, false);
    assert.equal(write.body.threadId, 15);
    await click(button('+ telegram.add'));
    form = card('new');
    Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set.call(input(form, 'telegram.botSource'), '');
    await act(async () => { input(form, 'telegram.botSource').dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
    assert.ok(form.querySelector('input[type=password]'));
    await setValue(input(form, 'telegram.name'), 'Other bot');
    await setValue(form.querySelector('input[type=password]'), TOKEN);
    await setValue(input(form, 'telegram.chatId'), '777');
    await click(button('common.save', form));
    const second = calls.filter(c => c.method === 'POST')[1].body;
    assert.equal(second.token, TOKEN);
    assert.equal('botFrom' in second, false);
  });

  test('fills chat and topic from a pasted topic link and saves only what changed', async () => {
    destinations = [stored()];
    await mount();
    const form = card(ID);
    await setValue(input(form, 'telegram.chatId'), 'https://t.me/c/1234567890/15/1024');
    assert.equal(input(form, 'telegram.chatId').value, '-1001234567890');
    assert.equal(input(form, 'telegram.threadId').value, '15');
    await click(button('common.save', form));
    assert.deepEqual(calls.find(c => c.method === 'PUT').body, { chatId: '-1001234567890', threadId: 15 });
  });

  test('flags a link that is not a topic link and keeps it from being saved', async () => {
    destinations = [stored()];
    await mount();
    const form = card(ID);
    await setValue(input(form, 'telegram.chatId'), 'https://t.me/joinchat/abc');
    assert.match(form.textContent, /telegram.errors.topicLink/);
    assert.equal(button('common.save', form).disabled, true);
  });

  test('accepts a public chat link or @username for the server to look up', async () => {
    destinations = [stored()];
    await mount();
    const form = card(ID);
    await setValue(input(form, 'telegram.chatId'), 'https://t.me/mailflow_group');
    assert.doesNotMatch(form.textContent, /telegram.errors.topicLink/);
    await click(button('common.save', form));
    assert.deepEqual(calls.find(c => c.method === 'PUT').body, { chatId: 'https://t.me/mailflow_group' });
  });

  test('clears a topic id', async () => {
    destinations = [stored({ threadId: 15 })];
    await mount();
    const form = card(ID);
    await setValue(input(form, 'telegram.threadId'), '');
    await click(button('common.save', form));
    assert.deepEqual(calls.find(c => c.method === 'PUT').body, { threadId: null });
  });

  test('sends a test to one destination and shows Telegram\'s own error', async () => {
    destinations = [stored(), stored({ id: 'other', name: 'Research', isDefault: false, threadId: 999 })];
    failTest = 'Telegram returned HTTP 400: Bad Request: message thread not found';
    await mount();
    await click(button('webhooks.test', card('other')));
    assert.ok(calls.some(c => c.url.endsWith('/telegram/destinations/other/test') && c.method === 'POST'));
    assert.match(card('other').textContent, /telegram.errors.delivery.*message thread not found/);
  });

  test('moves the default and deletes a destination only after confirmation', async () => {
    destinations = [stored(), stored({ id: 'other', name: 'Research', isDefault: false })];
    await mount();
    assert.equal(button('telegram.makeDefault', card(ID)), undefined);
    await click(button('telegram.makeDefault', card('other')));
    assert.deepEqual(calls.find(c => c.method === 'PUT').body, { isDefault: true });
    assert.match(card('other').textContent, /telegram.default/);
    await click(button('telegram.remove', card(ID)));
    assert.ok(!calls.some(c => c.method === 'DELETE'));
    await click(button('common.delete', card(ID)));
    assert.ok(calls.some(c => c.method === 'DELETE' && c.url.endsWith(`/destinations/${ID}`)));
    assert.match(host.textContent, /telegram.removed/);
    assert.equal(card(ID), null);
  });

  test('chooses a verification code destination and clears it again', async () => {
    destinations = [stored(), stored({ id: 'codes', name: 'Codes', isDefault: false })];
    await mount();
    const codeSelect = [...host.querySelectorAll('select')].find(el => [...el.options].some(o => o.textContent === 'telegram.codeDestinationNone'));
    assert.equal(codeSelect.value, '');
    Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set.call(codeSelect, 'codes');
    await act(async () => { codeSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
    await flush();
    assert.deepEqual(calls.filter(c => c.method === 'PUT').map(c => [c.url.split('/').pop(), c.body]), [['codes', { receivesCodes: true }]]);
    assert.equal(codeSelect.value, 'codes');
    Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set.call(codeSelect, '');
    await act(async () => { codeSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
    await flush();
    assert.deepEqual(calls.filter(c => c.method === 'PUT').at(-1).body, { receivesCodes: false });
    assert.ok(calls.filter(c => c.method === 'PUT').at(-1).url.endsWith('/destinations/codes'));
  });

  test('turns marking mail read after its push on and off for one destination', async () => {
    destinations = [stored(), stored({ id: 'codes', name: 'Codes', isDefault: false, markReadAfterPush: true })];
    await mount();
    const toggle = form => form.querySelector('button[role=switch][aria-label="telegram.markReadAfterPush"]');
    assert.equal(toggle(card(ID)).getAttribute('aria-checked'), 'false');
    assert.equal(toggle(card('codes')).getAttribute('aria-checked'), 'true');
    assert.match(card(ID).textContent, /telegram.markReadAfterPushHelp/);
    await click(toggle(card(ID)));
    await click(button('common.save', card(ID)));
    await click(toggle(card('codes')));
    await click(button('common.save', card('codes')));
    assert.deepEqual(calls.filter(c => c.method === 'PUT').map(c => [c.url.split('/').pop(), c.body]),
      [[ID, { markReadAfterPush: true }], ['codes', { markReadAfterPush: false }]]);
    assert.equal(toggle(card(ID)).getAttribute('aria-checked'), 'true');
  });

  test('sets and clears the days after which read mail a destination announced is archived', async () => {
    destinations = [stored(), stored({ id: 'ads', name: 'Ads', isDefault: false, archiveAfterDays: 7 })];
    await mount();
    const days = form => input(form, 'telegram.archiveAfterDays');
    assert.equal(days(card(ID)).value, '');
    assert.equal(days(card('ads')).value, '7');
    assert.match(card(ID).textContent, /telegram.archiveAfterDaysHelp/);
    await setValue(days(card(ID)), '0');
    assert.equal(button('common.save', card(ID)).disabled, true);
    await setValue(days(card(ID)), '1.5');
    assert.equal(button('common.save', card(ID)).disabled, true);
    await setValue(days(card(ID)), '30');
    await click(button('common.save', card(ID)));
    await setValue(days(card('ads')), '');
    await click(button('common.save', card('ads')));
    assert.deepEqual(calls.filter(c => c.method === 'PUT').map(c => [c.url.split('/').pop(), c.body]),
      [[ID, { archiveAfterDays: 30 }], ['ads', { archiveAfterDays: null }]]);
    assert.equal(days(card(ID)).value, '30');
    assert.equal(days(card('ads')).value, '');
  });

  test('chooses a junk destination and clears it again', async () => {
    destinations = [stored(), stored({ id: 'junk', name: 'Junk', isDefault: false })];
    await mount();
    const junkSelect = [...host.querySelectorAll('select')].find(el => [...el.options].some(o => o.textContent === 'telegram.junkDestinationNone'));
    assert.equal(junkSelect.value, '');
    Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set.call(junkSelect, 'junk');
    await act(async () => { junkSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
    await flush();
    assert.deepEqual(calls.filter(c => c.method === 'PUT').map(c => [c.url.split('/').pop(), c.body]), [['junk', { receivesJunk: true }]]);
    assert.equal(junkSelect.value, 'junk');
    Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set.call(junkSelect, '');
    await act(async () => { junkSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
    await flush();
    assert.deepEqual(calls.filter(c => c.method === 'PUT').at(-1).body, { receivesJunk: false });
    assert.ok(calls.filter(c => c.method === 'PUT').at(-1).url.endsWith('/destinations/junk'));
  });

  test('parses both topic link forms and rejects anything else', () => {
    assert.deepEqual(parseTopicLink('https://t.me/c/1234567890/15'), { chatId: '-1001234567890', threadId: 15 });
    assert.deepEqual(parseTopicLink(' https://t.me/c/1234567890/15/1024 '), { chatId: '-1001234567890', threadId: 15 });
    assert.deepEqual(parseTopicLink('t.me/c/42/7/'), { chatId: '-10042', threadId: 7 });
    for (const bad of ['https://t.me/mychannel/15', 'https://t.me/c/123', 'https://t.me/c/abc/15', 'https://evil.example/t.me/c/1/2', 'https://t.me/c/1/0', 'https://t.me/c/1/2/3/4', '', null]) {
      assert.equal(parseTopicLink(bad), null, String(bad));
    }
  });

  test('translates server validation errors', () => {
    const t = (k, o) => (o ? k + ' ' + JSON.stringify(o) : k);
    assert.equal(telegramErrorText(new Error('Invalid Telegram chat ID'), t), 'telegram.errors.chatId');
    assert.equal(telegramErrorText(new Error('Invalid Telegram topic ID'), t), 'telegram.errors.threadId');
    assert.equal(telegramErrorText(new Error('Make another destination the default before deleting this one'), t), 'telegram.errors.deleteDefault');
    assert.equal(telegramErrorText(new Error('Something else'), t), 'webhooks.errors.request');
    assert.equal(telegramErrorText(new Error('Telegram destination is used by inbox rules: VIP, Broker'), t), 'telegram.errors.inUse {"rules":"VIP, Broker"}');
    assert.equal(telegramErrorText(new Error('Telegram could not find that chat: Telegram returned HTTP 400: Bad Request: chat not found'), t),
      'telegram.errors.chatLookup {"detail":"Telegram returned HTTP 400: Bad Request: chat not found"}');
    assert.equal(telegramErrorText(new Error('Wait a few seconds before sending another test'), t), 'telegram.errors.testTooSoon');
  });
});
