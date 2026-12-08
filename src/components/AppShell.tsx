import type { ReactNode } from 'react';
import { useAppContext } from '../context/AppContext';
import { councils } from '../data/councils';

export function AppShell({ children }: { children: ReactNode }) {
  const { council, setCouncil, activeMember, setActiveMember, locale, setLocale, theme, setTheme, events, t } = useAppContext();
  const selected = councils[council];
  return <div className="app-shell">
    <aside className="sidebar">
      <header className="brand"><div className="brand-mark">م</div><div><strong>Majlis</strong><span>COUNCIL OS</span></div><button className="icon-button" aria-label="Open workspace menu">⌄</button></header>
      <div className="workspace-switch"><span className="online-dot"/>{t('personalWorkspace')}<span className="chevron">⌄</span></div>
      <div className="council-switcher"><button className={council === 'marketing' ? 'council-tab active marketing' : 'council-tab'} onClick={() => setCouncil('marketing')}><span>✳</span> {t('marketingTab')} <i>8</i></button><button className={council === 'security' ? 'council-tab active security' : 'council-tab'} onClick={() => setCouncil('security')}><span>⬡</span> {t('securityTab')} <i>12</i></button></div>
      <div className="section-heading"><span>{t('councilMembers')}</span><span>•••</span></div>
      <nav className="member-list" aria-label={t('councilMembers')}>{selected.members.map((name, index) => {
        const isActive = activeMember === name;
        return <button className={isActive ? 'member selected' : 'member'} key={name} aria-label={`${name}, ${t('seat')} ${index + 1} ${t('of')} ${selected.members.length}`} aria-pressed={isActive} onClick={() => setActiveMember(name)}><span className={index === 0 ? 'avatar chief' : 'avatar'}>{name.slice(0, 1)}</span><span>{name}</span>{index === 0 && <span className="chief-badge">{t('chief')}</span>}</button>;
      })}</nav>
      <footer className="sidebar-footer"><div className="connection"><span className="online-dot"/> {events.length ? t('live') : t('connecting')} <span className="event-count">{events.length} {t('events')}</span></div><div className="user-profile"><div className="avatar user">M</div><div className="user-label"><b>Workspace owner</b><span>Administrator</span></div><button className="icon-button" aria-label="More profile options">•••</button></div></footer>
    </aside>
    <div className="right-frame">
      <header className="topbar"><div className="breadcrumbs"><span>{t('workspace')}</span><b>/</b><strong>{selected.council === 'security' ? t('securityCouncil') : t('marketingCouncil')}</strong></div><div className="top-actions"><span className="live-chip"><i/> {t('liveUpdates')}</span><button className="icon-button" aria-label={t('notifications')}>♧</button><button className="button outline" onClick={() => setLocale(locale === 'en' ? 'ar' : 'en')}>{locale === 'en' ? 'عربي' : 'English'}</button><button className="icon-button theme-button" aria-label={t('toggleTheme')} onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}>{theme === 'light' ? '☾' : '☼'}</button><div className="avatar user small">M</div></div></header>
      <main className="main-view-outlet">{children}</main>
    </div>
  </div>;
}
