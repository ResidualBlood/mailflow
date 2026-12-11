import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../utils/api.js';
import PasswordInput from './PasswordInput.jsx';
import { ActionButton, Check, Field, fieldStyle, helpStyle, sectionStyle } from './WebhookSettings.jsx';

const errorKeys = {
  'Invalid Telegram bot token': 'telegram.errors.token',
  'Invalid Telegram chat ID': 'telegram.errors.chatId',
  'Invalid Telegram topic ID': 'telegram.errors.threadId',
  'Invalid destination name': 'telegram.errors.name',
  'Invalid bot source': 'telegram.errors.botSource',
  'Excerpt length must be a whole number from 0 to 3000': 'telegram.errors.excerptLength',
  'Messages per sync must be a whole number from 1 to 20': 'telegram.errors.batchLimit',
  'Archive after must be a whole number of days from 1 to 3650': 'telegram.errors.archiveAfterDays',
  'Too many Telegram destinations': 'telegram.errors.tooMany',
  'Make another destination the default before deleting this one': 'telegram.errors.deleteDefault',
  'Telegram destination not found': 'telegram.errors.notFound',
  'Configure a bot token before enabling Telegram': 'telegram.errors.tokenRequired',
  'Configure a chat ID before enabling Telegram': 'telegram.errors.chatIdRequired',
  'Telegram notifications are disabled': 'telegram.errors.disabled',
  'Configure a bot token before entering a chat by name': 'telegram.errors.chatNameNeedsToken',
  'Wait a few seconds before sending another test': 'telegram.errors.testTooSoon',
};
const detailed = [
  ['Telegram could not find that chat: ', 'telegram.errors.chatLookup', 'detail'],
  ['Telegram destination is used by inbox rules: ', 'telegram.errors.inUse', 'rules'],
];

export function telegramErrorText(error, t) {
  const message = typeof error === 'string' ? error : error?.message;
  if (/^Telegram (returned|request)/.test(message || '')) return t('telegram.errors.delivery', { detail: message });
  for (const [prefix, key, field] of detailed) {
    if (message?.startsWith(prefix)) return t(key, { [field]: message.slice(prefix.length) });
  }
  return t(Object.hasOwn(errorKeys, message) ? errorKeys[message] : 'webhooks.errors.request');
}

const TOPIC_LINK = /^(?:https?:\/\/)?t\.me\/c\/(\d{1,20})\/(\d{1,10})(?:\/\d{1,10})?\/?$/i;
const LOOKS_LIKE_LINK = /^(?:https?:\/\/|t\.me\/)/i;
const PUBLIC_LINK = /^(?:https?:\/\/)?t\.me\/[A-Za-z][A-Za-z0-9_]{4,31}\/?$/i;

export function parseTopicLink(text) {
  const match = TOPIC_LINK.exec(String(text || '').trim());
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 2_147_483_647) return null;
  return { chatId: `-100${match[1]}`, threadId: Number(match[2]) };
}

const NEW_DESTINATION = { id: null, name: '', isDefault: false, enabled: true, tokenConfigured: false, chatId: '', threadId: null, excerptLength: 1500, splitLong: true, batchLimit: 5, markReadAfterPush: false, archiveAfterDays: null, failures: 0, lastError: null };
const formOf = d => ({ name: d.name, enabled: d.enabled, token: '', chatId: d.chatId, threadId: d.threadId == null ? '' : String(d.threadId), excerptLength: String(d.excerptLength), splitLong: d.splitLong, batchLimit: String(d.batchLimit), markReadAfterPush: !!d.markReadAfterPush, archiveAfterDays: d.archiveAfterDays == null ? '' : String(d.archiveAfterDays) });

