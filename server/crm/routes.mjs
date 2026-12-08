import { createHash, randomUUID } from 'node:crypto';
import { Router } from 'express';
import { createRequireAuth, requireCsrf } from '../security/auth.mjs';

const LEAD_SOURCES = new Set(['website','referral','social','event','outbound','other']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value, allowed) {
  return isPlainObject(value) && Object.keys(value).every((key) => allowed.has(key));
}

function validText(value, min, max) {
  return typeof value === 'string' && value.trim().length >= min && value.trim().length <= max;
}

function validNullableText(value, max) {
  return value === null || (typeof value === 'string' && value.length <= max);
}

const ISO_CURRENCY_CODES = new Set(Intl.supportedValuesOf('currency'));

function validDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validUtcTimestamp(value) {
  if (value === null) return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  }
  return value;
}

function requestHash(body) {
  return createHash('sha256').update(JSON.stringify(canonicalize(body))).digest('hex');
}

function idempotencyMeta(req, route) {
  return {
    workspaceId: req.auth.workspaceId,
    actorId: req.auth.actorId,
    role: req.auth.role,
    method: req.method,
    route,
    key: req.get('Idempotency-Key'),
    requestHash: requestHash(req.body || {}),
    now: new Date().toISOString(),
    reauthorizeReplay: (_database, response) => req.crmStore.authorizeIdempotencyReplay({
      actor: req.auth, route, response, now: new Date().toISOString(),
    }),
  };
}

function expectedVersion(req) {
  const value = req.get('If-Match')?.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
  const version = Number(value);
  return Number.isSafeInteger(version) && version > 0 ? version : null;
}

function sendError(res, error) {
  const status = Number.isInteger(error.status) ? error.status : 500;
  const code = error.code || 'INTERNAL_ERROR';
  const message = status === 500 ? 'The CRM operation could not be completed.' : error.message;
  return res.status(status).set('Cache-Control', 'no-store').json({
    error: { code, message, ...(error.details ? { details: error.details } : {}) },
  });
}

function validatePrimaryContact(value) {
  if (!hasOnlyKeys(value, new Set(['firstName','lastName','email','phone','jobTitle']))) return false;
  if (!validText(value.firstName, 1, 100)) return false;
  if (value.lastName !== undefined && !validNullableText(value.lastName, 100)) return false;
  if (value.email !== undefined && value.email !== null
    && (typeof value.email !== 'string' || value.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.email))) return false;
  if (value.phone !== undefined && !validNullableText(value.phone, 50)) return false;
  if (value.jobTitle !== undefined && !validNullableText(value.jobTitle, 120)) return false;
  return true;
}

function canCreateLead(role) {
  return ['agency_owner','sales','agency_operator'].includes(role);
}

