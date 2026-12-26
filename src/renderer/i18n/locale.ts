import { isSupportedLanguage, type SupportedLanguage } from '../../shared/languages';
export function uiLocale(): SupportedLanguage {
  const language = typeof document === 'undefined' ? 'es' : document.documentElement.lang;
  return isSupportedLanguage(language) ? language : 'es';
}
