import { useEffect, useState, type FormEvent } from 'react';

type AuthUser = { id: string; email: string; displayName: string; role: string };
type Lead = {
  id: string; companyName: string; source: string; status: string;
  ownerUserId: string; needSummary: string | null; createdAt: string; version: number;
};

function errorMessage(data: unknown, fallback: string) {
  if (data && typeof data === 'object' && 'error' in data) {
    const error = (data as { error?: { message?: string } }).error;
    if (typeof error?.message === 'string') return error.message;
  }
  return fallback;
}

export function LoginPanel({ locale, onLogin }: {
  locale: 'en' | 'ar';
  onLogin: (email: string, password: string) => Promise<void>;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const ar = locale === 'ar';

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError('');
    try {
      await onLogin(email, password);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : (ar ? 'تعذر تسجيل الدخول.' : 'Unable to sign in.'));
    } finally {
      setSubmitting(false);
    }
  }

  return <section className="panel crm-login-panel">
    <div className="panel-heading"><div>
      <h2>{ar ? 'تسجيل الدخول إلى الوكالة' : 'Sign in to your agency'}</h2>
      <p>{ar ? 'الوصول إلى بيانات CRM محمي بمصادقة محلية.' : 'CRM data access is protected by local authentication.'}</p>
    </div></div>
    <form className="intake-form crm-login-form" onSubmit={submit}>
      <label>{ar ? 'البريد الإلكتروني' : 'Email'}<input type="email" autoComplete="username" required maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} /></label>
      <label>{ar ? 'كلمة المرور' : 'Password'}<input type="password" autoComplete="current-password" required maxLength={128} value={password} onChange={(event) => setPassword(event.target.value)} /></label>
      <div className="intake-footer"><span>{ar ? 'الوصول المحلي فقط' : 'Local access only'}</span><button className="button primary" type="submit" disabled={submitting}>{submitting ? (ar ? 'جارٍ التحقق…' : 'Checking…') : (ar ? 'دخول' : 'Sign in')}</button></div>
    </form>
    {error && <div className="notice error-notice" role="alert">{error}</div>}
    <p className="crm-setup-hint">{ar
      ? 'لتهيئة أول مالك: اضبط MAJLIS_SECURITY_ANCHOR_PATH على وحدة تخزين منفصلة وMAJLIS_SECURITY_ANCHOR_KEY كمفتاح base64url سري، ثم شغّل npm run owner:bootstrap من طرفية محلية تفاعلية.'
      : 'First-owner setup: configure MAJLIS_SECURITY_ANCHOR_PATH on a separate volume and MAJLIS_SECURITY_ANCHOR_KEY as a secret base64url key, then run npm run owner:bootstrap from an interactive local terminal.'}</p>
  </section>;
}