export function createCrmRouter({ crmStore, securityAnchor }) {
  const router = Router();
  router.use((req, _res, next) => { req.crmStore = crmStore; next(); });
  router.use(createRequireAuth({ crmStore, securityAnchor }));

  router.get('/audit-events', (req, res) => {
    const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    const entityType = req.query.entityType === undefined ? undefined : String(req.query.entityType);
    const entityId = req.query.entityId === undefined ? undefined : String(req.query.entityId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || (entityType !== undefined && (entityType.length < 1 || entityType.length > 80))
      || (entityId !== undefined && (entityId.length < 1 || entityId.length > 80))) {
      return res.status(400).json({ error: { code: 'INVALID_FILTER', message: 'Audit filters are invalid.' } });
    }
    try {
      const events = crmStore.listAuditEvents({ actor: req.auth, entityType, entityId, limit });
      return res.set('Cache-Control', 'no-store').json({ data: { events } });
    } catch (error) { return sendError(res, error); }
  });

  router.post('/opportunities', requireCsrf, (req, res) => {
    const body = req.body;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const stages = new Set(['qualification','discovery']);
    const hasLead = typeof body?.leadId === 'string' && uuid.test(body.leadId);
    const hasClient = typeof body?.clientId === 'string' && uuid.test(body.clientId);
    if (!hasOnlyKeys(body, new Set(['leadId','clientId','name','stage','amountMinor','currency','expectedCloseDate','reason']))
      || hasLead === hasClient
      || (body.leadId !== undefined && !hasLead)
      || (body.clientId !== undefined && !hasClient)
      || !validText(body.name, 1, 200)
      || !stages.has(body.stage)
      || (body.amountMinor !== undefined && body.amountMinor !== null && (!Number.isSafeInteger(body.amountMinor) || body.amountMinor < 0))
      || (body.currency !== undefined && body.currency !== null && (typeof body.currency !== 'string' || !/^[A-Z]{3}$/.test(body.currency) || !ISO_CURRENCY_CODES.has(body.currency)))
      || (body.expectedCloseDate !== undefined && body.expectedCloseDate !== null && !validDateOnly(body.expectedCloseDate))
      || !validText(body.reason, 1, 1000)) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The opportunity creation payload is invalid.' } });
    }
    const amountMinor = body.amountMinor ?? null;
    const currency = body.currency ?? null;
    if ((amountMinor === null) !== (currency === null)) {
      return res.status(422).json({ error: { code: 'INVALID_AMOUNT_CURRENCY', message: 'Amount and currency must be supplied together.' } });
    }
    try {
      const result = crmStore.createOpportunity({
        actor: req.auth,
        payload: {
          leadId: body.leadId, clientId: body.clientId, name: body.name.trim(),
          stageKey: body.stage, amountMinor, currency,
          expectedCloseDate: body.expectedCloseDate ?? null, reason: body.reason.trim(),
        },
        idempotency: idempotencyMeta(req, '/opportunities'),
        ids: { opportunityId: randomUUID(), historyId: randomUUID(), auditId: randomUUID() },
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) { return sendError(res, error); }
  });

  router.post('/opportunities', requireCsrf, (req, res) => {
    const body = req.body;
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!hasOnlyKeys(body, new Set(['leadId','name','stage','reason']))
      || typeof body.leadId !== 'string' || !uuidPattern.test(body.leadId)
      || !validText(body.name, 1, 200) || body.stage !== 'discovery'
      || !validText(body.reason, 1, 1000)) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'A qualified Lead, name, discovery stage and reason are required.' } });
    }
    try {
      const result = crmStore.createOpportunityFromLead({
        actor: req.auth, leadId: body.leadId, name: body.name.trim(), reason: body.reason.trim(),
        idempotency: idempotencyMeta(req, '/opportunities'), opportunityId: randomUUID(),
        historyId: randomUUID(), auditId: randomUUID(), outboxId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) { return sendError(res, error); }
  });

  router.get('/audit-events', (req, res) => {
    const entityType = req.query.entityType === undefined ? undefined : String(req.query.entityType);
    const entityId = req.query.entityId === undefined ? undefined : String(req.query.entityId);
    const allowedEntityTypes = new Set(['lead','client','contact','opportunity','activity','workspace_permission_grant','client_access_grant']);
    const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    if ((entityType !== undefined && !allowedEntityTypes.has(entityType))
      || (entityId !== undefined && entityId.length > 128)
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return res.status(400).json({ error: { code: 'INVALID_FILTER', message: 'Audit event filters are invalid.' } });
    }
    try {
      const events = crmStore.listAuditEvents({ actor: req.auth, entityType, entityId, limit });
      return res.set('Cache-Control', 'no-store').json({ data: { events } });
    } catch (error) { return sendError(res, error); }
  });

  router.get('/opportunities', (req, res) => {
    const stageKey = req.query.stage === undefined ? undefined : String(req.query.stage);
    const validStages = new Set(['qualification','discovery','proposal','negotiation','won','lost']);
    const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    if ((stageKey !== undefined && !validStages.has(stageKey)) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return res.status(400).json({ error: { code: 'INVALID_FILTER', message: 'Opportunity filters are invalid.' } });
    }
    try {
      const opportunities = crmStore.listOpportunities({
        actor: req.auth, clientId: req.query.clientId === undefined ? undefined : String(req.query.clientId),
        stageKey, limit,
      });
      return res.set('Cache-Control', 'no-store').json({ data: { opportunities } });
    } catch (error) { return sendError(res, error); }
  });

  router.get('/opportunities/:opportunityId', (req, res) => {
    const opportunity = crmStore.getOpportunity({ actor: req.auth, opportunityId: req.params.opportunityId });
    if (!opportunity) return res.status(404).json({ error: { code: 'OPPORTUNITY_NOT_FOUND', message: 'Opportunity was not found.' } });
    return res.set('Cache-Control', 'no-store').json({ data: { opportunity } });
  });

  router.patch('/opportunities/:opportunityId', requireCsrf, (req, res) => {
    const body = req.body;
    const version = expectedVersion(req);
    if (!version) return res.status(428).json({ error: { code: 'IF_MATCH_REQUIRED', message: 'A valid If-Match entity version is required.' } });
    if (!hasOnlyKeys(body, new Set(['name','amountMinor','currency','expectedCloseDate'])) || Object.keys(body).length === 0
      || (body.name !== undefined && !validText(body.name, 1, 200))
      || (body.amountMinor !== undefined && body.amountMinor !== null && (!Number.isSafeInteger(body.amountMinor) || body.amountMinor < 0))
      || (body.currency !== undefined && body.currency !== null && (typeof body.currency !== 'string' || !/^[A-Z]{3}$/.test(body.currency) || !ISO_CURRENCY_CODES.has(body.currency)))
      || (body.expectedCloseDate !== undefined && body.expectedCloseDate !== null && !validDateOnly(body.expectedCloseDate))) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The opportunity update payload is invalid.' } });
    }
    const changes = {};
    if (body.name !== undefined) changes.name = body.name.trim();
    if (body.amountMinor !== undefined) changes.amountMinor = body.amountMinor;
    if (body.currency !== undefined) changes.currency = body.currency;
    if (body.expectedCloseDate !== undefined) changes.expectedCloseDate = body.expectedCloseDate;
    try {
      const result = crmStore.updateOpportunity({
        actor: req.auth, opportunityId: req.params.opportunityId, expectedVersion: version,
        changes, idempotency: idempotencyMeta(req, `/opportunities/${req.params.opportunityId}`), auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) { return sendError(res, error); }
  });

  router.post('/opportunities/:opportunityId/transitions', requireCsrf, (req, res) => {
    const body = req.body;
    const version = expectedVersion(req);
    const stages = new Set(['qualification','discovery','proposal','negotiation','won','lost']);
    if (!version) return res.status(428).json({ error: { code: 'IF_MATCH_REQUIRED', message: 'A valid If-Match entity version is required.' } });
    if (!hasOnlyKeys(body, new Set(['toStage','reason'])) || !stages.has(body.toStage) || !validText(body.reason, 1, 1000)) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'An explicit target stage and transition reason are required.' } });
    }
    try {
      const result = crmStore.transitionOpportunity({
        actor: req.auth, opportunityId: req.params.opportunityId, expectedVersion: version,
        toStage: body.toStage, reason: body.reason.trim(),
        idempotency: idempotencyMeta(req, `/opportunities/${req.params.opportunityId}/transitions`),
        historyId: randomUUID(), auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) { return sendError(res, error); }
  });

  router.get('/activities', (req, res) => {
    const filters = {};
    for (const key of ['leadId','clientId','opportunityId','contactId','contextClientId']) {
      if (req.query[key] !== undefined) filters[key] = String(req.query[key]);
    }
    const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return res.status(400).json({ error: { code: 'INVALID_LIMIT', message: 'Limit must be an integer from 1 to 100.' } });
    }
    try {
      const activities = crmStore.listActivities({ actor: req.auth, ...filters, limit });
      return res.set('Cache-Control', 'no-store').json({ data: { activities } });
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.post('/activities', requireCsrf, (req, res) => {
    const body = req.body;
    const types = new Set(['note','call','meeting','email_record','follow_up']);
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    let parentValid = false;
    if (isPlainObject(body?.parent)) {
      if (['lead','client','opportunity'].includes(body.parent.type)) {
        parentValid = hasOnlyKeys(body.parent, new Set(['type','id'])) && typeof body.parent.id === 'string' && uuidPattern.test(body.parent.id);
      } else if (body.parent.type === 'contact') {
        parentValid = hasOnlyKeys(body.parent, new Set(['type','id','clientId']))
          && typeof body.parent.id === 'string' && uuidPattern.test(body.parent.id)
          && typeof body.parent.clientId === 'string' && uuidPattern.test(body.parent.clientId);
      }
    }
    if (!hasOnlyKeys(body, new Set(['parent','type','summary','dueAt','reason'])) || !parentValid
      || !types.has(body.type) || !validText(body.summary, 1, 4000)
      || (body.dueAt !== undefined && !validUtcTimestamp(body.dueAt))
      || (body.reason !== undefined && !validNullableText(body.reason, 1000))) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The Activity payload is invalid.' } });
    }
    try {
      const result = crmStore.createActivity({
        actor: req.auth, parent: body.parent, type: body.type, summary: body.summary,
        dueAt: body.dueAt ?? null, reason: body.reason ?? null,
        idempotency: idempotencyMeta(req, '/activities'), activityId: randomUUID(), auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.get('/activities/:activityId', (req, res) => {
    const activity = crmStore.getActivity({ actor: req.auth, activityId: req.params.activityId });
    if (!activity) return res.status(404).json({ error: { code: 'ACTIVITY_NOT_FOUND', message: 'Activity was not found.' } });
    return res.set('Cache-Control', 'no-store').json({ data: { activity } });
  });

  router.patch('/activities/:activityId', requireCsrf, (req, res) => {
    const body = req.body;
    const version = expectedVersion(req);
    const types = new Set(['note','call','meeting','email_record','follow_up']);
    if (!version) return res.status(428).json({ error: { code: 'IF_MATCH_REQUIRED', message: 'A valid If-Match entity version is required.' } });
    if (!hasOnlyKeys(body, new Set(['type','summary','dueAt'])) || Object.keys(body).length === 0
      || (body.type !== undefined && !types.has(body.type))
      || (body.summary !== undefined && !validText(body.summary, 1, 4000))
      || (body.dueAt !== undefined && !validUtcTimestamp(body.dueAt))) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The Activity update payload is invalid.' } });
    }
    try {
      const result = crmStore.updateActivity({
        actor: req.auth, activityId: req.params.activityId, expectedVersion: version,
        changes: body, idempotency: idempotencyMeta(req, `/activities/${req.params.activityId}`), auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.post('/activities/:activityId/complete', requireCsrf, (req, res) => {
    const body = req.body;
    if (!hasOnlyKeys(body, new Set(['completed','reason'])) || body.completed !== true
      || (body.reason !== undefined && !validNullableText(body.reason, 1000))) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Activity completion requires completed=true.' } });
    }
    try {
      const result = crmStore.completeActivity({
        actor: req.auth, activityId: req.params.activityId, reason: body.reason ?? null,
        idempotency: idempotencyMeta(req, `/activities/${req.params.activityId}/complete`), auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.get('/contacts', (req, res) => {
    const search = req.query.q === undefined ? undefined : String(req.query.q);
    if (search !== undefined && search.length > 100) return res.status(400).json({ error: { code: 'INVALID_SEARCH', message: 'Contact search is limited to 100 characters.' } });
    try {
      const contacts = crmStore.listContacts({ actor: req.auth, search });
      return res.set('Cache-Control', 'no-store').json({ data: { contacts } });
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.post('/contacts', requireCsrf, (req, res) => {
    const body = req.body;
    const allowed = new Set(['firstName','lastName','email','phone','jobTitle']);
    if (!hasOnlyKeys(body, allowed) || !validText(body.firstName, 1, 100)
      || (body.lastName !== undefined && !validNullableText(body.lastName, 100))
      || (body.email !== undefined && body.email !== null
        && (typeof body.email !== 'string' || body.email.length > 254 || !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(body.email)))
      || (body.phone !== undefined && !validNullableText(body.phone, 50))
      || (body.jobTitle !== undefined && !validNullableText(body.jobTitle, 120))) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The contact payload is invalid.' } });
    }
    try {
      const result = crmStore.createContact({
        actor: req.auth, payload: body,
        idempotency: idempotencyMeta(req, '/contacts'),
        contactId: randomUUID(), auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.post('/clients', requireCsrf, (req, res) => {
    const body = req.body;
    if (!hasOnlyKeys(body, new Set(['name','website','reason'])) || !validText(body.name, 1, 200)
      || (body.website !== undefined && body.website !== null && (typeof body.website !== 'string' || body.website.length > 2048))
      || (body.reason !== undefined && !validNullableText(body.reason, 1000))) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The client payload is invalid.' } });
    }
    let websiteHost = null;
    if (body.website) {
      try {
        const website = new URL(body.website);
        if (!['http:','https:'].includes(website.protocol) || !website.hostname) throw new Error('invalid URL');
        websiteHost = website.hostname.toLowerCase();
      } catch {
        return res.status(400).json({ error: { code: 'INVALID_WEBSITE', message: 'Client website must be a valid HTTP or HTTPS URL.' } });
      }
    }
    try {
      const result = crmStore.createClient({
        actor: req.auth, payload: { name: body.name, websiteHost, reason: body.reason ?? null },
        idempotency: idempotencyMeta(req, '/clients'), clientId: randomUUID(), auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.patch('/clients/:clientId', requireCsrf, (req, res) => {
    const body = req.body;
    const version = expectedVersion(req);
    if (!version) return res.status(428).json({ error: { code: 'IF_MATCH_REQUIRED', message: 'A valid If-Match entity version is required.' } });
    if (!hasOnlyKeys(body, new Set(['name','website'])) || Object.keys(body).length === 0
      || (body.name !== undefined && !validText(body.name, 1, 200))
      || (body.website !== undefined && body.website !== null && (typeof body.website !== 'string' || body.website.length > 2048))) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The client update payload is invalid.' } });
    }
    let websiteHost;
    if (body.website !== undefined) {
      if (body.website === null) websiteHost = null;
      else {
        try {
          const website = new URL(body.website);
          if (!['http:','https:'].includes(website.protocol) || !website.hostname) throw new Error('invalid URL');
          websiteHost = website.hostname.toLowerCase();
        } catch {
          return res.status(400).json({ error: { code: 'INVALID_WEBSITE', message: 'Client website must be a valid HTTP or HTTPS URL.' } });
        }
      }
    }
    const changes = {};
    if (body.name !== undefined) changes.name = body.name.trim();
    if (body.website !== undefined) changes.websiteHost = websiteHost;
    try {
      const result = crmStore.updateClient({
        actor: req.auth, clientId: req.params.clientId, expectedVersion: version,
        changes, idempotency: idempotencyMeta(req, `/clients/${req.params.clientId}`), auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.post('/clients/:clientId/contacts', requireCsrf, (req, res) => {
    const body = req.body;
    if (!hasOnlyKeys(body, new Set(['contactId','relationshipTitle','isPrimary','isBillingContact','validFrom']))
      || typeof body.contactId !== 'string'
      || (body.relationshipTitle !== undefined && !validNullableText(body.relationshipTitle, 120))
      || (body.isPrimary !== undefined && typeof body.isPrimary !== 'boolean')
      || (body.isBillingContact !== undefined && typeof body.isBillingContact !== 'boolean')
      || (body.validFrom !== undefined && !validUtcTimestamp(body.validFrom))) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The client/contact relationship payload is invalid.' } });
    }
    const validFrom = body.validFrom ?? new Date().toISOString();
    if (Date.parse(validFrom) > Date.now()) return res.status(422).json({ error: { code: 'INVALID_RELATIONSHIP_TIME', message: 'A relationship cannot start in the future.' } });
    try {
      const result = crmStore.linkClientContact({
        actor: req.auth, clientId: req.params.clientId, contactId: body.contactId,
        relationshipTitle: body.relationshipTitle ?? null, isPrimary: body.isPrimary === true,
        isBillingContact: body.isBillingContact === true, validFrom,
        idempotency: idempotencyMeta(req, `/clients/${req.params.clientId}/contacts`),
        relationshipId: randomUUID(), auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.delete('/clients/:clientId/contacts/:contactId', requireCsrf, (req, res) => {
    const body = req.body;
    if (!hasOnlyKeys(body, new Set(['reason'])) || !validText(body.reason, 1, 1000)) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'A relationship closure reason is required.' } });
    }
    try {
      const result = crmStore.unlinkClientContact({
        actor: req.auth, clientId: req.params.clientId, contactId: req.params.contactId,
        reason: body.reason.trim(),
        idempotency: idempotencyMeta(req, `/clients/${req.params.clientId}/contacts/${req.params.contactId}`),
        auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.get('/clients', (req, res) => {
    try {
      const clients = crmStore.listClients({ actor: req.auth });
      return res.set('Cache-Control', 'no-store').json({ data: { clients } });
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.get('/clients/:clientId', (req, res) => {
    try {
      const client = crmStore.getClient({ actor: req.auth, clientId: req.params.clientId });
      if (!client) return res.status(404).json({ error: { code: 'CLIENT_NOT_FOUND', message: 'Client was not found.' } });
      return res.set('Cache-Control', 'no-store').json({ data: { client } });
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.get('/clients/:clientId/access-grants', (req, res) => {
    try {
      const grants = crmStore.listClientAccessGrants({ actor: req.auth, clientId: req.params.clientId });
      return res.set('Cache-Control', 'no-store').json({ data: { grants } });
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.post('/clients/:clientId/access-grants', requireCsrf, (req, res) => {
    const body = req.body;
    const scopes = new Set(['client.read','client.update_profile','contact.read','contact.link','activity.read','activity.create','activity.update_own','opportunity.read']);
    if (!hasOnlyKeys(body, new Set(['userId','scopes','startsAt','expiresAt','reason']))
      || typeof body.userId !== 'string' || !Array.isArray(body.scopes) || body.scopes.length < 1 || body.scopes.length > 8
      || new Set(body.scopes).size !== body.scopes.length || body.scopes.some((scope) => typeof scope !== 'string' || !scopes.has(scope))
      || (body.startsAt !== undefined && !validUtcTimestamp(body.startsAt))
      || (body.expiresAt !== undefined && !validUtcTimestamp(body.expiresAt))
      || !validText(body.reason, 1, 1000)) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The client access grant payload is invalid.' } });
    }
    const now = new Date();
    const startsAt = body.startsAt ?? null;
    const expiresAt = body.expiresAt ?? null;
    const effectiveStart = startsAt ? Date.parse(startsAt) : now.getTime();
    if ((startsAt && Date.parse(startsAt) < now.getTime()) || (expiresAt && Date.parse(expiresAt) <= effectiveStart)) {
      return res.status(422).json({ error: { code: 'INVALID_GRANT_TIME_RANGE', message: 'Grant start and expiry times are invalid.' } });
    }
    try {
      const result = crmStore.createClientAccessGrants({
        actor: req.auth, clientId: req.params.clientId, userId: body.userId, scopes: body.scopes,
        startsAt, expiresAt, reason: body.reason.trim(),
        idempotency: idempotencyMeta(req, `/clients/${req.params.clientId}/access-grants`),
        grantIds: body.scopes.map(() => randomUUID()), auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.delete('/clients/:clientId/access-grants/:grantId', requireCsrf, (req, res) => {
    const body = req.body;
    if (!hasOnlyKeys(body, new Set(['reason'])) || !validText(body.reason, 1, 1000)) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'A revocation reason is required.' } });
    }
    try {
      const result = crmStore.revokeClientAccessGrant({
        actor: req.auth, clientId: req.params.clientId, grantId: req.params.grantId,
        reason: body.reason.trim(),
        idempotency: idempotencyMeta(req, `/clients/${req.params.clientId}/access-grants/${req.params.grantId}`),
        auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.get('/workspace/members', (req, res) => {
    try {
      const members = crmStore.listWorkspaceMembers({ actor: req.auth });
      return res.set('Cache-Control', 'no-store').json({ data: { members } });
    } catch (error) { return sendError(res, error); }
  });

  router.get('/workspace/members/:userId/permission-grants', (req, res) => {
    try {
      const grants = crmStore.listWorkspacePermissionGrants({ actor: req.auth, userId: req.params.userId });
      return res.set('Cache-Control', 'no-store').json({ data: { grants } });
    } catch (error) { return sendError(res, error); }
  });

  router.post('/workspace/members/:userId/permission-grants', requireCsrf, (req, res) => {
    const body = req.body;
    const permissions = new Set(['lead.convert','lead.read.all']);
    if (!hasOnlyKeys(body, new Set(['permissions','expiresAt','reason']))
      || !Array.isArray(body.permissions) || body.permissions.length < 1 || body.permissions.length > 2
      || new Set(body.permissions).size !== body.permissions.length
      || body.permissions.some((permission) => typeof permission !== 'string' || !permissions.has(permission))
      || (body.expiresAt !== undefined && !validUtcTimestamp(body.expiresAt))
      || !validText(body.reason, 1, 1000)) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The workspace permission grant payload is invalid.' } });
    }
    const expiresAt = body.expiresAt ?? null;
    if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
      return res.status(422).json({ error: { code: 'INVALID_GRANT_EXPIRY', message: 'Grant expiry must be in the future.' } });
    }
    try {
      const result = crmStore.createWorkspacePermissionGrants({
        actor: req.auth, userId: req.params.userId, permissions: body.permissions,
        expiresAt, reason: body.reason.trim(),
        idempotency: idempotencyMeta(req, `/workspace/members/${req.params.userId}/permission-grants`),
        grantIds: body.permissions.map(() => randomUUID()), auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.delete('/workspace/members/:userId/permission-grants/:grantId', requireCsrf, (req, res) => {
    const body = req.body;
    if (!hasOnlyKeys(body, new Set(['reason'])) || !validText(body.reason, 1, 1000)) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'A revocation reason is required.' } });
    }
    try {
      const result = crmStore.revokeWorkspacePermissionGrant({
        actor: req.auth, userId: req.params.userId, grantId: req.params.grantId,
        reason: body.reason.trim(),
        idempotency: idempotencyMeta(req, `/workspace/members/${req.params.userId}/permission-grants/${req.params.grantId}`),
        auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.get('/leads', (req, res) => {
    const status = req.query.status;
    const allowedStatuses = new Set(['new','qualifying','qualified','nurture','disqualified','converted']);
    if (status !== undefined && !allowedStatuses.has(String(status))) {
      return res.status(400).json({ error: { code: 'INVALID_FILTER', message: 'The lead status filter is invalid.' } });
    }
    const limitValue = req.query.limit === undefined ? 25 : Number(req.query.limit);
    if (!Number.isSafeInteger(limitValue) || limitValue < 1 || limitValue > 100) {
      return res.status(400).json({ error: { code: 'INVALID_LIMIT', message: 'Limit must be an integer from 1 to 100.' } });
    }
    let cursor;
    if (req.query.cursor !== undefined) {
      try {
        cursor = JSON.parse(Buffer.from(String(req.query.cursor), 'base64url').toString('utf8'));
        if (!isPlainObject(cursor) || typeof cursor.createdAt !== 'string' || typeof cursor.id !== 'string') throw new Error('bad cursor');
      } catch {
        return res.status(400).json({ error: { code: 'INVALID_CURSOR', message: 'The pagination cursor is invalid.' } });
      }
    }
    const leads = crmStore.listLeads({
      workspaceId: req.auth.workspaceId,
      actorId: req.auth.actorId,
      role: req.auth.role,
      permissions: req.auth.permissions,
      status: status === undefined ? undefined : String(status),
      limit: limitValue + 1,
      afterCreatedAt: cursor?.createdAt,
      afterId: cursor?.id,
    });
    const hasMore = leads.length > limitValue;
    const page = hasMore ? leads.slice(0, limitValue) : leads;
    const last = page.at(-1);
    const nextCursor = hasMore && last
      ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, id: last.id })).toString('base64url')
      : null;
    return res.set('Cache-Control', 'no-store').json({ data: { leads: page, nextCursor } });
  });

  router.post('/leads', requireCsrf, (req, res) => {
    const body = req.body;
    const allowed = new Set(['companyName','source','needSummary','nextFollowUpAt','primaryContact']);
    if (!canCreateLead(req.auth.role)) return res.status(403).json({ error: { code: 'FORBIDDEN', message: 'This role cannot create leads.' } });
    if (!hasOnlyKeys(body, allowed)
      || !validText(body.companyName, 1, 200)
      || !LEAD_SOURCES.has(body.source)
      || (body.needSummary !== undefined && !validNullableText(body.needSummary, 4000))
      || (body.nextFollowUpAt !== undefined && !validUtcTimestamp(body.nextFollowUpAt))
      || (body.primaryContact !== undefined && !validatePrimaryContact(body.primaryContact))) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The lead payload is invalid or contains unsupported fields.' } });
    }
    try {
      const result = crmStore.createLead({
        actor: req.auth,
        payload: body,
        idempotency: idempotencyMeta(req, '/leads'),
        ids: { leadId: randomUUID(), contactId: randomUUID(), leadContactId: randomUUID(), auditId: randomUUID() },
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.post('/leads/:leadId/convert', requireCsrf, (req, res) => {
    const body = req.body;
    const allowed = new Set(['client','matchExistingClientId','createInitialOpportunity','opportunity','reason']);
    if (!hasOnlyKeys(body, allowed) || !hasOnlyKeys(body.client, new Set(['name','website']))
      || !validText(body.client.name, 1, 200)
      || (body.client.website !== undefined && body.client.website !== null
        && (typeof body.client.website !== 'string' || body.client.website.length > 2048))
      || (body.matchExistingClientId !== undefined && body.matchExistingClientId !== null && typeof body.matchExistingClientId !== 'string')
      || typeof body.createInitialOpportunity !== 'boolean'
      || !validText(body.reason, 1, 1000)) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The lead conversion payload is invalid.' } });
    }
    let websiteHost = null;
    if (body.client.website) {
      try {
        const website = new URL(body.client.website);
        if (!['http:','https:'].includes(website.protocol) || !website.hostname) throw new Error('invalid URL');
        websiteHost = website.hostname.toLowerCase();
      } catch {
        return res.status(400).json({ error: { code: 'INVALID_WEBSITE', message: 'Client website must be a valid HTTP or HTTPS URL.' } });
      }
    }
    let opportunity;
    if (body.createInitialOpportunity) {
      opportunity = body.opportunity;
      if (!hasOnlyKeys(opportunity, new Set(['name','stage','amountMinor','currency','expectedCloseDate']))
        || !validText(opportunity.name, 1, 200) || opportunity.stage !== 'discovery'
        || (opportunity.amountMinor !== undefined && opportunity.amountMinor !== null
          && (!Number.isSafeInteger(opportunity.amountMinor) || opportunity.amountMinor < 0))
        || (opportunity.currency !== undefined && opportunity.currency !== null
          && (typeof opportunity.currency !== 'string' || !/^[A-Z]{3}$/.test(opportunity.currency) || !ISO_CURRENCY_CODES.has(opportunity.currency)))
        || (opportunity.amountMinor !== undefined && opportunity.amountMinor !== null && !opportunity.currency)
        || (opportunity.expectedCloseDate !== undefined && opportunity.expectedCloseDate !== null
          && (!validDate(opportunity.expectedCloseDate)))) {
        return res.status(400).json({ error: { code: 'INVALID_OPPORTUNITY', message: 'The initial opportunity payload is invalid.' } });
      }
    } else if (body.opportunity !== undefined) {
      return res.status(400).json({ error: { code: 'INVALID_OPPORTUNITY', message: 'Opportunity details are allowed only when createInitialOpportunity is true.' } });
    }
    try {
      const result = crmStore.convertLead({
        actor: req.auth,
        leadId: req.params.leadId,
        payload: {
          client: body.client,
          websiteHost,
          matchExistingClientId: body.matchExistingClientId ?? null,
          createInitialOpportunity: body.createInitialOpportunity,
          opportunity,
          reason: body.reason.trim(),
        },
        idempotency: idempotencyMeta(req, `/leads/${req.params.leadId}/convert`),
        ids: {
          clientId: randomUUID(), opportunityId: randomUUID(), stageHistoryId: randomUUID(),
          auditLeadAuditId: randomUUID(), auditClientAuditId: randomUUID(),
          auditOpportunityAuditId: randomUUID(), outboxId: randomUUID(),
        },
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.get('/leads/:leadId', (req, res) => {
    const lead = crmStore.getLead({
      workspaceId: req.auth.workspaceId,
      actorId: req.auth.actorId,
      role: req.auth.role,
      permissions: req.auth.permissions,
      leadId: req.params.leadId,
    });
    if (!lead) return res.status(404).json({ error: { code: 'LEAD_NOT_FOUND', message: 'Lead was not found.' } });
    return res.set('Cache-Control', 'no-store').json({ data: { lead } });
  });

  router.patch('/leads/:leadId', requireCsrf, (req, res) => {
    const body = req.body;
    const allowed = new Set(['companyName','needSummary','nextFollowUpAt']);
    const version = expectedVersion(req);
    if (!version) return res.status(428).json({ error: { code: 'IF_MATCH_REQUIRED', message: 'A valid If-Match entity version is required.' } });
    if (!hasOnlyKeys(body, allowed) || Object.keys(body).length === 0
      || (body.companyName !== undefined && !validText(body.companyName, 1, 200))
      || (body.needSummary !== undefined && !validNullableText(body.needSummary, 4000))
      || (body.nextFollowUpAt !== undefined && !validUtcTimestamp(body.nextFollowUpAt))) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The lead update payload is invalid.' } });
    }
    try {
      const result = crmStore.updateLead({
        actor: req.auth, leadId: req.params.leadId, expectedVersion: version,
        changes: body, idempotency: idempotencyMeta(req, `/leads/${req.params.leadId}`), auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.post('/leads/:leadId/duplicate-check', requireCsrf, (req, res) => {
    if (!isPlainObject(req.body) || Object.keys(req.body).length !== 0) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Duplicate-check accepts an empty request object.' } });
    }
    try {
      const result = crmStore.duplicateCheckLead({ actor: req.auth, leadId: req.params.leadId });
      return res.set('Cache-Control', 'no-store').json({ data: result });
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.post('/leads/:leadId/contacts', requireCsrf, (req, res) => {
    const body = req.body;
    if (!hasOnlyKeys(body, new Set(['contactId','relationshipType','isPrimary']))
      || typeof body.contactId !== 'string'
      || !['decision_maker','billing','technical','other'].includes(body.relationshipType)
      || (body.isPrimary !== undefined && typeof body.isPrimary !== 'boolean')) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The lead/contact relationship payload is invalid.' } });
    }
    try {
      const result = crmStore.linkLeadContact({
        actor: req.auth, leadId: req.params.leadId, contactId: body.contactId,
        relationshipType: body.relationshipType, isPrimary: body.isPrimary === true,
        idempotency: idempotencyMeta(req, `/leads/${req.params.leadId}/contacts`),
        auditId: randomUUID(), relationshipId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.delete('/leads/:leadId/contacts/:contactId', requireCsrf, (req, res) => {
    const body = req.body;
    if (!hasOnlyKeys(body, new Set(['reason'])) || !validText(body.reason, 1, 1000)) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'An unlink reason is required.' } });
    }
    try {
      const result = crmStore.unlinkLeadContact({
        actor: req.auth, leadId: req.params.leadId, contactId: req.params.contactId,
        reason: body.reason.trim(),
        idempotency: idempotencyMeta(req, `/leads/${req.params.leadId}/contacts/${req.params.contactId}`),
        auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.patch('/leads/:leadId/assignment', requireCsrf, (req, res) => {
    const body = req.body;
    const version = expectedVersion(req);
    if (!version) return res.status(428).json({ error: { code: 'IF_MATCH_REQUIRED', message: 'A valid If-Match entity version is required.' } });
    if (!hasOnlyKeys(body, new Set(['assigneeUserId','reason']))
      || typeof body.assigneeUserId !== 'string' || !validText(body.reason, 1, 1000)) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'Assignee and reason are required.' } });
    }
    try {
      const result = crmStore.assignLead({
        actor: req.auth, leadId: req.params.leadId, assigneeUserId: body.assigneeUserId,
        reason: body.reason.trim(), expectedVersion: version,
        idempotency: idempotencyMeta(req, `/leads/${req.params.leadId}/assignment`), auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  router.post('/leads/:leadId/transitions', requireCsrf, (req, res) => {
    const body = req.body;
    const allowed = new Set(['toStatus','reason','qualificationOutcome','disqualificationReason','nextFollowUpAt']);
    const version = expectedVersion(req);
    const statuses = new Set(['qualifying','qualified','nurture','disqualified']);
    if (!version) return res.status(428).json({ error: { code: 'IF_MATCH_REQUIRED', message: 'A valid If-Match entity version is required.' } });
    if (!hasOnlyKeys(body, allowed) || !statuses.has(body.toStatus)
      || !validText(body.reason, 1, 1000)
      || (body.qualificationOutcome !== undefined && !validText(body.qualificationOutcome, 1, 1000))
      || (body.disqualificationReason !== undefined && !validText(body.disqualificationReason, 1, 1000))
      || (body.nextFollowUpAt !== undefined && !validUtcTimestamp(body.nextFollowUpAt))) {
      return res.status(400).json({ error: { code: 'INVALID_REQUEST', message: 'The lead transition payload is invalid.' } });
    }
    try {
      const result = crmStore.transitionLead({
        actor: req.auth, leadId: req.params.leadId, expectedVersion: version,
        toStatus: body.toStatus, reason: body.reason.trim(),
        qualificationOutcome: body.qualificationOutcome,
        disqualificationReason: body.disqualificationReason,
        nextFollowUpAt: body.nextFollowUpAt,
        idempotency: idempotencyMeta(req, `/leads/${req.params.leadId}/transitions`), auditId: randomUUID(),
      });
      return res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
    } catch (error) {
      return sendError(res, error);
    }
  });

  return router;
}
