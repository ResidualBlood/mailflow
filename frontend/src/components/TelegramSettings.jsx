import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../utils/api.js';
import PasswordInput from './PasswordInput.jsx';
import { ActionButton, Check, Field, fieldStyle, helpStyle, sectionStyle } from './WebhookSettings.jsx';

const errorKeys = {
  'Invalid Telegram bot token': 'telegram.errors.token',
  'Invalid Telegram chat ID': 'telegram.errors.chatId',
  'Configure a bot token before enabling Telegram': 'telegram.errors.tokenRequired',
  'Configure a chat ID before enabling Telegram': 'telegram.errors.chatIdRequired',
  'Telegram notifications are disabled': 'telegram.errors.disabled',
};

export function telegramErrorText(error, t) {
  const message = typeof error === 'string' ? error : error?.message;
  if (/^Telegram (returned|request)/.test(message || '')) return t('telegram.errors.delivery', { detail: message });
  return t(Object.hasOwn(errorKeys, message) ? errorKeys[message] : 'webhooks.errors.request');
}

export default function TelegramSettings() {
  const { t } = useTranslation();
  const [config, setConfig] = useState(null);
  const [token, setToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const load = data => { setConfig(data); setChatId(data.chatId || ''); };
  useEffect(() => {
    let active = true;
    api.telegram.get().then(data => { if (active) load(data); }).catch(err => { if (active) setError(err); });
    return () => { active = false; };
  }, []);
  const changed = () => { setDirty(true); setMessage(''); };
  async function save() {
    setBusy(true); setError(''); setMessage('');
    try {
      const id = chatId.trim();
      await api.telegram.save({ enabled: config.enabled, ...(token ? { token: token.trim() } : {}), ...(id && id !== config.chatId ? { chatId: id } : {}) });
      setToken('');
      load(await api.telegram.get());
      setDirty(false); setMessage(t('telegram.saved'));
    } catch (err) { setError(err); }
    finally { setBusy(false); }
  }
  async function remove() {
    setBusy(true); setError(''); setMessage('');
    try {
      await api.telegram.remove();
      setToken(''); setDirty(false); setConfirmRemove(false);
      load({ enabled: false, tokenConfigured: false, chatId: '', failures: 0, lastError: null });
      setMessage(t('telegram.removed'));
    } catch (err) { setError(err); }
    finally { setBusy(false); }
  }
  async function test() {
    setBusy(true); setError(''); setMessage('');
    try { await api.telegram.test(); setMessage(t('webhooks.testSent')); }
    catch (err) { setError(err); }
    finally {
      try { load(await api.telegram.get()); } catch { /* Keep the delivery error visible. */ }
      setBusy(false);
    }
  }
  const configured = config && (config.tokenConfigured || config.chatId);
  return <section style={sectionStyle}>
    <h3 style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', margin: '0 0 4px' }}>{t('telegram.title')}</h3>
    <p style={{ fontSize: 13, color: 'var(--text-tertiary)', margin: '0 0 20px', lineHeight: 1.5 }}>{t('telegram.description')}</p>
    {error && <p role="alert" style={{ fontSize: 13, color: 'var(--red)', margin: '0 0 14px' }}>{telegramErrorText(error, t)}</p>}
    {message && <p role="status" style={{ fontSize: 13, color: 'var(--green, #22c55e)', margin: '0 0 14px' }}>{message}</p>}
    {!config && !error && <p style={helpStyle}>{t('common.loading')}</p>}
    {config && <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      {!config.enabled && config.failures >= 5 && <p role="alert" style={{ fontSize: 13, color: 'var(--red)' }}>{t('webhooks.disabled')}</p>}
      {config.lastError && <p role="status" style={helpStyle}>{telegramErrorText(config.lastError, t)}</p>}
      <Check label={t('telegram.enable')} checked={!!config.enabled} onChange={v => { setConfig(c => ({ ...c, enabled: v })); changed(); }} />
      {config.enabled && <>
        <Field label={t('telegram.token')}><PasswordInput autoComplete="new-password" maxLength={200} style={fieldStyle} value={token} placeholder={config.tokenConfigured ? t('webhooks.secretKept') : undefined} onChange={e => { setToken(e.target.value); changed(); }} /></Field>
        <Field label={t('telegram.chatId')}><input type="text" autoComplete="off" maxLength={40} style={fieldStyle} value={chatId} onChange={e => { setChatId(e.target.value); changed(); }} /></Field>
        <p style={{ ...helpStyle, margin: '0 0 14px' }}>{t('telegram.chatIdHelp')}</p>
      </>}
      {(config.enabled || dirty || configured) && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {(config.enabled || dirty) && <ActionButton primary disabled={busy || !dirty || (config.enabled && ((!token && !config.tokenConfigured) || !chatId.trim()))} onClick={save}>{busy ? t('common.saving') : t('common.save')}</ActionButton>}
        {config.enabled && <ActionButton disabled={busy || dirty || !config.tokenConfigured || !config.chatId} onClick={test}>{t('webhooks.test')}</ActionButton>}
        {configured && !confirmRemove && <div style={{ marginLeft: 'auto' }}><ActionButton danger disabled={busy} onClick={() => setConfirmRemove(true)}>{t('telegram.remove')}</ActionButton></div>}
      </div>}
      {configured && confirmRemove && <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
        <span style={{ ...helpStyle, flex: '1 1 200px' }}>{t('telegram.removeConfirm')}</span>
        <ActionButton danger disabled={busy} onClick={remove}>{t('common.delete')}</ActionButton>
        <ActionButton autoFocus disabled={busy} onClick={() => setConfirmRemove(false)}>{t('common.cancel')}</ActionButton>
      </div>}
    </fieldset>}
  </section>;
}
