import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../utils/api.js';

const AI_MODES = [
  { value: 'global', labelKey: 'admin.rules.notifyAiGlobal' },
  { value: 'on', labelKey: 'admin.rules.notifyAiOn' },
  { value: 'off', labelKey: 'admin.rules.notifyAiOff' },
];

export function setNotifyOption(action, key, value) {
  const next = { ...action };
  if (value === '' || (key === 'ai' && value === 'global')) delete next[key];
  else next[key] = value;
  return next;
}

export default function RuleNotifyOptions({ action, aiActions, inputStyle, onChange }) {
  const { t } = useTranslation();
  const [destinations, setDestinations] = useState([]);
  useEffect(() => {
    let active = true;
    api.telegram.get().then(data => { if (active) setDestinations(data.destinations || []); }).catch(() => {});
    return () => { active = false; };
  }, []);
  const actions = Array.isArray(aiActions) ? aiActions : [];
  const set = (key, value) => onChange(setNotifyOption(action, key, value));
  const destinationMissing = action.destinationId && destinations.length > 0 && !destinations.some(d => d.id === action.destinationId);
  const aiActionMissing = action.aiActionId && Array.isArray(aiActions) && !actions.some(a => a.id === action.aiActionId);
  const ai = action.ai || 'global';
  const row = { display: 'grid', gridTemplateColumns: 'minmax(110px, auto) 1fr', alignItems: 'center', gap: '6px 10px', marginTop: 6 };
  const label = { fontSize: 12, color: 'var(--text-secondary)' };
  return (
    <div style={{ ...row, marginLeft: 22 }}>
      <label htmlFor="rule-notify-destination" style={label}>{t('admin.rules.notifyDestination')}</label>
      <select id="rule-notify-destination" style={inputStyle} value={action.destinationId || ''} onChange={e => set('destinationId', e.target.value)}>
        <option value="">{t('admin.rules.notifyDestinationDefault')}</option>
        {destinations.filter(d => !d.isDefault).map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
        {destinationMissing && <option value={action.destinationId}>{t('admin.rules.notifyDestinationMissing')}</option>}
      </select>
      <label htmlFor="rule-notify-ai" style={label}>{t('admin.rules.notifyAi')}</label>
      <select id="rule-notify-ai" style={inputStyle} value={ai} onChange={e => set('ai', e.target.value)}>
        {AI_MODES.map(mode => <option key={mode.value} value={mode.value}>{t(mode.labelKey)}</option>)}
      </select>
      <label htmlFor="rule-notify-ai-action" style={label}>{t('admin.rules.notifyAiAction')}</label>
      <select id="rule-notify-ai-action" style={inputStyle} disabled={ai === 'off'} value={action.aiActionId || ''} onChange={e => set('aiActionId', e.target.value)}>
        <option value="">{t('admin.rules.notifyAiActionNone')}</option>
        {actions.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
        {aiActionMissing && <option value={action.aiActionId}>{t('admin.rules.notifyAiActionMissing')}</option>}
      </select>
      <label htmlFor="rule-notify-label" style={label}>{t('admin.rules.notifyLabel')}</label>
      <input id="rule-notify-label" type="text" autoComplete="off" maxLength={60} style={inputStyle} value={action.label || ''}
        placeholder={t('admin.rules.notifyLabelPlaceholder')} onChange={e => set('label', e.target.value.replace(/[\r\n]/g, ''))} />
    </div>
  );
}
