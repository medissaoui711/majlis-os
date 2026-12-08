import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AppShell } from './components/AppShell';
import { ReviewerGateProvider, useReviewerGate, type RiskyActionType } from './components/ReviewerGate';
import { useAppContext } from './context/AppContext';
import { councils } from './data/councils';
import { LoginPanel, LeadWorkspace } from './components/CrmWorkspace';

type Review = {
  id: string;
  title: string;
  description: string;
  scope: string;
  council: 'marketing' | 'security';
  stack: string[];
  status: string;
  createdAt: string;
};

function MainViewOutlet() {
  const { events, activeMember, t } = useAppContext();
  const { requestApproval } = useReviewerGate();
  const [notice, setNotice] = useState('');
  const [reviews, setReviews] = useState<Review[]>([]);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [scope, setScope] = useState('');
  const [stack, setStack] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [intakeError, setIntakeError] = useState('');
  const idempotencyKey = useRef<string | null>(null);
  const current = councils.marketing;

  useEffect(() => {
    let active = true;
    fetch('/api/reviews', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Unable to load reviews.');
        return response.json();
      })
      .then((data: { reviews?: Review[] }) => { if (active) setReviews((previous) => { const known = new Set(previous.map((review) => review.id)); return [...previous, ...(data.reviews || []).filter((review) => !known.has(review.id))]; }); })
      .catch(() => { if (active) setIntakeError(t('reviewsLoadError')); });
    return () => { active = false; };
  }, [t]);

  async function submitReview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setIntakeError('');
    idempotencyKey.current ||= crypto.randomUUID();
    try {
      const response = await fetch('/api/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title, description, scope, council: 'marketing',
          stack: stack.split(',').map((item) => item.trim()).filter(Boolean),
          idempotencyKey: idempotencyKey.current,
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        const firstError = data.fields ? Object.values(data.fields)[0] : data.error;
        throw new Error(typeof firstError === 'string' ? firstError : t('intakeFailed'));
      }
      const review = data.review as Review;
      setReviews((previous) => [review, ...previous.filter((item) => item.id !== review.id)]);
      setTitle('');
      setDescription('');
      setScope('');
      setStack('');
      idempotencyKey.current = null;
      setNotice(data.duplicate ? t('duplicateReview') : t('intakeCreated'));
    } catch (error) {
      setIntakeError(error instanceof Error ? error.message : t('intakeFailed'));
    } finally {
      setSubmitting(false);
    }
  }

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
    <div className="welcome-row"><div><div className="eyebrow">{t('workspaceOverview')}</div><h1>{t('marketingCouncil')}</h1><p>{t('marketingSubtitle')}</p></div></div>
    <section className="selected-member-card" aria-live="polite"><span>{t('activeTeamMember')}</span><strong>{activeMember}</strong><small>{t('seat')} {current.members.indexOf(activeMember) + 1} {t('of')} {current.members.length}</small></section>

    <section className="panel intake-panel" aria-labelledby="intake-title">
      <div className="panel-heading"><div><h2 id="intake-title">{t('newReview')}</h2><p>{t('intakeDescription')}</p></div><span className="protected-pill">{t('storageLabel')}</span></div>
      <form className="intake-form" onSubmit={submitReview}>
        <label>{t('reviewTitle')}<input required minLength={3} maxLength={120} value={title} onChange={(event) => setTitle(event.target.value)} placeholder={t('reviewTitlePlaceholder')} /></label>
        <label>{t('reviewDescription')}<textarea required minLength={10} maxLength={2000} rows={3} value={description} onChange={(event) => setDescription(event.target.value)} placeholder={t('reviewDescriptionPlaceholder')} /></label>
        <label>{t('reviewScope')}<textarea required minLength={10} maxLength={2000} rows={3} value={scope} onChange={(event) => setScope(event.target.value)} placeholder={t('reviewScopePlaceholder')} /></label>
        <label>{t('technologiesOptional')}<input value={stack} onChange={(event) => setStack(event.target.value)} placeholder={t('technologiesPlaceholder')} /></label>
        <div className="intake-footer"><span>{t('marketingCouncil')} · {t('selectedTeam')}</span><button className="button primary" type="submit" disabled={submitting}>{submitting ? t('submitting') : t('createReview')}</button></div>
      </form>
      {intakeError && <div className="notice error-notice" role="alert">{intakeError}</div>}
      {notice && <div className="notice" role="status">{notice}</div>}
    </section>

    <section className="panel reviews-panel"><div className="panel-heading"><div><h2>{t('recentReviews')}</h2><p>{t('storageNote')}</p></div><span className="protected-pill">{reviews.length}</span></div>
      {reviews.length ? <div className="review-list">{reviews.map((review) => <article className="review-item" key={review.id}><div className="review-item-heading"><strong>{review.title}</strong><span className="review-status">{t('intakeStatus')}</span></div><p>{review.description}</p><small>{review.council === 'security' ? t('archivedSecurityReview') : t('marketingCouncil')} · {new Date(review.createdAt).toLocaleString()}</small></article>)}</div> : <div className="reviews-empty">{t('noReviews')}</div>}
    </section>

    <section className="summary-grid"><article className="summary-card"><div className="summary-top"><span className="card-icon purple">◈</span><span className="card-label">{t('teamSize')}</span></div><strong>{current.members.length}<small> {t('specialists')}</small></strong><p>{current.chief} · {t('chiefIsMember')}</p></article><article className="summary-card"><div className="summary-top"><span className="card-icon green">✓</span><span className="card-label">{t('governance')}</span></div><strong>{t('chiefDecision')}</strong><p>{t('governanceDescription')}</p></article><article className="summary-card"><div className="summary-top"><span className="card-icon amber">◷</span><span className="card-label">{t('reviewGate')}</span></div><strong>{t('humanApproval')}</strong><p>{t('gateDescription')}</p></article></section>
    <div className="content-grid"><section className="panel"><div className="panel-heading"><div><h2>{t('riskyActions')}</h2><p>{t('riskyActionsHint')}</p></div><span className="protected-pill">▣ {t('protected')}</span></div><div className="action-list">{samples.map((item) => <div className="action-row" key={item.type}><span className="action-icon">{item.icon}</span><div className="action-copy"><b>{item.title}</b><span>{item.detail}</span></div><button className="button small-button" onClick={() => void askForReview(item)}>{t('requestReview')} <span>→</span></button></div>)}</div></section>
    <section className="panel activity-panel"><div className="panel-heading"><div><h2>{t('activity')}</h2><p>{t('realtimeActivity')}</p></div><span className="pulse"><i/></span></div>{events.length ? <div className="activity-list">{events.slice(0, 4).map((event, i) => <div className="activity-row" key={event.at + i}><span className="timeline-dot"/><div><b>{event.type.replaceAll('.', ' ')}</b><small>{new Date(event.at).toLocaleTimeString()}</small></div></div>)}</div> : <div className="empty-activity"><div className="empty-orbit">◌</div><b>{t('readyForActivity')}</b><span>{t('activityHint')}</span></div>}<div className="phase-note"><span>✦</span><div><b>{t('phaseOne')}</b><span>{t('phaseOneNote')}</span></div></div></section></div>
    <div className="footnote"><span>◈</span>{t('finalDecisionNote')}</div>
  </div>;
}
type AuthUser = { id: string; email: string; displayName: string; role: string };