export function LeadWorkspace({ user, csrfToken, locale, onLogout }: {
  user: AuthUser;
  csrfToken: string;
  locale: 'en' | 'ar';
  onLogout: () => Promise<void>;
}) {
  const [leads, setLeads] = useState<Lead[]>([]);
  const [companyName, setCompanyName] = useState('');
  const [source, setSource] = useState('referral');
  const [needSummary, setNeedSummary] = useState('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const ar = locale === 'ar';

  async function loadLeads() {
    setLoading(true);
    setError('');
    try {
      const response = await fetch('/api/crm/leads', { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, ar ? 'تعذر تحميل العملاء المحتملين.' : 'Unable to load leads.'));
      setLeads(data.data?.leads || []);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : (ar ? 'تعذر تحميل البيانات.' : 'Unable to load CRM data.'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void loadLeads(); }, []);

  async function signOut() {
    try {
      await onLogout();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : (ar ? 'تعذر إنهاء الجلسة.' : 'Unable to end the session.'));
    }
  }

  async function createLead(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch('/api/crm/leads', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
          'Idempotency-Key': crypto.randomUUID(),
        },
        body: JSON.stringify({ companyName, source, needSummary: needSummary.trim() || null }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, ar ? 'تعذر إنشاء العميل المحتمل.' : 'Unable to create lead.'));
      setCompanyName('');
      setNeedSummary('');
      setNotice(ar ? 'تم إنشاء العميل المحتمل.' : 'Lead created.');
      await loadLeads();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : (ar ? 'تعذر إنشاء السجل.' : 'Unable to create the record.'));
    } finally {
      setSubmitting(false);
    }
  }

  const statusLabel: Record<string, string> = ar
    ? { new: 'جديد', qualifying: 'قيد التأهيل', qualified: 'مؤهل', nurture: 'متابعة لاحقة', disqualified: 'غير مناسب', converted: 'تحول إلى عميل' }
    : { new: 'New', qualifying: 'Qualifying', qualified: 'Qualified', nurture: 'Nurture', disqualified: 'Disqualified', converted: 'Converted' };

  return <div className="dashboard crm-dashboard">
    <div className="welcome-row"><div>
      <div className="eyebrow">{ar ? 'إدارة العملاء' : 'CUSTOMER RELATIONSHIP MANAGEMENT'}</div>
      <h1>{ar ? 'العملاء المحتملون' : 'Leads'}</h1>
      <p>{ar ? 'استقبال العملاء المحتملين ومتابعة التأهيل والتحويل.' : 'Capture prospects and manage qualification through conversion.'}</p>
    </div><div className="crm-session"><span>{user.displayName} · {user.role.replaceAll('_',' ')}</span><button className="button outline" onClick={() => void signOut()}>{ar ? 'تسجيل الخروج' : 'Sign out'}</button></div></div>

    <section className="panel intake-panel">
      <div className="panel-heading"><div><h2>{ar ? 'إضافة عميل محتمل' : 'Create a lead'}</h2><p>{ar ? 'يُسند السجل تلقائياً إلى المستخدم الحالي.' : 'The lead is assigned to the authenticated user automatically.'}</p></div><span className="protected-pill">{ar ? 'محمي' : 'Protected'}</span></div>
      <form className="intake-form" onSubmit={createLead}>
        <label>{ar ? 'اسم الشركة' : 'Company name'}<input required minLength={1} maxLength={200} value={companyName} onChange={(event) => setCompanyName(event.target.value)} /></label>
        <label>{ar ? 'مصدر العميل' : 'Lead source'}<select value={source} onChange={(event) => setSource(event.target.value)}><option value="website">{ar ? 'الموقع الإلكتروني' : 'Website'}</option><option value="referral">{ar ? 'إحالة' : 'Referral'}</option><option value="social">{ar ? 'التواصل الاجتماعي' : 'Social'}</option><option value="event">{ar ? 'فعالية' : 'Event'}</option><option value="outbound">{ar ? 'تواصل مباشر' : 'Outbound'}</option><option value="other">{ar ? 'أخرى' : 'Other'}</option></select></label>
        <label className="crm-summary-field">{ar ? 'ملخص الاحتياج (اختياري)' : 'Need summary (optional)'}<textarea rows={3} maxLength={4000} value={needSummary} onChange={(event) => setNeedSummary(event.target.value)} /></label>
        <div className="intake-footer"><span>{ar ? 'يُسجل المنفذ من الجلسة الموثقة.' : 'Actor identity is derived from the authenticated session.'}</span><button className="button primary" type="submit" disabled={submitting}>{submitting ? (ar ? 'جارٍ الحفظ…' : 'Saving…') : (ar ? 'إنشاء العميل المحتمل' : 'Create lead')}</button></div>
      </form>
      {error && <div className="notice error-notice" role="alert">{error}</div>}
      {notice && <div className="notice" role="status">{notice}</div>}
    </section>

    <section className="panel reviews-panel">
      <div className="panel-heading"><div><h2>{ar ? 'سجل العملاء المحتملين' : 'Lead pipeline'}</h2><p>{ar ? 'تُطبق صلاحيات العرض على الخادم.' : 'Record visibility is enforced by the server.'}</p></div><span className="protected-pill">{leads.length}</span></div>
      {loading ? <div className="reviews-empty">{ar ? 'جارٍ التحميل…' : 'Loading…'}</div>
        : leads.length ? <div className="crm-lead-list">{leads.map((lead) => <article className="crm-lead-row" key={lead.id}>
          <div><strong>{lead.companyName}</strong><small>{lead.source} · {new Date(lead.createdAt).toLocaleString()}</small>{lead.needSummary && <p>{lead.needSummary}</p>}</div>
          <span className={`crm-status crm-status-${lead.status}`}>{statusLabel[lead.status] || lead.status}</span>
        </article>)}</div>
        : <div className="reviews-empty">{ar ? 'لا توجد سجلات بعد.' : 'No leads yet.'}</div>}
    </section>
  </div>;
}
