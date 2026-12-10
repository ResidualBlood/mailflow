const AI_LANGUAGE_NAMES = {
  en: 'English',
  ru: 'Russian',
  de: 'German',
  es: 'Spanish',
  fr: 'French',
  it: 'Italian',
  zhCN: 'Simplified Chinese',
  pl: 'Polish',
  cs: 'Czech',
  ptBR: 'Brazilian Portuguese',
  ko: 'Korean',
};

export function aiLanguageInstruction(language) {
  const name = Object.hasOwn(AI_LANGUAGE_NAMES, language)
    ? AI_LANGUAGE_NAMES[language]
    : 'the user interface language';
  return `Always respond in ${name}, unless the user explicitly asks for another language. For email drafting and rewriting, preserve the original email language when it differs from ${name}.`;
}
