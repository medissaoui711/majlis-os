import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import en from '../i18n/en.json';
import ar from '../i18n/ar.json';
import { useRealtimeEvents } from '../hooks/useRealtimeEvents';
import { councils } from '../data/councils';

export type Locale = 'en' | 'ar';
export type Theme = 'light' | 'dark';
export type Council = 'marketing';
export type RealtimeEvent = { type: string; at: string; payload?: Record<string, unknown> };

type AppContextValue = {
  locale: Locale; theme: Theme; council: Council; events: RealtimeEvent[]; activeMember: string;
  setLocale: (locale: Locale) => void; setTheme: (theme: Theme) => void;
  setActiveMember: (member: string) => void;
  t: (key: keyof typeof en) => string;
};
const AppContext = createContext<AppContextValue | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState<Locale>(() => localStorage.getItem('majlis-locale') === 'ar' ? 'ar' : 'en');
  const [theme, setTheme] = useState<Theme>(() => localStorage.getItem('majlis-theme') === 'dark' ? 'dark' : 'light');
  const [activeMember, setActiveMember] = useState(councils.marketing.chief);
  const events = useRealtimeEvents();
  useEffect(() => { localStorage.setItem('majlis-locale', locale); document.documentElement.lang = locale; document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr'; }, [locale]);
  useEffect(() => { localStorage.setItem('majlis-theme', theme); document.documentElement.dataset.theme = theme; }, [theme]);
  const value = useMemo(() => ({
    locale, theme, council: 'marketing' as const, events, activeMember, setLocale, setTheme, setActiveMember,
    t: (key: keyof typeof en) => (locale === 'ar' ? ar : en)[key],
  }), [locale, theme, events, activeMember]);
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}
export function useAppContext() {
  const context = useContext(AppContext);
  if (!context) throw new Error('useAppContext must be used within AppProvider');
  return context;
}
