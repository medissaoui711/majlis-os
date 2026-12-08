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

type ClientAccessGrant = { id: string; userId: string; scope: string; status: string; startsAt: string | null; expiresAt: string | null; reason?: string };
type Client = { id: string; name: string; websiteHost: string | null; status: string; activeContactCount: number };
const LEAD_TRANSITIONS: Record<string, string[]> = {
  new: ['qualifying','nurture','disqualified'],
  qualifying: ['qualified','nurture','disqualified'],
  qualified: ['nurture'],
  nurture: ['qualifying','disqualified'],
  disqualified: [],
  converted: [],
};
type LeadDetail = Lead & {
  contacts: Contact[];
  qualificationOutcome?: string | null;
  disqualificationReason?: string | null;
  nextFollowUpAt?: string | null;
  convertedClientId?: string | null;
};
type Contact = { id: string; firstName: string; lastName: string; email: string | null; phone: string | null; jobTitle: string | null; isPrimary?: boolean; isBillingContact?: boolean; relationshipId?: string };

function ClientWorkspace({ csrfToken, locale, role }: { csrfToken: string; locale: 'en' | 'ar'; role: string }) {
  const [clients, setClients] = useState<Client[]>([]);
  const [selected, setSelected] = useState<{ id: string; name: string; contacts: Contact[] } | null>(null);
  const [selectedContactId, setSelectedContactId] = useState('');
  const [name, setName] = useState('');
  const [website, setWebsite] = useState('');
  const [contactId, setContactId] = useState('');
  const [relationshipTitle, setRelationshipTitle] = useState('');
  const [isPrimary, setIsPrimary] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [grants, setGrants] = useState<ClientAccessGrant[]>([]);
  const [grantUserId, setGrantUserId] = useState('');
  const [grantScope, setGrantScope] = useState('client.read');
  const [grantReason, setGrantReason] = useState('');
  const [grantExpiresAt, setGrantExpiresAt] = useState('');
  const [workspaceMembers, setWorkspaceMembers] = useState<{ id: string; email: string; displayName: string; role: string; status: string }[]>([]);
  const ar = locale === 'ar';
  const owner = role === 'agency_owner';

  async function load() {
    setLoading(true);
    try {
      const response = await fetch('/api/crm/clients', { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to load clients.'));
      setClients(data.data?.clients || []);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to load clients.');
    } finally { setLoading(false); }
  }
  async function loadWorkspaceMembers() {
    try {
      const response = await fetch('/api/crm/workspace/members', { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to load workspace members.'));
      setWorkspaceMembers(data.data?.members || []);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to load workspace members.'); }
  }
  useEffect(() => { void load(); if (owner) void loadWorkspaceMembers(); }, []);

  async function selectClient(client: Client) {
    setError('');
    try {
      const response = await fetch(`/api/crm/clients/${client.id}`, { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to load client details.'));
      setSelected(data.data.client);
      setSelectedContactId('');
      if (owner) {
        const grantResponse = await fetch(`/api/crm/clients/${client.id}/access-grants`, { credentials: 'same-origin', cache: 'no-store' });
        const grantData = await grantResponse.json();
        if (!grantResponse.ok) throw new Error(errorMessage(grantData, 'Unable to load client access grants.'));
        setGrants(grantData.data?.grants || []);
      } else setGrants([]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to load client details.');
    }
  }

  async function createClient(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(''); setNotice('');
    try {
      const response = await fetch('/api/crm/clients', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ name, website: website.trim() || null }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to create client.'));
      setName(''); setWebsite(''); setNotice(ar ? 'تم إنشاء العميل.' : 'Client created.');
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to create client.'); }
  }

  async function createGrant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    setError(''); setNotice('');
    try {
      const response = await fetch(`/api/crm/clients/${selected.id}/access-grants`, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({
          userId: grantUserId, scopes: [grantScope], reason: grantReason,
          expiresAt: grantExpiresAt ? new Date(grantExpiresAt).toISOString() : null,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to grant client access.'));
      setGrantUserId(''); setGrantReason(''); setGrantExpiresAt('');
      setNotice(ar ? 'تم منح صلاحية العميل.' : 'Client access granted.');
      const refreshed = await fetch(`/api/crm/clients/${selected.id}/access-grants`, { credentials: 'same-origin', cache: 'no-store' });
      const refreshedData = await refreshed.json();
      if (!refreshed.ok) throw new Error(errorMessage(refreshedData, 'Unable to refresh grants.'));
      setGrants(refreshedData.data?.grants || []);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to grant client access.'); }
  }

  async function revokeGrant(grant: ClientAccessGrant) {
    if (!selected) return;
    setError(''); setNotice('');
    try {
      const response = await fetch(`/api/crm/clients/${selected.id}/access-grants/${grant.id}`, {
        method: 'DELETE', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ reason: 'Revoked by Agency Owner from the CRM workspace.' }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to revoke client access.'));
      setGrants((current) => current.map((item) => item.id === grant.id ? { ...item, status: 'revoked' } : item));
      setNotice(ar ? 'تم إلغاء الصلاحية.' : 'Client access revoked.');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to revoke client access.'); }
  }

  async function linkContact(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    setError(''); setNotice('');
    try {
      const response = await fetch(`/api/crm/clients/${selected.id}/contacts`, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ contactId, relationshipTitle: relationshipTitle || null, isPrimary }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to link contact.'));
      setContactId(''); setRelationshipTitle(''); setIsPrimary(false);
      setNotice(ar ? 'تم ربط جهة الاتصال.' : 'Contact linked.');
      await selectClient({ id: selected.id, name: selected.name, status: 'active', websiteHost: null, activeContactCount: 0 });
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to link contact.'); }
  }

  return <section className="panel crm-entity-panel">
    <div className="panel-heading"><div><h2>{ar ? 'العملاء' : 'Clients'}</h2><p>{ar ? 'سجلات العملاء وعلاقات جهات الاتصال.' : 'Client records and contact relationships.'}</p></div><span className="protected-pill">{clients.length}</span></div>
    {owner && <form className="intake-form crm-compact-form" onSubmit={createClient}>
      <label>{ar ? 'اسم العميل' : 'Client name'}<input required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label>{ar ? 'الموقع الإلكتروني' : 'Website'}<input type="url" maxLength={2048} value={website} onChange={(event) => setWebsite(event.target.value)} placeholder="https://" /></label>
      <div className="intake-footer"><span>{ar ? 'إنشاء عميل جديد' : 'Create a new client'}</span><button className="button primary" type="submit">{ar ? 'إضافة عميل' : 'Add client'}</button></div>
    </form>}
    {loading ? <div className="reviews-empty">{ar ? 'جارٍ التحميل…' : 'Loading…'}</div> : <div className="crm-entity-list">
      {clients.map((client) => <button key={client.id} className={selected?.id === client.id ? 'crm-entity-item selected' : 'crm-entity-item'} onClick={() => void selectClient(client)}>
        <span><strong>{client.name}</strong><small>{client.websiteHost || (ar ? 'لا يوجد موقع' : 'No website')} · {client.activeContactCount} {ar ? 'جهة اتصال' : 'contacts'}</small></span><span>›</span>
      </button>)}
      {!clients.length && <div className="reviews-empty">{ar ? 'لا توجد سجلات عملاء.' : 'No clients available.'}</div>}
    </div>}
    {selected && <div className="crm-client-detail">
      <h3>{selected.name}</h3>
      <p>{ar ? 'جهات الاتصال المرتبطة' : 'Linked contacts'}</p>
      {selected.contacts.map((contact) => <div key={contact.id}>
        <div className="crm-contact-row">
          <span><strong>{contact.firstName} {contact.lastName}</strong><small>{contact.email || contact.phone || ''}</small></span>
          <span className="crm-contact-actions">{contact.isPrimary && <span className="protected-pill">{ar ? 'رئيسي' : 'Primary'}</span>}<button className="button outline" type="button" onClick={() => setSelectedContactId(selectedContactId === contact.id ? '' : contact.id)}>{ar ? 'الأنشطة' : 'Activities'}</button></span>
        </div>
        {selectedContactId === contact.id && <ActivityPanel parent={{ type: 'contact', id: contact.id, clientId: selected.id }} csrfToken={csrfToken} locale={locale} />}
      </div>)}
      {selected.contacts.length === 0 && <small>{ar ? 'لا توجد جهات اتصال مرتبطة.' : 'No linked contacts.'}</small>}
      {owner && <div className="crm-client-detail">
        <h3>{ar ? 'صلاحيات الوصول إلى العميل' : 'Client access grants'}</h3>
        <form className="intake-form crm-compact-form" onSubmit={createGrant}>
          <label>{ar ? 'عضو الفريق' : 'Team member'}<select required value={grantUserId} onChange={(event) => setGrantUserId(event.target.value)}>
            <option value="">{ar ? 'اختر عضواً' : 'Select a member'}</option>
            {workspaceMembers.filter((member) => member.status === 'active' && member.role !== 'agency_owner').map((member) => <option key={member.id} value={member.id}>{member.displayName} · {member.email} · {member.role}</option>)}
          </select></label>
          <label>{ar ? 'نطاق الصلاحية' : 'Permission scope'}<select value={grantScope} onChange={(event) => setGrantScope(event.target.value)}>
            {['client.read','client.update_profile','contact.read','contact.link','activity.read','activity.create','activity.update_own','opportunity.read'].map((scope) => <option key={scope} value={scope}>{scope}</option>)}
          </select></label>
          <label>{ar ? 'انتهاء الصلاحية (اختياري)' : 'Expiry (optional)'}<input type="datetime-local" value={grantExpiresAt} onChange={(event) => setGrantExpiresAt(event.target.value)} /></label>
          <label>{ar ? 'سبب المنح' : 'Grant reason'}<input required maxLength={1000} value={grantReason} onChange={(event) => setGrantReason(event.target.value)} /></label>
          <div className="intake-footer"><span>{ar ? 'المالك فقط يمنح أو يلغي الصلاحيات' : 'Only the Agency Owner may grant or revoke'}</span><button className="button outline" type="submit">{ar ? 'منح الصلاحية' : 'Grant access'}</button></div>
        </form>
        {grants.map((grant) => <div className="crm-contact-row" key={grant.id}>
          <span><strong>{grant.scope}</strong><small>{grant.userId} · {grant.status}{grant.expiresAt ? ` · ${new Date(grant.expiresAt).toLocaleString()}` : ''}</small></span>
          {grant.status === 'active' && <button className="button outline" type="button" onClick={() => void revokeGrant(grant)}>{ar ? 'إلغاء' : 'Revoke'}</button>}
        </div>)}
      </div>}
      <ActivityPanel parent={{ type: 'client', id: selected.id }} csrfToken={csrfToken} locale={locale} />
      <form className="intake-form crm-compact-form" onSubmit={linkContact}>
        <label>{ar ? 'معرّف جهة الاتصال' : 'Contact ID'}<input required value={contactId} onChange={(event) => setContactId(event.target.value)} /></label>
        <label>{ar ? 'المسمى في العلاقة' : 'Relationship title'}<input maxLength={120} value={relationshipTitle} onChange={(event) => setRelationshipTitle(event.target.value)} /></label>
        <label className="crm-checkbox-label"><input type="checkbox" checked={isPrimary} onChange={(event) => setIsPrimary(event.target.checked)} />{ar ? 'جهة الاتصال الرئيسية' : 'Primary contact'}</label>
        <div className="intake-footer"><span>{ar ? 'يتطلب صلاحية contact.link' : 'Requires contact.link scope'}</span><button className="button outline" type="submit">{ar ? 'ربط جهة الاتصال' : 'Link contact'}</button></div>
      </form>
    </div>}
    {error && <div className="notice error-notice" role="alert">{error}</div>}
    {notice && <div className="notice" role="status">{notice}</div>}
  </section>;
}

function ContactWorkspace({ csrfToken, locale, role }: { csrfToken: string; locale: 'en' | 'ar'; role: string }) {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [search, setSearch] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [jobTitle, setJobTitle] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const ar = locale === 'ar';
  const owner = role === 'agency_owner';

  async function load() {
    setLoading(true);
    try {
      const response = await fetch(`/api/crm/contacts?q=${encodeURIComponent(search)}`, { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to load contacts.'));
      setContacts(data.data?.contacts || []);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to load contacts.'); }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, [search]);

  async function createContact(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(''); setNotice('');
    try {
      const response = await fetch('/api/crm/contacts', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ firstName, lastName: lastName || null, email: email || null, phone: phone || null, jobTitle: jobTitle || null }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to create contact.'));
      setFirstName(''); setLastName(''); setEmail(''); setPhone(''); setJobTitle('');
      setNotice(ar ? 'تم إنشاء جهة الاتصال.' : 'Contact created.');
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to create contact.'); }
  }

  return <section className="panel crm-entity-panel">
    <div className="panel-heading"><div><h2>{ar ? 'جهات الاتصال' : 'Contacts'}</h2><p>{ar ? 'سجل مركزي لجهات الاتصال مع صلاحيات وصول مرتبطة بالعميل.' : 'A central contact register with client-scoped access.'}</p></div><span className="protected-pill">{contacts.length}</span></div>
    <label className="crm-search-label">{ar ? 'بحث' : 'Search'}<input value={search} onChange={(event) => setSearch(event.target.value)} maxLength={100} placeholder={ar ? 'الاسم أو البريد أو الهاتف' : 'Name, email or phone'} /></label>
    {owner && <form className="intake-form crm-compact-form" onSubmit={createContact}>
      <label>{ar ? 'الاسم الأول' : 'First name'}<input required maxLength={100} value={firstName} onChange={(event) => setFirstName(event.target.value)} /></label>
      <label>{ar ? 'اسم العائلة' : 'Last name'}<input maxLength={100} value={lastName} onChange={(event) => setLastName(event.target.value)} /></label>
      <label>{ar ? 'البريد الإلكتروني' : 'Email'}<input type="email" maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} /></label>
      <label>{ar ? 'الهاتف' : 'Phone'}<input maxLength={50} value={phone} onChange={(event) => setPhone(event.target.value)} /></label>
      <label>{ar ? 'المسمى الوظيفي' : 'Job title'}<input maxLength={120} value={jobTitle} onChange={(event) => setJobTitle(event.target.value)} /></label>
      <div className="intake-footer"><span>{ar ? 'إنشاء جهة اتصال' : 'Create a contact'}</span><button className="button primary" type="submit">{ar ? 'إضافة جهة اتصال' : 'Add contact'}</button></div>
    </form>}
    {loading ? <div className="reviews-empty">{ar ? 'جارٍ التحميل…' : 'Loading…'}</div> : <div className="crm-entity-list">
      {contacts.map((contact) => <div className="crm-entity-item" key={contact.id}>
        <span><strong>{contact.firstName} {contact.lastName}</strong><small>{[contact.email,contact.phone,contact.jobTitle].filter(Boolean).join(' · ')}</small></span>
        <code>{contact.id}</code>
      </div>)}
      {!contacts.length && <div className="reviews-empty">{ar ? 'لا توجد جهات اتصال متاحة.' : 'No contacts available.'}</div>}
    </div>}
    {error && <div className="notice error-notice" role="alert">{error}</div>}
    {notice && <div className="notice" role="status">{notice}</div>}
  </section>;
}

type Opportunity = { id: string; name: string; stageKey: string; clientName: string | null; leadCompanyName: string | null; amountMinor: number | null; currency: string | null; expectedCloseDate: string | null; version: number };
type OpportunityDetail = Opportunity & { history: { id: string; fromStage: string | null; toStage: string; reason: string; occurredAt: string }[] };

function OpportunityWorkspace({ csrfToken, locale, role }: { csrfToken: string; locale: 'en' | 'ar'; role: string }) {
  const [opportunities, setOpportunities] = useState<Opportunity[]>([]);
  const [selected, setSelected] = useState<OpportunityDetail | null>(null);
  const [toStage, setToStage] = useState('proposal');
  const [reason, setReason] = useState('');
  const [name, setName] = useState('');
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('USD');
  const [expectedCloseDate, setExpectedCloseDate] = useState('');
  const [leadOptions, setLeadOptions] = useState<Lead[]>([]);
  const [clientOptions, setClientOptions] = useState<Client[]>([]);
  const [parentType, setParentType] = useState<'lead' | 'client'>('lead');
  const [parentId, setParentId] = useState('');
  const [newOpportunityName, setNewOpportunityName] = useState('');
  const [initialStage, setInitialStage] = useState('qualification');
  const [newAmount, setNewAmount] = useState('');
  const [newCurrency, setNewCurrency] = useState('USD');
  const [newExpectedCloseDate, setNewExpectedCloseDate] = useState('');
  const [createReason, setCreateReason] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const ar = locale === 'ar';
  const owner = role === 'agency_owner';

  async function load() {
    setLoading(true);
    try {
      const response = await fetch('/api/crm/opportunities', { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to load opportunities.'));
      setOpportunities(data.data?.opportunities || []);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to load opportunities.'); }
    finally { setLoading(false); }
  }
  async function loadParentOptions() {
    try {
      const [leadResponse, clientResponse] = await Promise.all([
        fetch('/api/crm/leads?limit=100', { credentials: 'same-origin', cache: 'no-store' }),
        fetch('/api/crm/clients?limit=100', { credentials: 'same-origin', cache: 'no-store' }),
      ]);
      const [leadData, clientData] = await Promise.all([leadResponse.json(), clientResponse.json()]);
      if (!leadResponse.ok) throw new Error(errorMessage(leadData, 'Unable to load qualified Leads.'));
      if (!clientResponse.ok) throw new Error(errorMessage(clientData, 'Unable to load Clients.'));
      const qualifiedLeads = (leadData.data?.leads || []).filter((lead: Lead) => lead.status === 'qualified');
      const visibleClients = owner ? (clientData.data?.clients || []) as Client[] : [];
      setLeadOptions(qualifiedLeads);
      setClientOptions(visibleClients);
      if (qualifiedLeads.length) {
        setParentType('lead');
        setParentId(qualifiedLeads[0].id);
      } else if (owner && visibleClients.length) {
        setParentType('client');
        setParentId(visibleClients[0].id);
      } else setParentId('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to load opportunity parents.');
    }
  }
  useEffect(() => { void load(); void loadParentOptions(); }, []);

  async function createOpportunity(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating || !parentId) return;
    setCreating(true); setError(''); setNotice('');
    const amountMinor = newAmount.trim() === '' ? null : Number(newAmount);
    try {
      const response = await fetch('/api/crm/opportunities', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({
          ...(parentType === 'lead' ? { leadId: parentId } : { clientId: parentId }),
          name: newOpportunityName, stage: initialStage, reason: createReason,
          amountMinor, currency: amountMinor === null ? null : newCurrency,
          expectedCloseDate: newExpectedCloseDate || null,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to create opportunity.'));
      const opportunityId = data.data.opportunity.id as string;
      setNewOpportunityName(''); setNewAmount(''); setNewExpectedCloseDate(''); setCreateReason('');
      setNotice(ar ? 'تم إنشاء الفرصة التجارية.' : 'Opportunity created.');
      await load();
      const detailResponse = await fetch(`/api/crm/opportunities/${opportunityId}`, { credentials: 'same-origin', cache: 'no-store' });
      const detailData = await detailResponse.json();
      if (!detailResponse.ok) throw new Error(errorMessage(detailData, 'Opportunity was created but could not be reloaded.'));
      setSelected(detailData.data.opportunity);
      setName(detailData.data.opportunity.name);
      setAmount(detailData.data.opportunity.amountMinor === null ? '' : String(detailData.data.opportunity.amountMinor));
      setCurrency(detailData.data.opportunity.currency || 'USD');
      setExpectedCloseDate(detailData.data.opportunity.expectedCloseDate || '');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to create opportunity.');
    } finally { setCreating(false); }
  }

  async function selectOpportunity(opportunity: Opportunity) {
    setError('');
    try {
      const response = await fetch(`/api/crm/opportunities/${opportunity.id}`, { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to load opportunity.'));
      setSelected(data.data.opportunity);
      setName(data.data.opportunity.name);
      setAmount(data.data.opportunity.amountMinor === null ? '' : String(data.data.opportunity.amountMinor));
      setCurrency(data.data.opportunity.currency || 'USD');
      setExpectedCloseDate(data.data.opportunity.expectedCloseDate || '');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to load opportunity.'); }
  }

  async function transition(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    setError(''); setNotice('');
    try {
      const response = await fetch(`/api/crm/opportunities/${selected.id}/transitions`, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID(), 'If-Match': `"${selected.version}"` },
        body: JSON.stringify({ toStage, reason }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to transition opportunity.'));
      setReason(''); setNotice(ar ? 'تم تحديث مرحلة الفرصة.' : 'Opportunity stage updated.');
      await load();
      const refreshed = opportunities.find((item) => item.id === selected.id) || selected;
      await selectOpportunity({ ...refreshed, stageKey: toStage, version: data.data.version });
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to transition opportunity.'); }
  }

  async function update(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    setError(''); setNotice('');
    const amountMinor = amount.trim() === '' ? null : Number(amount);
    try {
      const response = await fetch(`/api/crm/opportunities/${selected.id}`, {
        method: 'PATCH', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID(), 'If-Match': `"${selected.version}"` },
        body: JSON.stringify({
          name, amountMinor, currency: amountMinor === null ? null : currency,
          expectedCloseDate: expectedCloseDate || null,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to update opportunity.'));
      setNotice(ar ? 'تم حفظ بيانات الفرصة.' : 'Opportunity details saved.');
      await load();
      await selectOpportunity({ ...selected, name, amountMinor, currency: amountMinor === null ? null : currency, expectedCloseDate: expectedCloseDate || null, version: data.data.opportunity.version });
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to update opportunity.'); }
  }

  return <section className="panel crm-entity-panel">
    <div className="panel-heading"><div><h2>{ar ? 'الفرص التجارية' : 'Opportunities'}</h2><p>{ar ? 'متابعة مراحل خط المبيعات والنتائج التجارية.' : 'Track sales pipeline stages and commercial outcomes.'}</p></div><span className="protected-pill">{opportunities.length}</span></div>
    <form className="intake-form crm-compact-form" onSubmit={createOpportunity}>
      <h3>{ar ? 'إنشاء فرصة جديدة' : 'Create an opportunity'}</h3>
      <label>{ar ? 'نوع السجل المرتبط' : 'Related record'}<select value={parentType} onChange={(event) => {
        const next = event.target.value as 'lead' | 'client';
        setParentType(next);
        setParentId(next === 'lead' ? (leadOptions[0]?.id || '') : (clientOptions[0]?.id || ''));
      }}>
        <option value="lead">{ar ? 'عميل محتمل مؤهل' : 'Qualified Lead'}</option>
        {owner && <option value="client">{ar ? 'عميل حالي' : 'Existing Client'}</option>}
      </select></label>
      <label>{ar ? 'السجل' : 'Parent record'}<select required value={parentId} onChange={(event) => setParentId(event.target.value)}>
        {(parentType === 'lead' ? leadOptions : clientOptions).map((item) => <option key={item.id} value={item.id}>{parentType === 'lead' ? (item as Lead).companyName : (item as Client).name}</option>)}
      </select></label>
      <label>{ar ? 'اسم الفرصة' : 'Opportunity name'}<input required maxLength={200} value={newOpportunityName} onChange={(event) => setNewOpportunityName(event.target.value)} /></label>
      <label>{ar ? 'المرحلة الابتدائية' : 'Initial stage'}<select value={initialStage} onChange={(event) => setInitialStage(event.target.value)}><option value="qualification">qualification</option><option value="discovery">discovery</option></select></label>
      <label>{ar ? 'القيمة بالوحدة الصغرى (اختياري)' : 'Amount in minor units (optional)'}<input type="number" min="0" step="1" value={newAmount} onChange={(event) => setNewAmount(event.target.value)} /></label>
      <label>{ar ? 'العملة' : 'Currency'}<input maxLength={3} value={newCurrency} onChange={(event) => setNewCurrency(event.target.value.toUpperCase())} disabled={!newAmount.trim()} /></label>
      <label>{ar ? 'تاريخ الإغلاق المتوقع' : 'Expected close date'}<input type="date" value={newExpectedCloseDate} onChange={(event) => setNewExpectedCloseDate(event.target.value)} /></label>
      <label>{ar ? 'سبب إنشاء الفرصة' : 'Creation reason'}<input required maxLength={1000} value={createReason} onChange={(event) => setCreateReason(event.target.value)} /></label>
      <div className="intake-footer"><span>{ar ? 'تُربط الفرصة بسجل مرئي ومؤهل.' : 'The opportunity is linked to an authorized parent record.'}</span><button className="button primary" type="submit" disabled={creating || !parentId}>{creating ? (ar ? 'جارٍ الإنشاء…' : 'Creating…') : (ar ? 'إنشاء الفرصة' : 'Create opportunity')}</button></div>
    </form>
    {loading ? <div className="reviews-empty">{ar ? 'جارٍ التحميل…' : 'Loading…'}</div> : <div className="crm-entity-list">
      {opportunities.map((opportunity) => <button key={opportunity.id} className={selected?.id === opportunity.id ? 'crm-entity-item selected' : 'crm-entity-item'} onClick={() => void selectOpportunity(opportunity)}>
        <span><strong>{opportunity.name}</strong><small>{opportunity.clientName || opportunity.leadCompanyName || ''} · {opportunity.stageKey}</small></span>
        <span>{opportunity.amountMinor === null ? '—' : `${opportunity.amountMinor} ${opportunity.currency}`}</span>
      </button>)}
      {!opportunities.length && <div className="reviews-empty">{ar ? 'لا توجد فرص بعد. تُنشأ الفرصة الأولية عند تحويل Lead مؤهل.' : 'No opportunities yet. An initial opportunity is created when a qualified Lead is converted.'}</div>}
    </div>}
    {selected && <div className="crm-client-detail">
      <h3>{selected.name}</h3>
      <p>{selected.clientName || selected.leadCompanyName || selected.id} · {selected.stageKey}</p>
      {!['won','lost'].includes(selected.stageKey) && <form className="intake-form crm-compact-form" onSubmit={update}>
        <label>{ar ? 'اسم الفرصة' : 'Opportunity name'}<input required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label>{ar ? 'القيمة بالوحدة الصغرى' : 'Amount in minor units'}<input type="number" min="0" step="1" value={amount} onChange={(event) => setAmount(event.target.value)} /></label>
        <label>{ar ? 'العملة' : 'Currency'}<input maxLength={3} value={currency} onChange={(event) => setCurrency(event.target.value.toUpperCase())} disabled={!amount.trim()} /></label>
        <label>{ar ? 'تاريخ الإغلاق المتوقع' : 'Expected close date'}<input type="date" value={expectedCloseDate} onChange={(event) => setExpectedCloseDate(event.target.value)} /></label>
        <div className="intake-footer"><span>{ar ? 'حفظ البيانات التجارية' : 'Save commercial details'}</span><button className="button outline" type="submit">{ar ? 'حفظ' : 'Save'}</button></div>
      </form>}
      <form className="intake-form crm-compact-form" onSubmit={transition}>
        <label>{ar ? 'المرحلة التالية' : 'Next stage'}<select value={toStage} onChange={(event) => setToStage(event.target.value)}>
          {['qualification','discovery','proposal','negotiation','won','lost'].filter((stage) => stage !== selected.stageKey).map((stage) => <option key={stage} value={stage}>{stage}</option>)}
        </select></label>
        <label>{ar ? 'سبب الانتقال' : 'Transition reason'}<input required maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} /></label>
        <div className="intake-footer"><span>{toStage === 'won' && !owner ? (ar ? 'اعتماد المالك مطلوب للفوز' : 'Owner confirmation required to mark won') : ar ? 'يُسجل كل انتقال في سجل التدقيق' : 'Every transition is audited'}</span><button className="button primary" type="submit">{ar ? 'تحديث المرحلة' : 'Change stage'}</button></div>
      </form>
      <h4>{ar ? 'سجل المراحل' : 'Stage history'}</h4>
      <ActivityPanel parent={{ type: 'opportunity', id: selected.id }} csrfToken={csrfToken} locale={locale} />
      {selected.history.map((entry) => <div className="crm-contact-row" key={entry.id}>
        <span><strong>{entry.fromStage || 'Created'} → {entry.toStage}</strong><small>{entry.reason}</small></span><small>{new Date(entry.occurredAt).toLocaleDateString()}</small>
      </div>)}
    </div>}
    {error && <div className="notice error-notice" role="alert">{error}</div>}
    {notice && <div className="notice" role="status">{notice}</div>}
  </section>;
}

type AuditEvent = {
  id: string; actorUserId: string; action: string; entityType: string; entityId: string;
  before: unknown; after: unknown; reason: string | null; occurredAt: string;
};

function AuditWorkspace({ locale }: { locale: 'en' | 'ar' }) {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const ar = locale === 'ar';

  async function load() {
    setLoading(true); setError('');
    try {
      const response = await fetch('/api/crm/audit-events?limit=100', { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to load audit events.'));
      setEvents(data.data?.events || []);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to load audit events.');
    } finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, []);

  return <section className="panel crm-entity-panel">
    <div className="panel-heading">
      <div><h2>{ar ? 'سجل التدقيق' : 'Audit log'}</h2><p>{ar ? 'سجل زمني للإجراءات التي تمت داخل مساحة الوكالة.' : 'Chronological record of actions performed in the agency workspace.'}</p></div>
      <button className="button outline" type="button" onClick={() => void load()}>{ar ? 'تحديث' : 'Refresh'}</button>
    </div>
    {loading ? <div className="reviews-empty">{ar ? 'جارٍ تحميل سجل التدقيق…' : 'Loading audit log…'}</div> : events.length ? <div className="crm-entity-list">
      {events.map((event) => <article className="crm-contact-row" key={event.id}>
        <span>
          <strong>{event.action} · {event.entityType}</strong>
          <small>{event.entityId} · {new Date(event.occurredAt).toLocaleString()} · {event.actorUserId}</small>
          {event.reason && <small>{event.reason}</small>}
          {(event.before !== null || event.after !== null) && <details>
            <summary>{ar ? 'تفاصيل التغيير' : 'Change details'}</summary>
            <pre className="crm-duplicate-result">{JSON.stringify({ before: event.before, after: event.after }, null, 2)}</pre>
          </details>}
        </span>
      </article>)}
    </div> : <div className="reviews-empty">{ar ? 'لا توجد أحداث تدقيق بعد.' : 'No audit events yet.'}</div>}
    {error && <div className="notice error-notice" role="alert">{error}</div>}
  </section>;
}

type ActivityParent = { type: 'lead' | 'client' | 'opportunity' | 'contact'; id: string; clientId?: string };
type Activity = { id: string; type: string; summary: string; dueAt: string | null; completedAt: string | null; version: number };

function ActivityPanel({ parent, csrfToken, locale }: { parent: ActivityParent; csrfToken: string; locale: 'en' | 'ar' }) {
  const [activities, setActivities] = useState<Activity[]>([]);
  const [type, setType] = useState('note');
  const [summary, setSummary] = useState('');
  const [dueAt, setDueAt] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editType, setEditType] = useState('note');
  const [editSummary, setEditSummary] = useState('');
  const [editDueAt, setEditDueAt] = useState('');
  const ar = locale === 'ar';

  const query = parent.type === 'contact'
    ? `contactId=${encodeURIComponent(parent.id)}&contextClientId=${encodeURIComponent(parent.clientId || '')}`
    : `${parent.type}Id=${encodeURIComponent(parent.id)}`;

  async function load() {
    setLoading(true);
    try {
      const response = await fetch(`/api/crm/activities?${query}`, { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to load activities.'));
      setActivities(data.data?.activities || []);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to load activities.'); }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); }, [parent.type, parent.id, parent.clientId]);

  async function createActivity(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(''); setNotice('');
    try {
      const response = await fetch('/api/crm/activities', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({
          parent, type, summary, dueAt: dueAt ? new Date(dueAt).toISOString() : null,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to create activity.'));
      setSummary(''); setDueAt('');
      setNotice(ar ? 'تمت إضافة النشاط.' : 'Activity created.');
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to create activity.'); }
  }

  function beginEdit(activity: Activity) {
    setEditingId(activity.id);
    setEditType(activity.type);
    setEditSummary(activity.summary);
    if (activity.dueAt) {
      const date = new Date(activity.dueAt);
      date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
      setEditDueAt(date.toISOString().slice(0, 16));
    } else setEditDueAt('');
  }

  async function updateActivity(event: FormEvent<HTMLFormElement>, activity: Activity) {
    event.preventDefault();
    setError(''); setNotice('');
    try {
      const response = await fetch(`/api/crm/activities/${activity.id}`, {
        method: 'PATCH', credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken,
          'Idempotency-Key': crypto.randomUUID(), 'If-Match': `\"${activity.version}\"`,
        },
        body: JSON.stringify({ type: editType, summary: editSummary, dueAt: editDueAt ? new Date(editDueAt).toISOString() : null }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to update activity.'));
      setEditingId(null);
      setNotice(ar ? 'تم تحديث النشاط.' : 'Activity updated.');
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to update activity.'); }
  }

  async function completeActivity(activity: Activity) {
    setError(''); setNotice('');
    try {
      const response = await fetch(`/api/crm/activities/${activity.id}/complete`, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ completed: true, reason: 'Completed from the CRM workspace.' }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to complete activity.'));
      setNotice(ar ? 'تم إكمال النشاط.' : 'Activity completed.');
      await load();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to complete activity.'); }
  }

  return <div className="crm-client-detail">
    <h3>{ar ? 'الأنشطة والمتابعات' : 'Activities & follow-ups'}</h3>
    <form className="intake-form crm-compact-form" onSubmit={createActivity}>
      <label>{ar ? 'نوع النشاط' : 'Activity type'}<select value={type} onChange={(event) => setType(event.target.value)}>
        {['note','call','meeting','email_record','follow_up'].map((value) => <option key={value} value={value}>{value}</option>)}
      </select></label>
      <label>{ar ? 'موعد الاستحقاق (اختياري)' : 'Due date (optional)'}<input type="datetime-local" value={dueAt} onChange={(event) => setDueAt(event.target.value)} /></label>
      <label className="crm-full-field">{ar ? 'ملخص النشاط' : 'Activity summary'}<textarea required maxLength={4000} value={summary} onChange={(event) => setSummary(event.target.value)} rows={2} /></label>
      <div className="intake-footer"><span>{ar ? 'يتطلب activity.create' : 'Requires activity.create'}</span><button className="button outline" type="submit">{ar ? 'إضافة نشاط' : 'Add activity'}</button></div>
    </form>
    {loading ? <small>{ar ? 'جارٍ تحميل الأنشطة…' : 'Loading activities…'}</small> : activities.map((activity) => <div className="crm-contact-row" key={activity.id}>
      {editingId === activity.id ? <form className="intake-form crm-compact-form" onSubmit={(event) => void updateActivity(event, activity)}>
        <label>{ar ? 'نوع النشاط' : 'Activity type'}<select value={editType} onChange={(event) => setEditType(event.target.value)}>{['note','call','meeting','email_record','follow_up'].map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
        <label>{ar ? 'موعد الاستحقاق' : 'Due date'}<input type="datetime-local" value={editDueAt} onChange={(event) => setEditDueAt(event.target.value)} /></label>
        <label>{ar ? 'الملخص' : 'Summary'}<textarea required maxLength={4000} value={editSummary} onChange={(event) => setEditSummary(event.target.value)} rows={2} /></label>
        <div className="intake-footer"><button className="button outline" type="button" onClick={() => setEditingId(null)}>{ar ? 'إلغاء' : 'Cancel'}</button><button className="button primary" type="submit">{ar ? 'حفظ' : 'Save'}</button></div>
      </form> : <>
        <span><strong>{activity.type} · {activity.summary}</strong><small>{activity.dueAt ? new Date(activity.dueAt).toLocaleString() : (ar ? 'دون موعد' : 'No due date')} · {activity.completedAt ? (ar ? 'مكتمل' : 'Completed') : (ar ? 'مفتوح' : 'Open')}</small></span>
        {!activity.completedAt && <><button className="button outline" type="button" onClick={() => beginEdit(activity)}>{ar ? 'تعديل' : 'Edit'}</button><button className="button outline" type="button" onClick={() => void completeActivity(activity)}>{ar ? 'إكمال' : 'Complete'}</button></>}
      </>}
    </div>)}
    {error && <div className="notice error-notice" role="alert">{error}</div>}
    {notice && <div className="notice" role="status">{notice}</div>}
  </div>;
}

export function LeadWorkspace({ user, csrfToken, locale, onLogout }: {
  user: AuthUser;
  csrfToken: string;
  locale: 'en' | 'ar';
  onLogout: () => Promise<void>;
}) {
  const [leads, setLeads] = useState<Lead[]>([]);
  const [selectedLead, setSelectedLead] = useState<LeadDetail | null>(null);
  const [transitionTo, setTransitionTo] = useState('qualifying');
  const [transitionReason, setTransitionReason] = useState('');
  const [qualificationOutcome, setQualificationOutcome] = useState('');
  const [disqualificationReason, setDisqualificationReason] = useState('');
  const [nextFollowUpAt, setNextFollowUpAt] = useState('');
  const [clientName, setClientName] = useState('');
  const [opportunityName, setOpportunityName] = useState('');
  const [conversionReason, setConversionReason] = useState('');
  const [assigneeUserId, setAssigneeUserId] = useState('');
  const [assignmentReason, setAssignmentReason] = useState('');
  const [duplicateResult, setDuplicateResult] = useState<unknown>(null);
  const [permissionUserId, setPermissionUserId] = useState('');
  const [permissionKey, setPermissionKey] = useState('lead.convert');
  const [permissionReason, setPermissionReason] = useState('');
  const [permissionExpiresAt, setPermissionExpiresAt] = useState('');
  const [workspaceGrants, setWorkspaceGrants] = useState<{ id: string; permission: string; status: string; expiresAt: string | null; reason: string }[]>([]);
  const [workspaceMembers, setWorkspaceMembers] = useState<{ id: string; email: string; displayName: string; role: string; status: string }[]>([]);
  const [section, setSection] = useState<'leads' | 'clients' | 'contacts' | 'opportunities' | 'audit'>('leads');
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

  async function loadWorkspaceMembers() {
    try {
      const response = await fetch('/api/crm/workspace/members', { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to load workspace members.'));
      setWorkspaceMembers(data.data?.members || []);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to load workspace members.');
    }
  }

  useEffect(() => {
    if (section === 'leads') {
      void loadLeads();
      if (user.role === 'agency_owner') void loadWorkspaceMembers();
    }
  }, [section, user.role]);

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

  async function openLead(lead: Lead) {
    setError(''); setDuplicateResult(null);
    try {
      const response = await fetch(`/api/crm/leads/${lead.id}`, { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, ar ? 'تعذر تحميل تفاصيل العميل المحتمل.' : 'Unable to load lead details.'));
      const detail = data.data.lead as LeadDetail;
      setSelectedLead(detail);
      setTransitionTo(detail.status === 'new' ? 'qualifying' : detail.status === 'nurture' ? 'qualifying' : detail.status === 'qualifying' ? 'qualified' : 'nurture');
      setClientName(detail.companyName);
      setOpportunityName(`${detail.companyName} — Initial opportunity`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to load lead details.'); }
  }

  async function refreshSelectedLead(leadId: string) {
    await loadLeads();
    const response = await fetch(`/api/crm/leads/${leadId}`, { credentials: 'same-origin', cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(errorMessage(data, 'Unable to refresh lead details.'));
    const refreshedLead = data.data.lead as LeadDetail;
    setSelectedLead(refreshedLead);
    setTransitionTo(LEAD_TRANSITIONS[refreshedLead.status]?.[0] || 'qualifying');
  }

  async function transitionSelectedLead(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedLead) return;
    setError(''); setNotice('');
    const body: Record<string, string> = { toStatus: transitionTo, reason: transitionReason };
    if (transitionTo === 'qualified') body.qualificationOutcome = qualificationOutcome;
    if (transitionTo === 'disqualified') body.disqualificationReason = disqualificationReason;
    if (transitionTo === 'nurture' && nextFollowUpAt) body.nextFollowUpAt = new Date(nextFollowUpAt).toISOString();
    try {
      const response = await fetch(`/api/crm/leads/${selectedLead.id}/transitions`, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID(), 'If-Match': `"${selectedLead.version}"` },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to transition lead.'));
      setTransitionReason(''); setQualificationOutcome(''); setDisqualificationReason(''); setNextFollowUpAt('');
      setNotice(ar ? 'تم تحديث حالة العميل المحتمل.' : 'Lead status updated.');
      await refreshSelectedLead(selectedLead.id);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to transition lead.'); }
  }

  async function convertSelectedLead(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedLead) return;
    setError(''); setNotice('');
    const createOpportunity = opportunityName.trim().length > 0;
    try {
      const response = await fetch(`/api/crm/leads/${selectedLead.id}/convert`, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({
          client: { name: clientName },
          createInitialOpportunity: createOpportunity,
          ...(createOpportunity ? { opportunity: { name: opportunityName, stage: 'discovery' } } : {}),
          reason: conversionReason,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to convert lead.'));
      setNotice(ar ? 'تم تحويل العميل المحتمل إلى عميل.' : 'Lead converted to client.');
      setConversionReason('');
      await refreshSelectedLead(selectedLead.id);
      setSection('clients');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to convert lead.'); }
  }

  async function assignSelectedLead(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedLead) return;
    setError(''); setNotice('');
    try {
      const response = await fetch(`/api/crm/leads/${selectedLead.id}/assignment`, {
        method: 'PATCH', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID(), 'If-Match': `"${selectedLead.version}"` },
        body: JSON.stringify({ assigneeUserId, reason: assignmentReason }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to reassign lead.'));
      setAssigneeUserId(''); setAssignmentReason('');
      setNotice(ar ? 'تم تحديث المسؤول عن العميل المحتمل.' : 'Lead assignment updated.');
      await refreshSelectedLead(selectedLead.id);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to reassign lead.'); }
  }

  async function loadWorkspaceGrants() {
    if (!permissionUserId.trim()) return;
    setError('');
    try {
      const response = await fetch(`/api/crm/workspace/members/${permissionUserId}/permission-grants`, { credentials: 'same-origin', cache: 'no-store' });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to load workspace grants.'));
      setWorkspaceGrants(data.data?.grants || []);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to load workspace grants.'); }
  }

  async function createWorkspaceGrant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!permissionUserId.trim()) return;
    setError(''); setNotice('');
    try {
      const response = await fetch(`/api/crm/workspace/members/${permissionUserId}/permission-grants`, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({
          permissions: [permissionKey], reason: permissionReason,
          expiresAt: permissionExpiresAt ? new Date(permissionExpiresAt).toISOString() : null,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to grant workspace permission.'));
      setPermissionReason(''); setPermissionExpiresAt('');
      setNotice(ar ? 'تم منح صلاحية مساحة العمل.' : 'Workspace permission granted.');
      await loadWorkspaceGrants();
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to grant workspace permission.'); }
  }

  async function revokeWorkspaceGrant(grant: { id: string; permission: string; status: string }) {
    if (!permissionUserId.trim()) return;
    setError(''); setNotice('');
    try {
      const response = await fetch(`/api/crm/workspace/members/${permissionUserId}/permission-grants/${grant.id}`, {
        method: 'DELETE', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ reason: 'Revoked by Agency Owner from the CRM workspace.' }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to revoke workspace permission.'));
      setWorkspaceGrants((current) => current.map((item) => item.id === grant.id ? { ...item, status: 'revoked' } : item));
      setNotice(ar ? 'تم إلغاء صلاحية مساحة العمل.' : 'Workspace permission revoked.');
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to revoke workspace permission.'); }
  }

  async function checkSelectedLeadDuplicates() {
    if (!selectedLead) return;
    setError(''); setDuplicateResult(null);
    try {
      const response = await fetch(`/api/crm/leads/${selectedLead.id}/duplicate-check`, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: '{}',
      });
      const data = await response.json();
      if (!response.ok) throw new Error(errorMessage(data, 'Unable to check duplicates.'));
      setDuplicateResult(data.data);
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to check duplicates.'); }
  }

  const statusLabel: Record<string, string> = ar
    ? { new: 'جديد', qualifying: 'قيد التأهيل', qualified: 'مؤهل', nurture: 'متابعة لاحقة', disqualified: 'غير مناسب', converted: 'تحول إلى عميل' }
    : { new: 'New', qualifying: 'Qualifying', qualified: 'Qualified', nurture: 'Nurture', disqualified: 'Disqualified', converted: 'Converted' };

  return <div className="dashboard crm-dashboard">
    <div className="welcome-row"><div>
      <div className="eyebrow">{ar ? 'إدارة العملاء' : 'CUSTOMER RELATIONSHIP MANAGEMENT'}</div>
      <h1>{section === 'leads' ? (ar ? 'العملاء المحتملون' : 'Leads') : section === 'clients' ? (ar ? 'العملاء' : 'Clients') : section === 'contacts' ? (ar ? 'جهات الاتصال' : 'Contacts') : section === 'opportunities' ? (ar ? 'الفرص التجارية' : 'Opportunities') : (ar ? 'سجل التدقيق' : 'Audit log')}</h1>
      <p>{section === 'leads' ? (ar ? 'استقبال العملاء المحتملين ومتابعة التأهيل والتحويل.' : 'Capture prospects and manage qualification through conversion.') : section === 'clients' ? (ar ? 'إدارة حسابات العملاء وعلاقاتهم.' : 'Manage client accounts and relationships.') : section === 'contacts' ? (ar ? 'إدارة جهات الاتصال وصلاحيات الوصول.' : 'Manage contacts and scoped access.') : section === 'opportunities' ? (ar ? 'متابعة مراحل خط المبيعات والنتائج التجارية.' : 'Track sales pipeline stages and commercial outcomes.') : (ar ? 'مراجعة سجل الإجراءات والتغييرات.' : 'Review recorded actions and changes.')}</p>
    </div><div className="crm-session"><span>{user.displayName} · {user.role.replaceAll('_',' ')}</span><button className="button outline" onClick={() => void signOut()}>{ar ? 'تسجيل الخروج' : 'Sign out'}</button></div></div>

    <nav className="crm-section-nav" aria-label={ar ? 'أقسام CRM' : 'CRM sections'}>
      <button className={section === 'leads' ? 'crm-section-tab active' : 'crm-section-tab'} onClick={() => setSection('leads')}>{ar ? 'العملاء المحتملون' : 'Leads'}</button>
      <button className={section === 'clients' ? 'crm-section-tab active' : 'crm-section-tab'} onClick={() => setSection('clients')}>{ar ? 'العملاء' : 'Clients'}</button>
      <button className={section === 'contacts' ? 'crm-section-tab active' : 'crm-section-tab'} onClick={() => setSection('contacts')}>{ar ? 'جهات الاتصال' : 'Contacts'}</button>
      <button className={section === 'opportunities' ? 'crm-section-tab active' : 'crm-section-tab'} onClick={() => setSection('opportunities')}>{ar ? 'الفرص' : 'Opportunities'}</button>
      {['agency_owner','sales','agency_operator'].includes(user.role) && <button className={section === 'audit' ? 'crm-section-tab active' : 'crm-section-tab'} onClick={() => setSection('audit')}>{ar ? 'سجل التدقيق' : 'Audit log'}</button>}
    </nav>
    {section === 'leads' ? <>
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
          <button className="button outline" type="button" onClick={() => void openLead(lead)}>{ar ? 'فتح' : 'Open'}</button>
        </article>)}</div>
        : <div className="reviews-empty">{ar ? 'لا توجد سجلات بعد.' : 'No leads yet.'}</div>}
    </section>
    {user.role === 'agency_owner' && <section className="panel crm-entity-panel">
      <div className="panel-heading"><div><h2>{ar ? 'صلاحيات فريق الوكالة' : 'Agency team permissions'}</h2><p>{ar ? 'منح صلاحيات تحويل العملاء أو الاطلاع على جميع العملاء المحتملين.' : 'Grant lead conversion or all-leads visibility permissions.'}</p></div></div>
      <form className="intake-form crm-compact-form" onSubmit={createWorkspaceGrant}>
        <label>{ar ? 'عضو الفريق' : 'Team member'}<select required value={permissionUserId} onChange={(event) => setPermissionUserId(event.target.value)}>
          <option value="">{ar ? 'اختر عضواً' : 'Select a member'}</option>
          {workspaceMembers.filter((member) => member.status === 'active' && member.role !== 'agency_owner').map((member) => <option key={member.id} value={member.id}>{member.displayName} · {member.email} · {member.role}</option>)}
        </select></label>
        <label>{ar ? 'الصلاحية' : 'Permission'}<select value={permissionKey} onChange={(event) => setPermissionKey(event.target.value)}>
          <option value="lead.convert">lead.convert</option><option value="lead.read.all">lead.read.all</option>
        </select></label>
        <label>{ar ? 'انتهاء الصلاحية (اختياري)' : 'Expiry (optional)'}<input type="datetime-local" value={permissionExpiresAt} onChange={(event) => setPermissionExpiresAt(event.target.value)} /></label>
        <label>{ar ? 'سبب المنح' : 'Grant reason'}<input required maxLength={1000} value={permissionReason} onChange={(event) => setPermissionReason(event.target.value)} /></label>
        <div className="intake-footer"><button className="button outline" type="button" onClick={() => void loadWorkspaceGrants()}>{ar ? 'تحميل الصلاحيات' : 'Load grants'}</button><button className="button primary" type="submit">{ar ? 'منح الصلاحية' : 'Grant permission'}</button></div>
      </form>
      {workspaceGrants.map((grant) => <div className="crm-contact-row" key={grant.id}>
        <span><strong>{grant.permission}</strong><small>{grant.status}{grant.expiresAt ? ` · ${new Date(grant.expiresAt).toLocaleString()}` : ''}</small></span>
        {grant.status === 'active' && <button className="button outline" type="button" onClick={() => void revokeWorkspaceGrant(grant)}>{ar ? 'إلغاء' : 'Revoke'}</button>}
      </div>)}
    </section>}
    {selectedLead && <section className="panel crm-entity-panel">
      <div className="panel-heading"><div><h2>{selectedLead.companyName}</h2><p>{selectedLead.status} · {selectedLead.ownerUserId}</p></div><button className="button outline" type="button" onClick={() => setSelectedLead(null)}>{ar ? 'إغلاق' : 'Close'}</button></div>
      <p>{selectedLead.needSummary || (ar ? 'لا يوجد ملخص للاحتياج.' : 'No need summary provided.')}</p>
      <div className="crm-detail-actions"><button className="button outline" type="button" onClick={() => void checkSelectedLeadDuplicates()}>{ar ? 'فحص التكرار' : 'Check duplicates'}</button></div>
      {(LEAD_TRANSITIONS[selectedLead.status] || []).length > 0 && <form className="intake-form crm-compact-form" onSubmit={transitionSelectedLead}>
        <label>{ar ? 'الحالة التالية' : 'Next status'}<select value={transitionTo} onChange={(event) => setTransitionTo(event.target.value)}>
          {(LEAD_TRANSITIONS[selectedLead.status] || []).map((status) => <option key={status} value={status}>{status}</option>)}
        </select></label>
        {transitionTo === 'qualified' && <label>{ar ? 'نتيجة التأهيل' : 'Qualification outcome'}<input required maxLength={2000} value={qualificationOutcome} onChange={(event) => setQualificationOutcome(event.target.value)} /></label>}
        {transitionTo === 'disqualified' && <label>{ar ? 'سبب الاستبعاد' : 'Disqualification reason'}<input required maxLength={1000} value={disqualificationReason} onChange={(event) => setDisqualificationReason(event.target.value)} /></label>}
        {transitionTo === 'nurture' && <label>{ar ? 'موعد المتابعة' : 'Next follow-up'}<input type="datetime-local" value={nextFollowUpAt} onChange={(event) => setNextFollowUpAt(event.target.value)} /></label>}
        <label>{ar ? 'سبب الانتقال' : 'Transition reason'}<input required maxLength={1000} value={transitionReason} onChange={(event) => setTransitionReason(event.target.value)} /></label>
        <div className="intake-footer"><span>{ar ? 'يتطلب If-Match وتدقيقاً خادمياً' : 'Uses optimistic concurrency and server-side authorization'}</span><button className="button primary" type="submit">{ar ? 'تحديث الحالة' : 'Update status'}</button></div>
      </form>}
      {selectedLead.status === 'qualified' && <form className="intake-form crm-compact-form" onSubmit={convertSelectedLead}>
        <h3>{ar ? 'تحويل إلى عميل' : 'Convert to client'}</h3>
        <label>{ar ? 'اسم العميل' : 'Client name'}<input required maxLength={200} value={clientName} onChange={(event) => setClientName(event.target.value)} /></label>
        <label>{ar ? 'اسم الفرصة الأولية (اختياري)' : 'Initial opportunity name (optional)'}<input maxLength={200} value={opportunityName} onChange={(event) => setOpportunityName(event.target.value)} /></label>
        <label>{ar ? 'سبب التحويل' : 'Conversion reason'}<input required maxLength={1000} value={conversionReason} onChange={(event) => setConversionReason(event.target.value)} /></label>
        <div className="intake-footer"><span>{ar ? 'يتطلب صلاحية lead.convert' : 'Requires lead.convert permission'}</span><button className="button primary" type="submit">{ar ? 'تحويل العميل' : 'Convert lead'}</button></div>
      </form>}
      {user.role === 'agency_owner' && <form className="intake-form crm-compact-form" onSubmit={assignSelectedLead}>
        <h3>{ar ? 'إعادة تعيين المسؤول' : 'Reassign lead'}</h3>
        <label>{ar ? 'المستخدم المسؤول' : 'Assignee'}<select required value={assigneeUserId} onChange={(event) => setAssigneeUserId(event.target.value)}>
          <option value="">{ar ? 'اختر عضواً' : 'Select a member'}</option>
          {workspaceMembers.filter((member) => member.status === 'active' && member.role !== 'agency_owner').map((member) => <option key={member.id} value={member.id}>{member.displayName} · {member.email} · {member.role}</option>)}
        </select></label>
        <label>{ar ? 'سبب إعادة التعيين' : 'Assignment reason'}<input required maxLength={1000} value={assignmentReason} onChange={(event) => setAssignmentReason(event.target.value)} /></label>
        <div className="intake-footer"><span>{ar ? 'المالك فقط' : 'Agency Owner only'}</span><button className="button outline" type="submit">{ar ? 'إعادة التعيين' : 'Reassign'}</button></div>
      </form>}
      {selectedLead.contacts?.length > 0 && <div className="crm-client-detail"><h3>{ar ? 'جهات اتصال العميل المحتمل' : 'Lead contacts'}</h3>{selectedLead.contacts.map((contact) => <div className="crm-contact-row" key={contact.id}><strong>{contact.firstName} {contact.lastName}</strong><small>{contact.email || contact.phone || ''}</small></div>)}</div>}
      <ActivityPanel parent={{ type: 'lead', id: selectedLead.id }} csrfToken={csrfToken} locale={locale} />
      {duplicateResult !== null && <pre className="crm-duplicate-result">{JSON.stringify(duplicateResult, null, 2)}</pre>}
    </section>}
    </> : section === 'clients' ? <ClientWorkspace csrfToken={csrfToken} locale={locale} role={user.role} />
      : section === 'contacts' ? <ContactWorkspace csrfToken={csrfToken} locale={locale} role={user.role} />
      : section === 'opportunities' ? <OpportunityWorkspace csrfToken={csrfToken} locale={locale} role={user.role} />
      : <AuditWorkspace locale={locale} />}
  </div>;
}