function DestinationEditor({ destination, bots = [], onSaved, onRemoved, onCancel }) {
  const { t } = useTranslation();
  const creating = !destination.id;
  const [form, setForm] = useState(() => formOf(destination));
  const [botFrom, setBotFrom] = useState(() => (creating && bots[0]?.id) || '');
  const [dirty, setDirty] = useState(creating);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const set = (key, value) => { setForm(f => ({ ...f, [key]: value })); setDirty(true); setMessage(''); };
  const setChat = value => {
    const topic = parseTopicLink(value);
    if (topic) { setForm(f => ({ ...f, chatId: topic.chatId, threadId: String(topic.threadId) })); setDirty(true); setMessage(''); }
    else set('chatId', value);
  };
  const badLink = LOOKS_LIKE_LINK.test(form.chatId.trim()) && !PUBLIC_LINK.test(form.chatId.trim());
  const run = async (fn, done) => {
    setBusy(true); setError(''); setMessage('');
    try { await fn(); if (done) setMessage(done); }
    catch (err) { setError(err); }
    finally { setBusy(false); }
  };
  const changes = () => {
    const out = {};
    const name = form.name.trim();
    const chatId = form.chatId.trim();
    if (creating || name !== destination.name) out.name = name;
    if (creating || form.enabled !== destination.enabled) out.enabled = form.enabled;
    if (botFrom) out.botFrom = botFrom;
    else if (form.token.trim()) out.token = form.token.trim();
    if (chatId && chatId !== destination.chatId) out.chatId = chatId;
    const threadId = form.threadId.trim() === '' ? null : Number(form.threadId);
    if (threadId !== (destination.threadId ?? null)) out.threadId = threadId;
    if (creating || Number(form.excerptLength) !== destination.excerptLength) out.excerptLength = Number(form.excerptLength);
    if (creating || form.splitLong !== destination.splitLong) out.splitLong = form.splitLong;
    if (creating || form.markReadAfterPush !== !!destination.markReadAfterPush) out.markReadAfterPush = form.markReadAfterPush;
    if (creating || Number(form.batchLimit) !== destination.batchLimit) out.batchLimit = Number(form.batchLimit);
    const archiveAfterDays = form.archiveAfterDays.trim() === '' ? null : Number(form.archiveAfterDays);
    if (creating || archiveAfterDays !== (destination.archiveAfterDays ?? null)) out.archiveAfterDays = archiveAfterDays;
    return out;
  };
  const save = () => run(async () => {
    const saved = creating ? await api.telegram.create(changes()) : await api.telegram.update(destination.id, changes());
    setForm(formOf(saved)); setDirty(false);
    onSaved(saved, creating);
  }, t('telegram.saved'));
  const test = () => run(async () => {
    try { await api.telegram.test(destination.id); }
    finally { onSaved(null); }
  }, t('webhooks.testSent'));
  const makeDefault = () => run(async () => onSaved(await api.telegram.update(destination.id, { isDefault: true })));
  const remove = () => run(async () => { await api.telegram.remove(destination.id); onRemoved(destination.id); });
  const days = form.archiveAfterDays.trim();
  const badDays = days !== '' && !(/^\d+$/.test(days) && Number(days) >= 1 && Number(days) <= 3650);
  const missing = badLink || badDays || (form.enabled && ((!botFrom && !form.token.trim() && !destination.tokenConfigured) || !form.chatId.trim()));
  return <div data-destination={destination.id || 'new'} style={{ border: '1px solid var(--border)', borderRadius: 9, padding: 16, marginBottom: 14 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
      <strong style={{ fontSize: 14, color: 'var(--text-primary)' }}>{creating ? t('telegram.newDestination') : destination.name}</strong>
      {destination.isDefault && <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 10, background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}>{t('telegram.default')}</span>}
    </div>
    {error && <p role="alert" style={{ fontSize: 13, color: 'var(--red)', margin: '0 0 12px' }}>{telegramErrorText(error, t)}</p>}
    {message && <p role="status" style={{ fontSize: 13, color: 'var(--green, #22c55e)', margin: '0 0 12px' }}>{message}</p>}
    {!destination.enabled && destination.failures >= 5 && <p role="alert" style={{ fontSize: 13, color: 'var(--red)' }}>{t('webhooks.disabled')}</p>}
    {destination.lastError && <p role="status" style={helpStyle}>{telegramErrorText(destination.lastError, t)}</p>}
    <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <Field label={t('telegram.name')}><input type="text" autoComplete="off" maxLength={60} style={fieldStyle} value={form.name} onChange={e => set('name', e.target.value)} /></Field>
      <Check label={t('telegram.enable')} checked={form.enabled} onChange={v => set('enabled', v)} />
      {creating && bots.length > 0 && <Field label={t('telegram.botSource')}>
        <select style={fieldStyle} value={botFrom} onChange={e => { setBotFrom(e.target.value); setDirty(true); }}>
          {bots.map(b => <option key={b.id} value={b.id}>{t('telegram.botSourceReuse', { name: b.name })}</option>)}
          <option value="">{t('telegram.botSourceNew')}</option>
        </select>
      </Field>}
      {!botFrom && <Field label={t('telegram.token')}><PasswordInput autoComplete="new-password" maxLength={200} style={fieldStyle} value={form.token} placeholder={destination.tokenConfigured ? t('webhooks.secretKept') : undefined} onChange={e => set('token', e.target.value)} /></Field>}
      <Field label={t('telegram.chatId')}><input type="text" autoComplete="off" maxLength={120} style={fieldStyle} value={form.chatId} onChange={e => setChat(e.target.value)} /></Field>
      {badLink && <p role="alert" style={{ fontSize: 12, color: 'var(--red)', margin: '-6px 0 10px' }}>{t('telegram.errors.topicLink')}</p>}
      <p style={{ ...helpStyle, margin: '-6px 0 14px' }}>{t('telegram.chatIdHelp')}</p>
      <Field label={t('telegram.threadId')}><input type="text" inputMode="numeric" autoComplete="off" maxLength={10} style={fieldStyle} value={form.threadId} onChange={e => set('threadId', e.target.value.replace(/\D/g, ''))} /></Field>
      <p style={{ ...helpStyle, margin: '-6px 0 14px' }}>{t('telegram.threadIdHelp')}</p>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        <div style={{ flex: '1 1 160px' }}><Field label={t('telegram.excerptLength')}><input type="number" min={0} max={3000} step={100} style={fieldStyle} value={form.excerptLength} onChange={e => set('excerptLength', e.target.value)} /></Field></div>
        <div style={{ flex: '1 1 160px' }}><Field label={t('telegram.batchLimit')}><input type="number" min={1} max={20} style={fieldStyle} value={form.batchLimit} onChange={e => set('batchLimit', e.target.value)} /></Field></div>
      </div>
      <p style={{ ...helpStyle, margin: '-6px 0 14px' }}>{t('telegram.limitsHelp')}</p>
      <Check label={t('telegram.splitLong')} checked={form.splitLong} onChange={v => set('splitLong', v)} />
      <Check label={t('telegram.markReadAfterPush')} desc={t('telegram.markReadAfterPushHelp')} checked={form.markReadAfterPush} onChange={v => set('markReadAfterPush', v)} />
      <Field label={t('telegram.archiveAfterDays')}><input type="number" min={1} max={3650} step={1} style={fieldStyle} value={form.archiveAfterDays} onChange={e => set('archiveAfterDays', e.target.value)} /></Field>
      {badDays && <p role="alert" style={{ fontSize: 12, color: 'var(--red)', margin: '-6px 0 10px' }}>{t('telegram.errors.archiveAfterDays')}</p>}
      <p style={{ ...helpStyle, margin: '-6px 0 14px' }}>{t('telegram.archiveAfterDaysHelp')}</p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <ActionButton primary disabled={busy || !dirty || !form.name.trim() || missing} onClick={save}>{busy ? t('common.saving') : t('common.save')}</ActionButton>
        {creating && <ActionButton disabled={busy} onClick={onCancel}>{t('common.cancel')}</ActionButton>}
        {!creating && <ActionButton disabled={busy || dirty || !destination.enabled || !destination.tokenConfigured || !destination.chatId} onClick={test}>{t('webhooks.test')}</ActionButton>}
        {!creating && !destination.isDefault && <ActionButton disabled={busy} onClick={makeDefault}>{t('telegram.makeDefault')}</ActionButton>}
        {!creating && !confirmRemove && <div style={{ marginLeft: 'auto' }}><ActionButton danger disabled={busy} onClick={() => setConfirmRemove(true)}>{t('telegram.remove')}</ActionButton></div>}
      </div>
      {!creating && confirmRemove && <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
        <span style={{ ...helpStyle, flex: '1 1 200px' }}>{t('telegram.removeConfirm')}</span>
        <ActionButton danger disabled={busy} onClick={remove}>{t('common.delete')}</ActionButton>
        <ActionButton autoFocus disabled={busy} onClick={() => setConfirmRemove(false)}>{t('common.cancel')}</ActionButton>
      </div>}
    </fieldset>
  </div>;
}

export default function TelegramSettings() {
  const { t } = useTranslation();
  const [destinations, setDestinations] = useState(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const reload = async () => {
    try { setDestinations((await api.telegram.get()).destinations); }
    catch (err) { setError(err); }
  };
  useEffect(() => {
    let active = true;
    api.telegram.get().then(data => { if (active) setDestinations(data.destinations); }).catch(err => { if (active) setError(err); });
    return () => { active = false; };
  }, []);
  const saved = async (_destination, created) => {
    if (created) { setAdding(false); setMessage(t('telegram.saved')); }
    await reload();
  };
  const removed = async () => { setMessage(t('telegram.removed')); await reload(); };
  const codeId = destinations?.find(d => d.receivesCodes)?.id || '';
  const junkId = destinations?.find(d => d.receivesJunk)?.id || '';
  const choose = (flag, currentId) => async id => {
    setError(''); setMessage('');
    try {
      await (id ? api.telegram.update(id, { [flag]: true }) : api.telegram.update(currentId, { [flag]: false }));
      setMessage(t('telegram.saved'));
    } catch (err) { setError(err); }
    await reload();
  };
  return <section style={sectionStyle}>
    <h3 style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', margin: '0 0 4px' }}>{t('telegram.title')}</h3>
    <p style={{ fontSize: 13, color: 'var(--text-tertiary)', margin: '0 0 20px', lineHeight: 1.5 }}>{t('telegram.description')}</p>
    {error && <p role="alert" style={{ fontSize: 13, color: 'var(--red)', margin: '0 0 14px' }}>{telegramErrorText(error, t)}</p>}
    {message && <p role="status" style={{ fontSize: 13, color: 'var(--green, #22c55e)', margin: '0 0 14px' }}>{message}</p>}
    {!destinations && !error && <p style={helpStyle}>{t('common.loading')}</p>}
    {destinations && <>
      {!destinations.length && !adding && <p style={{ ...helpStyle, margin: '0 0 14px' }}>{t('telegram.empty')}</p>}
      {destinations.length > 0 && <>
        <Field label={t('telegram.codeDestination')}>
          <select style={fieldStyle} value={codeId} onChange={e => choose('receivesCodes', codeId)(e.target.value)}>
            <option value="">{t('telegram.codeDestinationNone')}</option>
            {destinations.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </Field>
        <p style={{ ...helpStyle, margin: '-6px 0 18px' }}>{t('telegram.codeDestinationHelp')}</p>
        <Field label={t('telegram.junkDestination')}>
          <select style={fieldStyle} value={junkId} onChange={e => choose('receivesJunk', junkId)(e.target.value)}>
            <option value="">{t('telegram.junkDestinationNone')}</option>
            {destinations.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </Field>
        <p style={{ ...helpStyle, margin: '-6px 0 18px' }}>{t('telegram.junkDestinationHelp')}</p>
      </>}
      {destinations.map(d => <DestinationEditor key={d.id} destination={d} onSaved={saved} onRemoved={removed} />)}
      {adding
        ? <DestinationEditor destination={NEW_DESTINATION} bots={destinations.filter(d => d.tokenConfigured)} onSaved={saved} onRemoved={removed} onCancel={() => setAdding(false)} />
        : <ActionButton disabled={destinations.length >= 20} onClick={() => { setAdding(true); setMessage(''); }}>+ {t('telegram.add')}</ActionButton>}
    </>}
  </section>;
}