function readCsrfCookie() {
  const cookie = document.cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith('majlis_csrf_local='));
  return cookie ? decodeURIComponent(cookie.slice('majlis_csrf_local='.length)) : '';
}

function ProductView() {
  const { locale } = useAppContext();
  const [section, setSection] = useState<'overview' | 'crm'>('overview');
  const [authUser, setAuthUser] = useState<AuthUser | null>(null);
  const [csrfToken, setCsrfToken] = useState('');
  const [authChecking, setAuthChecking] = useState(true);

  useEffect(() => {
    let active = true;
    fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) return null;
        return response.json();
      })
      .then((data) => {
        if (!active) return;
        if (data?.user) {
          setAuthUser(data.user);
          setCsrfToken(readCsrfCookie());
        }
      })
      .catch(() => undefined)
      .finally(() => { if (active) setAuthChecking(false); });
    return () => { active = false; };
  }, []);

  async function login(email: string, password: string) {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const data = await response.json();
    if (!response.ok) {
      const message = data?.error?.message || (locale === 'ar' ? 'تعذر تسجيل الدخول.' : 'Unable to sign in.');
      throw new Error(message);
    }
    setAuthUser(data.user);
    setCsrfToken(data.csrfToken);
  }

  async function logout() {
    const response = await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-CSRF-Token': csrfToken },
    });
    if (!response.ok) throw new Error(locale === 'ar' ? 'تعذر إنهاء الجلسة.' : 'Unable to end the session.');
    setAuthUser(null);
    setCsrfToken('');
  }

  return <ReviewerGateProvider><AppShell>
    <nav className="product-nav" aria-label={locale === 'ar' ? 'التنقل الرئيسي' : 'Primary navigation'}>
      <button className={section === 'overview' ? 'product-nav-item active' : 'product-nav-item'} onClick={() => setSection('overview')}>{locale === 'ar' ? 'نظرة عامة' : 'Overview'}</button>
      <button className={section === 'crm' ? 'product-nav-item active' : 'product-nav-item'} onClick={() => setSection('crm')}>CRM</button>
    </nav>
    {section === 'overview' ? <MainViewOutlet />
      : authChecking ? <div className="panel crm-loading">{locale === 'ar' ? 'جارٍ التحقق من الجلسة…' : 'Checking session…'}</div>
      : authUser
        ? <LeadWorkspace user={authUser} csrfToken={csrfToken || readCsrfCookie()} locale={locale} onLogout={logout} />
        : <LoginPanel locale={locale} onLogin={login} />}
  </AppShell></ReviewerGateProvider>;
}

export default function App() {
  return <ProductView />;
}
