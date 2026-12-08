import { useState } from 'react';
import { AppShell } from './components/AppShell';
import { ReviewerGateProvider, useReviewerGate, type RiskyActionType } from './components/ReviewerGate';
import { useAppContext } from './context/AppContext';
import { councils } from './data/councils';

function MainViewOutlet() {
  const { council, events, activeMember, t } = useAppContext();
  const { requestApproval } = useReviewerGate();
  const [notice, setNotice] = useState('');
  const current = councils[council];
  const security = council === 'security';
  const samples: { type: RiskyActionType; title: string; detail: string; icon: string }[] = [
    { type: 'download', title: t('downloadReport'), detail: t('downloadDetails'), icon: '↓' },
    { type: 'purchase', title: t('purchaseService'), detail: t('purchaseDetails'), icon: '$' },
    { type: 'external-send', title: t('sendExternally'), detail: t('sendDetails'), icon: '↗' },
    { type: 'cli-execution', title: t('runCli'), detail: t('cliDetails'), icon: '>_' },
  ];
  async function askForReview(item: typeof samples[number]) {
    setNotice('');
    const approved = await requestApproval({ type: item.type, title: item.title, details: item.detail });
    setNotice(approved ? t('approvedNotice') : t('discardedNotice'));
  }
  return <div className="dashboard">
      <div className="welcome-row"><div><div className="eyebrow">{t('workspaceOverview')}</div><h1>{security ? t('securityCouncil') : t('marketingCouncil')}</h1><p>{security ? t('securitySubtitle') : t('marketingSubtitle')}</p></div><button className="button primary" onClick={() => { void fetch('/api/review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project: security ? 'Security Council intake' : 'Marketing Council intake', stack: [] }) }).then(() => setNotice(t('intakeStarted'))); }}>＋ {t('newReview')}</button></div>
    <section className="selected-member-card" aria-live="polite"><span>{t('activeCouncilMember')}</span><strong>{activeMember}</strong><small>{t('seat')} {current.members.indexOf(activeMember) + 1} {t('of')} {current.members.length}</small></section>
    <section className="summary-grid"><article className="summary-card"><div className="summary-top"><span className="card-icon purple">◈</span><span className="card-label">{t('councilSize')}</span></div><strong>{current.members.length}<small> {t('specialists')}</small></strong><p>{current.chief} · {t('chiefIsMember')}</p></article><article className="summary-card"><div className="summary-top"><span className="card-icon green">✓</span><span className="card-label">{t('governance')}</span></div><strong>{t('chiefDecision')}</strong><p>{t('governanceDescription')}</p></article><article className="summary-card"><div className="summary-top"><span className="card-icon amber">◷</span><span className="card-label">{t('reviewGate')}</span></div><strong>{t('humanApproval')}</strong><p>{t('gateDescription')}</p></article></section>
    <div className="content-grid"><section className="panel"><div className="panel-heading"><div><h2>{t('riskyActions')}</h2><p>{t('riskyActionsHint')}</p></div><span className="protected-pill">▣ {t('protected')}</span></div><div className="action-list">{samples.map((item) => <div className="action-row" key={item.type}><span className="action-icon">{item.icon}</span><div className="action-copy"><b>{item.title}</b><span>{item.detail}</span></div><button className="button small-button" onClick={() => void askForReview(item)}>{t('requestReview')} <span>→</span></button></div>)}</div>{notice && <div className="notice" role="status">{notice}</div>}</section>
    <section className="panel activity-panel"><div className="panel-heading"><div><h2>{t('activity')}</h2><p>{t('realtimeActivity')}</p></div><span className="pulse"><i/></span></div>{events.length ? <div className="activity-list">{events.slice(0, 4).map((event, i) => <div className="activity-row" key={event.at + i}><span className="timeline-dot"/><div><b>{event.type.replaceAll('.', ' ')}</b><small>{new Date(event.at).toLocaleTimeString()}</small></div></div>)}</div> : <div className="empty-activity"><div className="empty-orbit">◌</div><b>{t('readyForActivity')}</b><span>{t('activityHint')}</span></div>}<div className="phase-note"><span>✦</span><div><b>{t('phaseOne')}</b><span>{t('phaseOneNote')}</span></div></div></section></div>
    <div className="footnote"><span>◈</span>{t('finalDecisionNote')}</div>
  </div>;
}
export default function App() {
  return <ReviewerGateProvider><AppShell><MainViewOutlet /></AppShell></ReviewerGateProvider>;
}
