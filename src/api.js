// JSON API used by the dashboard. All routes require the owner session (enforced in server.js).
import { q, one, logEvent, kvGet, kvSet } from './db.js';
import { cfg, integrations } from './config.js';
import { getSettings, saveSettings, DEFAULT_TEMPLATES, EMPLOYER_TYPES } from './settings.js';
import { loadContext, requalify, requalifyAll, rankContacts, isUsable, protectionMatch, prospectDecision, selectedContacts } from './engine/qualify.js';
import { compose, draftFor } from './engine/compose.js';
import { engagement } from './tracking.js';
import { runHealthCheck, healthHistory } from './health.js';
import { listContacts, updateContact, createContact, exportContacts, STATUSES } from './contacts.js';
import { brochureFor, brochureMeta, publicUrl, saveBrochure, deleteBrochure } from './brochure.js';
import { enroll, manualEnroll, readyIds, stopSequence, stopSequenceById, resumeSequence, sendState, sendTick, clearSendBlock } from './engine/outreach.js';
import { runDiscovery, importListings, lushaFillContacts, resolveIndustries, runPracticeMatchScan } from './engine/discovery.js';
import { pollReplies, referralFrom, optOutEmail } from './engine/replies.js';
import { writeXlsx } from './xlsx.js';
import * as campaigns from './engine/campaigns.js';
import * as competition from './engine/competition.js';
import { addContact, inferType } from './engine/ingest.js';
import { runJob } from './scheduler.js';
import { ingestToken, starter } from './collector.js';
import * as outlook from './integrations/outlook.js';
import * as lusha from './integrations/lusha.js';
import * as pm from './integrations/practicematch.js';
import { normName, normDomain, startOfBusinessDay, zoned } from './util.js';

const today = () => startOfBusinessDay();

/** Build list rows for many employers with 3 queries total (not 4 per employer). */
async function employerRows(list, ctx) {
  if (!list.length) return [];
  const ids = list.map((e) => e.id);
  const [openingsAll, contactsAll, seqs] = await Promise.all([
    q('SELECT * FROM openings WHERE employer_id = ANY($1::int[]) ORDER BY id', [ids]),
    q('SELECT * FROM contacts WHERE employer_id = ANY($1::int[]) ORDER BY id', [ids]),
    q(`SELECT DISTINCT ON (s.employer_id) s.*, c.full_name AS contact_name, c.email AS contact_email
         FROM sequences s JOIN contacts c ON c.id = s.contact_id
        WHERE s.employer_id = ANY($1::int[])
        ORDER BY s.employer_id, s.started_at DESC`, [ids]),
  ]);
  const group = (rows) => { const m = new Map(); for (const r of rows) { if (!m.has(r.employer_id)) m.set(r.employer_id, []); m.get(r.employer_id).push(r); } return m; };
  const opBy = group(openingsAll), ctBy = group(contactsAll);
  const seqBy = new Map(seqs.map((x) => [x.employer_id, x]));
  const postedDesc = (a, b) => (b.posted_at ? new Date(b.posted_at).getTime() : -Infinity) - (a.posted_at ? new Date(a.posted_at).getTime() : -Infinity);
  return list.map((e) => {
    const all = opBy.get(e.id) || [];
    const openings = all.filter((o) => o.active).sort(postedDesc);
    const contacts = ctBy.get(e.id) || [];
    const sel = selectedContacts(e, contacts, all, ctx);
    const chosen = sel[0] || null;
    const seq = seqBy.get(e.id) || null;
    return {
      id: e.id, name: e.name, domain: e.domain, type: e.type, city: e.city, state: e.state, sources: e.sources,
      status: e.status, bucket: e.bucket, score: e.score, reasons: e.reasons, decision: e.decision,
      firstSeen: e.first_seen, lastSignal: e.last_signal,
      openings: openings.map((o) => ({ specialty: o.specialty, role: o.role, postedAt: o.posted_at })),
      openingCount: openings.length,
      contact: chosen ? { id: chosen.id, name: chosen.full_name, title: chosen.title, email: chosen.email, more: Math.max(0, sel.length - 1) } : null,
      sequence: seq ? { status: seq.status, step: seq.step, nextAt: seq.next_at, stopReason: seq.stop_reason, replied: seq.replied, contactName: seq.contact_name } : null,
    };
  });
}

async function lushaCreditsSummary() {
  const s = await getSettings();
  const days = await lusha.dailyCreditsThisMonth();
  const balance = await lusha.accountBalance().catch((e) => ({ error: e.message }));
  const month = days.reduce((n, d) => n + d.credits, 0);
  const today = days.at(-1)?.credits || 0;
  const last7 = days.slice(-7); const avg7 = last7.length ? last7.reduce((n, d) => n + d.credits, 0) / last7.length : 0;
  const nowZ = new Date(new Date().toLocaleString('en-US', { timeZone: cfg.timezone }));
  const daysInMonth = new Date(nowZ.getFullYear(), nowZ.getMonth() + 1, 0).getDate();
  const daysLeftInMonth = daysInMonth - nowZ.getDate();
  const projected = Math.round(month + avg7 * daysLeftInMonth);
  const budget = Number(s.lusha?.monthlyCreditBudget || 0);
  const remaining = balance && !balance.error && Number.isFinite(balance.remaining) ? balance.remaining : null;
  const runway = remaining !== null && avg7 > 0 ? Math.floor(remaining / avg7) : null;
  let advice = 'On track';
  if (remaining !== null && (remaining <= 0)) advice = 'Out of credits: Lusha lookups have stopped';
  else if (runway !== null && runway < 14) advice = `Running low: about ${runway} days left at this pace. Buy more credits or lower the daily reveal limit`;
  else if (remaining !== null && balance.total && remaining / balance.total < 0.1) advice = 'Running low: under 10% of your credits left';
  else if (budget && projected > budget) advice = `On pace for about ${projected.toLocaleString()} this month, over your ${budget.toLocaleString()} budget. Consider lowering the daily reveal limit`;
  return { days, today, month, avg7: Math.round(avg7 * 10) / 10, projected, budget, dailyLimit: s.lusha?.dailyRevealLimit, balance, runway, advice };
}

export const routes = {
  // Sidebar badges + status on every screen; the 40-row "today" list only when the Today page asks (?fresh=1).
  'GET /api/overview': async ({ query }) => {
    const wantFresh = query.fresh === '1';
    const [s, counts, freshRows, freshCountRow, lastRun, lastScan, st, dueRow, totals, campaign, compout, competitionRow, credits, ctxAll] = await Promise.all([
      getSettings(),
      q('SELECT bucket, count(*) AS n FROM employers GROUP BY bucket').then((rows) => Object.fromEntries(rows.map((r) => [r.bucket, Number(r.n)]))),
      wantFresh ? q(`SELECT * FROM employers WHERE (first_seen >= $1 OR last_signal >= $1) AND bucket <> 'suppressed' ORDER BY score DESC NULLS LAST LIMIT 40`, [today()]) : Promise.resolve([]),
      one(`SELECT least(count(*), 40) AS n FROM employers WHERE (first_seen >= $1 OR last_signal >= $1) AND bucket <> 'suppressed'`, [today()]),
      one(`SELECT * FROM job_runs WHERE job = 'discovery' ORDER BY started_at DESC LIMIT 1`),
      one(`SELECT * FROM job_runs WHERE job = 'pm-scan' ORDER BY started_at DESC LIMIT 1`),
      sendState(),
      one(`SELECT count(*) AS n FROM sequences WHERE status = 'active' AND next_at <= now() AND campaign_id IS NULL`),
      one(`SELECT (SELECT count(*) FROM employers) AS employers, (SELECT count(*) FROM contacts) AS contacts,
      (SELECT count(*) FROM sequences WHERE status = 'active') AS active, (SELECT count(*) FROM replies) AS replies,
      (SELECT count(*) FROM replies WHERE NOT handled) AS unhandled, 0 AS campaign, (SELECT count(*) FROM suppressions WHERE kind = 'email' AND reason = 'Opted out') AS optouts, (SELECT count(*) FROM tasks WHERE NOT done) AS tasks`),
      campaigns.pendingCount().catch(() => 0),
      campaigns.competitionPending().catch(() => 0),
      one(`SELECT count(DISTINCT c.id) AS n FROM competitor_clients c JOIN competitor_jobs j ON j.client_id = c.id AND j.active WHERE c.status = 'pending'`).catch(() => ({ n: 0 })),
      lusha.creditsUsed(),
      wantFresh ? loadContext() : Promise.resolve(null),
    ]);
    return {
      now: new Date(), timezone: cfg.timezone, counts, freshCount: Number(freshCountRow.n), fresh: wantFresh ? await employerRows(freshRows, ctxAll) : null,
      lastRun, lastScan, send: { ...st, settings: undefined, due: Number(dueRow.n) }, totals: { ...Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, Number(v)])), campaign, compout, competition: Number(competitionRow.n) },
      credits, budget: s.lusha.monthlyCreditBudget,
      mode: { supervised: s.supervised, paused: s.paused, dryRun: cfg.dryRun, threshold: s.threshold, autoEnroll: s.autoEnroll },
    };
  },

  /* ---------- competition ---------- */
  'GET /api/competition': async () => {
    const b = await competition.board();
    // Where each revealed person is in Competition Outreach, so the board can point to them.
    try {
      const camp = await campaigns.getCampaign('competition');
      const cb = camp ? await campaigns.campaignBoard(camp.id) : null;
      const stageBy = new Map((cb?.rows || []).map((r) => [String(r.email || '').toLowerCase(), r.stage]));
      for (const c of b.clients) for (const p of c.people || []) p.stage = p.email ? stageBy.get(p.email.toLowerCase()) || null : null;
    } catch { /* board still shows the people */ }
    return b;
  },
  'POST /api/competition/competitors': async ({ body }) => {
    const c = await competition.addCompetitor(String(body.url || ''), body.name ? String(body.name).slice(0, 80) : '');
    competition.scanCompetitor(c.id).catch((e) => console.error('[competition] first scan', e.message));
    return { ok: true, message: `${c.name} added. Its job board is being read now; jobs and likely clients appear here over the next few minutes, then every morning.` };
  },
  'PUT /api/competition/competitors/:id': async ({ params, body }) => {
    const c = await one('SELECT * FROM competitors WHERE id = $1', [Number(params.id)]);
    if (!c) throw httpError(404, 'Competitor not found');
    await q('UPDATE competitors SET name = $2, url = $3, active = $4 WHERE id = $1', [c.id, String(body.name ?? c.name).trim().slice(0, 80) || c.name, String(body.url ?? c.url).trim() || c.url, body.active === undefined ? c.active : Boolean(body.active)]);
    return { ok: true, message: body.active === false ? `${c.name} won't be scanned.` : 'Saved.' };
  },
  'DELETE /api/competition/competitors/:id': async ({ params }) => {
    await q('DELETE FROM competitors WHERE id = $1', [Number(params.id)]);
    return { ok: true, message: 'Competitor removed with its jobs. Clients already in your pipeline stay there.' };
  },
  'POST /api/competition/competitors/:id/scan': async ({ params }) => {
    const id = Number(params.id);
    if (competition.scanning.has(id)) return { ok: true, message: 'Already scanning. Results appear as it goes.' };
    competition.scanning.add(id);
    competition.scanCompetitor(id).catch((e) => console.error('[competition] scan', e.message)).finally(() => competition.scanning.delete(id));
    return { ok: true, message: 'Scan started. New jobs and clients appear here in a few minutes.' };
  },
  'POST /api/competition/clients/:id': async ({ params, body }) => competition.decide(Number(params.id), body.action || null, { name: body.name, domain: body.domain }),
  'POST /api/competition/clients/:id/website': async ({ params }) => {
    const cl = await competition.findWebsite(Number(params.id));
    return cl?.domain ? { ok: true, domain: cl.domain, message: `Found ${cl.domain}` } : { ok: false, message: "Couldn't find a website online. Add it with Edit." };
  },
  'POST /api/competition/websites': async () => {
    competition.fillWebsites(60).catch((e) => console.error('[competition] websites', e.message));
    return { ok: true, message: 'Looking up missing websites. They fill in over the next few minutes.' };
  },
  'POST /api/competition/clients/:id/contacts': async ({ params }) => competition.findContacts(Number(params.id)),
  'POST /api/competition/clients/:id/reveal': async ({ params, body }) => competition.reveal(Number(params.id), body.ids),
  'POST /api/competition/jobs/:id/client': async ({ params, body }) => {
    const name = String(body.name || '').trim();
    if (!name) throw httpError(400, 'Type the client name.');
    return competition.assignJob(Number(params.id), name, body.domain);
  },
  'PUT /api/competition/settings': async ({ body }) => {
    const cur = await competition.compSettings();
    const next = { scanTime: /^\d{1,2}:\d{2}$/.test(body.scanTime || '') ? body.scanTime : cur.scanTime, researchPerRun: Math.max(0, Math.min(300, Number(body.researchPerRun ?? cur.researchPerRun))), autoScan: body.autoScan === undefined ? cur.autoScan : Boolean(body.autoScan) };
    await kvSet('competition_settings', next);
    return { ok: true, message: 'Saved.' };
  },

  /* ---------- client campaigns (CommonSpirit MSA) ---------- */
  'GET /api/campaigns/:id': async ({ params }) => {
    const camp = await campaigns.getCampaign(params.id);
    if (!camp) throw httpError(404, 'Campaign not found');
    const b = await campaigns.campaignBoard(camp.id);
    campaigns.setPendingFromBoard(b);
    const outlookConn = await outlook.connection();
    const st = await getSettings();
    return { ...b, outlookConnected: outlookConn.connected, dryRun: cfg.dryRun, gaps: [st.followupGap1Days, st.followupGap2Days], sendDays: st.sendDays, sendWindow: [st.sendWindowStart, st.sendWindowEnd] };
  },
  'POST /api/campaigns/:id/templatePreview': async ({ params, body }) => {
    const camp = await campaigns.getCampaign(params.id);
    const key = camp.templates[body.key] ? body.key : 'initial_opening';
    const step = key === 'followup_1' ? 1 : key === 'followup_2' ? 2 : 0;
    const templates = { ...camp.templates, [key]: { ...camp.templates[key], subject: String(body.subject ?? camp.templates[key].subject), body: String(body.body ?? camp.templates[key].body) } };
    const s = await getSettings();
    // A real person from the list when there is one, otherwise sample details
    const b = await campaigns.campaignBoard(camp.id);
    const real = b.rows.find((r) => r.openings.length && r.firstName) || b.rows.find((r) => r.openings.length) || null;
    let emp; let contact; let openings; let sample;
    if (real) {
      emp = await one('SELECT * FROM employers WHERE id = $1', [real.employerId]);
      contact = await one('SELECT * FROM contacts WHERE id = $1', [real.contactId]);
      openings = await q('SELECT * FROM openings WHERE employer_id = $1', [emp.id]);
      sample = `${contact.full_name || contact.email}, ${emp.name}`;
    } else {
      emp = { id: 0, name: 'Dignity Health St. Rose Dominican', city: 'Henderson', state: 'NV' };
      contact = { email: 'amy.clem@dignityhealth.org', first_name: 'Amy' };
      openings = [{ active: true, specialty: 'Hospitalist', role: 'Physician', city: 'Henderson', state: 'NV', posted_at: new Date().toISOString(), contact_email: 'amy.clem@dignityhealth.org' }];
      sample = 'Amy Clem, Dignity Health St. Rose Dominican (sample)';
    }
    if (key === 'initial_general') openings = [];
    const bro = await brochureFor(step, s, { lineOnly: true });
    const m = compose({ ...emp, drafts: {} }, contact, openings, step, { ...s, templates }, bro, { client: camp.client });
    return { subject: m.subject, html: m.html, missing: m.missing, attachment: m.attachment, sample };
  },
  'PUT /api/campaigns/:id': async ({ params, body }) => {
    const camp = await campaigns.getCampaign(params.id);
    if (!camp) throw httpError(404, 'Campaign not found');
    const name = String(body.name ?? camp.name).trim().slice(0, 80) || camp.name;
    const client = String(body.client ?? camp.client).trim().slice(0, 80) || camp.client;
    const family = String(body.family ?? camp.family).slice(0, 20000);
    if (!campaigns.isCompetition(camp) && !campaigns.parseFamily(family).names.length && !campaigns.parseFamily(family).domains.length) throw httpError(400, 'Add at least one entity name or domain.');
    const templates = { ...camp.templates };
    const defaults = await campaigns.defaultTemplates(camp);
    if (body.resetTemplate && defaults[body.resetTemplate]) templates[body.resetTemplate] = defaults[body.resetTemplate];
    for (const [k, v] of Object.entries(body.templates || {})) if (templates[k]) templates[k] = { ...templates[k], subject: String(v.subject ?? templates[k].subject).slice(0, 300), body: String(v.body ?? templates[k].body).slice(0, 20000) };
    const settings = { ...camp.settings, ...(body.settings || {}) };
    settings.approveFollowUps = settings.approveFollowUps !== false;
    settings.defaultSteps = Math.max(1, Math.min(3, Number(settings.defaultSteps) || 3));
    settings.goFirst = settings.goFirst !== false;
    const active = body.active === undefined ? camp.active : Boolean(body.active);
    await q('UPDATE campaigns SET name = $2, client = $3, family = $4, templates = $5::jsonb, settings = $6::jsonb, active = $7 WHERE id = $1',
      [camp.id, name, client, family, JSON.stringify(templates), JSON.stringify(settings), active]);
    return { ok: true, message: body.active !== undefined ? (active ? 'Campaign sending is on.' : 'Campaign paused: nothing will send until you turn it back on.') : 'Campaign saved.' };
  },
  'POST /api/campaigns/:id/approve': async ({ params, body }) => {
    const emails = (body.emails || []).map(String).filter(Boolean);
    if (!emails.length) throw httpError(400, 'Tick at least one person.');
    const steps = body.stepsByEmail && typeof body.stepsByEmail === 'object'
      ? Object.fromEntries(Object.entries(body.stepsByEmail).map(([k, v]) => [String(k).toLowerCase(), Number(v)])) : body.steps;
    const r = await campaigns.approvePeople(params.id, emails, steps);
    return { ok: true, message: `${r.queued} approved and queued${r.skipped.length ? `. Not queued: ${r.skipped.join('; ')}` : ''}.` };
  },
  'POST /api/campaigns/:id/editing': async ({ params, body }) => {
    const s = await campaigns.setEditing(Number(params.id), Number(body.seqId), body.on !== false);
    return { ok: true, step: s.step, message: body.on !== false ? 'Paused: this email won\'t send until you save or cancel.' : 'Resumed: it will send in its turn.' };
  },
  'POST /api/campaigns/:id/steps': async ({ params, body }) => {
    const n = await campaigns.setSteps(Number(params.id), Number(body.seqId), Number(body.steps));
    return { ok: true, message: n === 1 ? 'Initial email only.' : n === 2 ? 'Initial email + follow-up 1.' : 'All 3 emails.' };
  },
  'POST /api/campaigns/:id/approveFollowUps': async ({ params, body }) => {
    const n = await campaigns.approveFollowUps(Number(params.id), (body.seqIds || []).map(Number));
    return { ok: true, message: `${n} follow-up${n === 1 ? '' : 's'} approved.` };
  },
  'POST /api/campaigns/:id/skip': async ({ params, body }) => {
    const n = await campaigns.setDecision(Number(params.id), (body.emails || []).map(String), 'skipped', String(body.note || '').slice(0, 300) || null);
    return { ok: true, message: `${n} skipped. They won't be emailed by this campaign.` };
  },
  'POST /api/campaigns/:id/unskip': async ({ params, body }) => {
    await campaigns.setDecision(Number(params.id), (body.emails || []).map(String), null, null);
    return { ok: true, message: 'Moved back to To review.' };
  },
  'POST /api/campaigns/:id/stop': async ({ params, body }) => {
    const s = await one('SELECT * FROM sequences WHERE id = $1 AND campaign_id = $2', [Number(body.seqId), Number(params.id)]);
    if (!s) throw httpError(404, 'Not found');
    await stopSequenceById(s.id, 'Stopped by owner');
    return { ok: true, message: 'Stopped. No more campaign emails to this person.' };
  },
  'POST /api/campaigns/:id/checkOutlook': async ({ params, body }) => {
    const camp = await campaigns.getCampaign(params.id);
    let emails = (body.emails || []).map((e) => String(e).toLowerCase());
    if (!emails.length) {
      const b = await campaigns.campaignBoard(camp.id);
      emails = b.rows.filter((r) => ['review', 'followup'].includes(r.stage) && (!r.checkedAt || Date.now() - new Date(r.checkedAt) > 864e5)).map((r) => r.email);
    }
    const batch = emails.slice(0, 40);
    let found = 0; let errors = 0; let lastErr = '';
    for (const e of batch) {
      try { const r = await campaigns.checkOutlook(camp.id, e); if (r.summary.total) found++; } catch (err) { errors++; lastErr = err.message; if (/not connected/i.test(err.message)) break; }
    }
    if (errors && errors === batch.length) throw httpError(502, `Couldn't search Outlook: ${lastErr}`);
    const left = emails.length - batch.length;
    return { ok: true, message: `Checked ${batch.length - errors} in Outlook: ${found} with earlier emails.${left > 0 ? ` ${left} more to check: click again.` : ''}` };
  },
  'GET /api/campaigns/:id/history': async ({ params, query }) => {
    const camp = await campaigns.getCampaign(params.id);
    const email = String(query.email || '').toLowerCase();
    if (!email) throw httpError(400, 'Which email?');
    return campaigns.emailHistory(camp.id, email, { refresh: query.refresh === '1' });
  },
  'GET /api/campaigns/:id/preview': async ({ params, query }) => {
    const camp = await campaigns.getCampaign(params.id);
    const email = String(query.email || '').toLowerCase();
    const step = Math.max(0, Math.min(2, Number(query.step) || 0));
    const b = await campaigns.campaignBoard(camp.id);
    const row = b.rows.find((r) => r.email === email);
    if (!row) throw httpError(404, 'Not on the list');
    const emp = await one('SELECT * FROM employers WHERE id = $1', [row.employerId]);
    const contact = await one('SELECT * FROM contacts WHERE id = $1', [row.contactId]);
    const openings = await q('SELECT * FROM openings WHERE employer_id = $1', [emp.id]);
    const s = await getSettings();
    const inputs = await campaigns.composeInputs(camp, email);
    const bro = await brochureFor(step, s, { lineOnly: true });
    const m = compose({ ...emp, drafts: inputs.drafts }, contact, openings, step, { ...s, templates: inputs.templates }, bro, inputs.extra);
    const draft = draftFor({ ...emp, drafts: inputs.drafts }, contact, openings, step, { ...s, templates: inputs.templates }, inputs.extra);
    return { subject: m.subject, html: m.html, body: m.body, missing: m.missing, edited: m.edited, draft, to: contact.email, step };
  },
  'PUT /api/campaigns/:id/draft': async ({ params, body }) => {
    if (!String(body.body || '').trim()) throw httpError(400, 'The email is empty.');
    await campaigns.saveDraft(Number(params.id), String(body.email), Number(body.step) || 0, body);
    return { ok: true, message: 'Saved for this person.' };
  },
  // One email for many people at once (the To review selection). {{first_name}} still fills in per person.
  'PUT /api/campaigns/:id/drafts': async ({ params, body }) => {
    const emails = [...new Set((body.emails || []).map((e) => String(e).toLowerCase()).filter(Boolean))];
    if (!emails.length) throw httpError(400, 'Select at least one person.');
    const step = Math.max(0, Math.min(2, Number(body.step) || 0));
    if (body.reset) {
      for (const e of emails) await campaigns.saveDraft(Number(params.id), e, step, null);
      return { ok: true, message: `Back to the campaign template for ${emails.length} ${emails.length === 1 ? 'person' : 'people'}.` };
    }
    if (!String(body.body || '').trim()) throw httpError(400, 'The email is empty.');
    for (const e of emails) await campaigns.saveDraft(Number(params.id), e, step, body);
    return { ok: true, message: `Saved for ${emails.length} ${emails.length === 1 ? 'person' : 'people'}.` };
  },
  'DELETE /api/campaigns/:id/draft': async ({ params, body }) => {
    await campaigns.saveDraft(Number(params.id), String(body.email), Number(body.step) || 0, null);
    return { ok: true, message: 'Back to the campaign template.' };
  },

  'GET /api/employers': async ({ query }) => {
    const bucket = query.bucket || 'review';
    const search = (query.q || '').trim();
    const rows = await q(`SELECT * FROM employers WHERE bucket = $1 AND ($2 = '' OR name ILIKE '%' || $2 || '%' OR domain ILIKE '%' || $2 || '%')
                          ORDER BY last_signal DESC LIMIT 300`, [bucket, search]);
    const [countRows, ctx] = await Promise.all([q('SELECT bucket, count(*) AS n FROM employers GROUP BY bucket'), loadContext()]);
    const counts = Object.fromEntries(countRows.map((r) => [r.bucket, Number(r.n)]));
    return { counts, employers: await employerRows(rows, ctx) };
  },

  // Owner's manual enroll of one contact the app blocks as a protected-client match.
  'POST /api/employers/:id/contacts/:cid/manual-enroll': async ({ params }) => {
    const c = await manualEnroll(Number(params.id), Number(params.cid));
    return { ok: true, message: `Manually enrolled. First email to ${c.email} goes out in the next send window.` };
  },

  'GET /api/employers/:id': async ({ params }) => {
    const e = await one('SELECT * FROM employers WHERE id = $1', [params.id]);
    if (!e) throw httpError(404, 'Employer not found');
    const s = await getSettings();
    const ctx = await loadContext();
    const [openings, contacts, seqs, messages, replies, events] = await Promise.all([
      q('SELECT * FROM openings WHERE employer_id = $1 ORDER BY active DESC, posted_at DESC NULLS LAST', [e.id]),
      q('SELECT * FROM contacts WHERE employer_id = $1 ORDER BY id', [e.id]),
      q('SELECT * FROM sequences WHERE employer_id = $1 ORDER BY started_at DESC', [e.id]),
      q(`SELECT m.id, m.step, m.to_email, m.subject, m.status, m.error, m.sent_at,
          (SELECT min(at) FROM email_events x WHERE x.message_id = m.id AND x.kind = 'open' AND NOT x.machine) AS opened_at,
          (SELECT min(at) FROM email_events x WHERE x.message_id = m.id AND x.kind = 'click' AND NOT x.machine) AS clicked_at
        FROM messages m WHERE m.employer_id = $1 ORDER BY m.sent_at`, [e.id]),
      q('SELECT * FROM replies WHERE employer_id = $1 ORDER BY received_at', [e.id]),
      q('SELECT at, text FROM events WHERE employer_id = $1 ORDER BY at DESC LIMIT 100', [e.id]),
    ]);
    const mode = s.multiContact || 'separate';
    const selected = selectedContacts(e, contacts, openings, ctx);
    const inSeq = new Map();
    for (const q2 of seqs) for (const cid of [q2.contact_id, ...(q2.cc_contact_ids || [])]) if (!inSeq.has(cid)) inSeq.set(cid, q2);
    const name = (c) => c.full_name || c.email;
    // Previews: the next email of each running sequence, or what enrolling would send to the selected contacts
    const previews = [];
    const bro = {}; for (const st of [0, 1, 2]) bro[st] = await brochureFor(st, s, { lineOnly: true });
    const running = seqs.filter((x) => x.status === 'active' || x.status === 'paused');
    const group = (list) => { const n = list.map((c) => c.first_name).filter(Boolean); return n.length === list.length ? (n.length === 2 ? n.join(' and ') : `${n.slice(0, -1).join(', ')} and ${n.at(-1)}`) : 'there'; };
    {
      for (const sq of running) {
        const list = [sq.contact_id, ...(sq.cc_contact_ids || [])].map((id) => contacts.find((c) => c.id === id)).filter(Boolean);
        const who = list.length > 1 ? { ...list[0], email: null, first_name: group(list) } : list[0];
        const camp = sq.campaign_id ? await campaigns.getCampaign(sq.campaign_id) : null;
        const inputs = camp ? await campaigns.composeInputs(camp, list[0]?.email || '') : null;
        const m = inputs ? compose({ ...e, drafts: inputs.drafts }, who, openings, sq.step, { ...s, templates: inputs.templates }, bro[sq.step], inputs.extra) : compose(e, who, openings, sq.step, s, bro[sq.step]);
        previews.push({ to: list.map((c) => c.email).join(', '), names: list.map(name).join(', '), status: sq.status, nextAt: sq.next_at, stopReason: sq.stop_reason, sequence: camp ? camp.name : 'PracticeMatch outreach', ...m });
      }
    }
    // Ticked contacts with no sequence yet: what their first email will say (competitor clients: approved in Competition Outreach).
    const isComp = ctx.competitionEmployers?.has(e.id);
    const fresh = isComp ? [] : selected.filter((c) => !inSeq.has(c.id) && c.email);
    const queued = running.length ? 'queued' : null;
    if (mode === 'together' && fresh.length > 1) previews.push({ to: fresh.map((c) => c.email).join(', '), names: fresh.map(name).join(', '), queued, ...compose(e, { ...fresh[0], email: null, first_name: group(fresh) }, openings, 0, s, bro[0]) });
    else if (!(mode === 'single' && running.length)) for (const c of (mode === 'single' ? fresh.slice(0, 1) : fresh)) previews.push({ to: c.email, names: name(c), queued, ...compose(e, c, openings, 0, s, bro[0]) });
    const preview = previews[0] || null;
    return {
      employer: { ...e, notes: e.notes },
      openings, messages, replies, events, preview, previews, mode, competition: Boolean(isComp),
      seqs: seqs.map((x) => ({ ...x, contactNames: [x.contact_id, ...(x.cc_contact_ids || [])].map((id) => contacts.find((c) => c.id === id)).filter(Boolean).map(name).join(', ') })),
      contacts: contacts.map((c) => {
        const usable = isUsable(c, ctx);
        const email = (c.email || '').toLowerCase();
        const why = usable ? null : !c.email ? 'No email address' : c.bad ? 'Said they are the wrong contact, or the email bounced'
          : ctx.suppressedEmails.has(email) ? 'Opted out or bounced (on the suppression list)'
            : ctx.suppressedDomains.has(email.split('@')[1]) ? 'Domain is on the suppression list' : 'Title is outside your contact title priority list';
        const postings = openings.filter((o) => (o.contact_email || '').toLowerCase() === email).map((o) => `${o.specialty} ${o.role}`);
        return { ...c, usable, unusableReason: why, selected: selected.some((x) => x.id === c.id), inSequence: inSeq.has(c.id) ? inSeq.get(c.id).status : null, postings };
      }),
    };
  },

  // Preview the email one contact gets: their next email if they are in a sequence, otherwise email one.
  'GET /api/employers/:id/contacts/:cid/preview': async ({ params }) => {
    const e = await one('SELECT * FROM employers WHERE id = $1', [Number(params.id)]);
    if (!e) throw httpError(404, 'Employer not found');
    const c = await one('SELECT * FROM contacts WHERE id = $1 AND employer_id = $2', [Number(params.cid), e.id]);
    if (!c) throw httpError(404, 'Contact not found');
    const s = await getSettings();
    const openings = await q('SELECT * FROM openings WHERE employer_id = $1', [e.id]);
    const sq = await one(`SELECT step, status, next_at, campaign_id FROM sequences WHERE employer_id = $1 AND $2 = ANY(contact_id || coalesce(cc_contact_ids, '{}'::int[]))
                          ORDER BY (status IN ('active', 'paused')) DESC, started_at DESC LIMIT 1`, [e.id, c.id]);
    const step = sq && ['active', 'paused'].includes(sq.status) ? sq.step : 0;
    const done = sq && !['active', 'paused'].includes(sq.status);
    const bro = await brochureFor(step, s, { lineOnly: true });
    // Competitor client: anyone not running a PracticeMatch sequence gets the Competition Outreach emails
    const ctx = await loadContext();
    const prospectSeq = sq && !sq.campaign_id && ['active', 'paused'].includes(sq.status);
    const camp = sq?.campaign_id ? await campaigns.getCampaign(sq.campaign_id) : (ctx.competitionEmployers.has(e.id) && !prospectSeq ? await campaigns.getCampaign('competition') : null);
    let m;
    if (camp) { const inputs = await campaigns.composeInputs(camp, c.email); m = compose({ ...e, drafts: inputs.drafts }, c, openings, step, { ...s, templates: inputs.templates }, bro, inputs.extra); }
    else m = compose(e, c, openings, step, s, bro);
    return { contactId: c.id, step, status: sq?.status || null, nextAt: sq?.next_at || null, finished: !!done, sequence: camp ? camp.name : 'PracticeMatch outreach', ...m };
  },

  'GET /api/employers/:id/draft': async ({ params, query }) => {
    const e = await one('SELECT * FROM employers WHERE id = $1', [Number(params.id)]);
    if (!e) throw httpError(404, 'Employer not found');
    const step = [0, 1, 2].includes(Number(query.step)) ? Number(query.step) : 0;
    const [openings, contacts] = await Promise.all([q('SELECT * FROM openings WHERE employer_id = $1', [e.id]), q('SELECT * FROM contacts WHERE employer_id = $1', [e.id])]);
    const ctx = await loadContext();
    const c = selectedContacts(e, contacts, openings, ctx)[0] || contacts[0] || {};
    return { step, ...draftFor(e, c, openings, step, await getSettings()) };
  },
  'PUT /api/employers/:id/draft': async ({ params, body }) => {
    const id = Number(params.id); const step = String([0, 1, 2].includes(Number(body.step)) ? Number(body.step) : 0);
    const subject = String(body.subject || '').trim().slice(0, 300); const text = String(body.body || '').trim().slice(0, 20000);
    if (!text) throw httpError(400, 'The email body is empty.');
    await q(`UPDATE employers SET drafts = jsonb_set(coalesce(drafts, '{}'::jsonb), ARRAY[$2], $3::jsonb) WHERE id = $1`, [id, step, JSON.stringify({ subject, body: text, at: new Date() })]);
    await logEvent(id, `Email ${Number(step) === 0 ? 'one' : `follow-up ${step}`} edited by owner`);
    return { ok: true, message: 'Email saved for this client' };
  },
  'DELETE /api/employers/:id/draft': async ({ params, query }) => {
    await q(`UPDATE employers SET drafts = drafts - $2 WHERE id = $1`, [Number(params.id), String(Number(query.step) || 0)]);
    return { ok: true, message: 'Back to the template' };
  },
  'POST /api/employers/:id/action': async ({ params, body }) => {
    const id = Number(params.id);
    const e = await one('SELECT * FROM employers WHERE id = $1', [id]);
    if (!e) throw httpError(404, 'Employer not found');
    const a = body.action;
    const setDecision = async (d, text) => { await q('UPDATE employers SET decision = $2 WHERE id = $1', [id, d]); await logEvent(id, text); };
    switch (a) {
      case 'approve': await setDecision('approved', 'Approved by owner'); break;
      case 'hold': await setDecision('held', 'Held for review by owner'); break;
      case 'suppress': await setDecision('suppressed', 'Suppressed by owner'); await stopSequence(id, 'Suppressed by owner'); break;
      case 'unsuppress': await setDecision(null, 'Restored by owner'); break;
      case 'recontact': await setDecision('recontact', 'Cleared for a new outreach attempt'); break;
      case 'rename': {
        const name = String(body.name || '').trim().slice(0, 200);
        if (!name) throw httpError(400, 'Enter a name.');
        await q('UPDATE employers SET name = $2, norm_name = $3 WHERE id = $1', [id, name, normName(name)]);
        await logEvent(id, `Renamed from "${e.name}" to "${name}"`);
        break;
      }
      case 'sendFirst': {
        // Approve if needed, enroll if not in outreach yet, put this client's next email at the front of the line
        const active = await one(`SELECT count(*)::int AS n FROM sequences WHERE employer_id = $1 AND status = 'active'`, [id]);
        if (!active.n) {
          if (e.decision !== 'approved' && e.decision !== 'recontact') await setDecision('approved', 'Approved by owner (send first)');
          await requalify(id);
          await enroll(id);
        }
        await q(`UPDATE sequences SET priority = 1, next_at = LEAST(coalesce(next_at, now()), now()) WHERE employer_id = $1 AND status = 'active'`, [id]);
        await logEvent(id, 'Moved to the front of the send line by owner');
        const r = await sendTick({ force: true });
        return { ok: true, message: r.sent ? `Sent now to ${r.to}.` : `First in line. ${/window|limit|cap|blocked|Outlook/i.test(r.reason || '') ? `It goes out as soon as sending opens (${r.reason}).` : 'It goes out next.'}` };
      }
      case 'enroll': { const c = await enroll(id); return { ok: true, message: `Enrolled. First email to ${c.email} goes out in the next send window.` }; }
      case 'pause': await stopSequence(id, 'Paused by owner', 'paused'); break;
      case 'resume': await clearSendBlock(); await resumeSequence(id); break;
      case 'choose': {
        const c = await one('SELECT id FROM contacts WHERE id = $1 AND employer_id = $2', [body.contactId, id]);
        if (!c) throw httpError(400, 'That contact does not belong to this employer');
        await q('UPDATE employers SET selected_contact_id = $2, selected_contact_ids = ARRAY[$2]::int[] WHERE id = $1', [id, c.id]);
        break;
      }
      case 'chooseMany': {
        const ids = (Array.isArray(body.contactIds) ? body.contactIds : []).map(Number).filter(Number.isInteger);
        const valid = (await q('SELECT id FROM contacts WHERE employer_id = $1 AND id = ANY($2::int[])', [id, ids])).map((r) => r.id);
        const ordered = ids.filter((x) => valid.includes(x));
        await q('UPDATE employers SET selected_contact_ids = $2::int[], selected_contact_id = $3 WHERE id = $1', [id, ordered, ordered[0] || null]);
        if (e.bucket === 'outreach' && ordered.length) await q(`UPDATE employers SET decision = 'recontact' WHERE id = $1`, [id]);
        break;
      }
      case 'protect':
        await q(`INSERT INTO protected_accounts (name, norm_name, domain) VALUES ($1, $2, $3) ON CONFLICT (norm_name) DO NOTHING`, [e.name, e.norm_name, e.domain]);
        await logEvent(id, 'Marked as a current client (protected)');
        await stopSequence(id, 'Marked as current client');
        break;
      case 'note': {
        const text = String(body.text || '').trim().slice(0, 2000);
        if (text) { await q(`UPDATE employers SET notes = notes || $2::jsonb WHERE id = $1`, [id, JSON.stringify([{ at: new Date(), text }])]); await logEvent(id, 'Note added'); }
        break;
      }
      case 'enrich': {
        if (!cfg.lushaApiKey) throw httpError(400, 'Add LUSHA_API_KEY in Railway to use Lusha.');
        const sum = { lushaRevealed: 0, newContacts: 0, notes: [], touched: new Set() };
        await lushaFillContacts(await getSettings(), await loadContext(), sum, [id]);
        await requalify(id);
        return { ok: true, message: sum.lushaRevealed ? `Lusha added ${sum.lushaRevealed} contact(s).` : (sum.notes[0] || 'Lusha found no new matching contacts.') };
      }
      case 'addContact': {
        const email = String(body.email || '').trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw httpError(400, 'Enter a valid email address.');
        const name = String(body.name || '').trim();
        const r = await addContact(id, { fullName: name || email, firstName: name.split(' ')[0] || '', lastName: name.split(' ').slice(1).join(' '), title: body.title || 'Added by owner', email }, 'Referral');
        await q('UPDATE employers SET selected_contact_id = $2, selected_contact_ids = array_append(selected_contact_ids, $2) WHERE id = $1', [id, r.contact.id]);
        await logEvent(id, `Contact added by owner: ${email}`);
        break;
      }
      default: throw httpError(400, `Unknown action ${a}`);
    }
    await requalify(id);
    return { ok: true };
  },

  'POST /api/queue/bulk': async ({ body }) => {
    let n = 0;
    if (body.action === 'approveClean') {
      const rows = await q(`SELECT id FROM employers WHERE bucket = 'review' AND status = 'qualified' AND decision IS NULL`);
      for (const { id } of rows) { await q(`UPDATE employers SET decision = 'approved' WHERE id = $1`, [id]); await logEvent(id, 'Approved by owner (bulk)'); await requalify(id); n++; }
      return { ok: true, message: `${n} approved. They're in Ready; enroll them when you're set.` };
    }
    if (body.action === 'enrollReady') {
      for (const { id } of await readyIds()) { try { await enroll(id); n++; } catch { /* skip */ } }
      return { ok: true, message: `${n} enrolled.` };
    }
    throw httpError(400, 'Unknown bulk action');
  },

  'GET /api/outreach': async () => {
    const st = await sendState();
    const due = await q(`SELECT s.*, e.name, c.full_name, c.email FROM sequences s JOIN employers e ON e.id = s.employer_id JOIN contacts c ON c.id = s.contact_id
                         WHERE s.status = 'active' AND s.next_at <= now() AND s.campaign_id IS NULL ORDER BY s.priority DESC, s.step DESC, s.next_at LIMIT 2000`);
    const upcoming = await q(`SELECT s.*, e.name, c.full_name FROM sequences s JOIN employers e ON e.id = s.employer_id JOIN contacts c ON c.id = s.contact_id
                              WHERE s.status = 'active' AND s.next_at > now() AND s.campaign_id IS NULL ORDER BY s.next_at LIMIT 2000`);
    const stopped = await q(`SELECT s.*, e.name FROM sequences s JOIN employers e ON e.id = s.employer_id WHERE s.status <> 'active' AND s.campaign_id IS NULL ORDER BY s.started_at DESC LIMIT 500`);
    const counts = await q(`SELECT step, count(*) FILTER (WHERE status = 'active' AND next_at <= now())::int AS due, count(*) FILTER (WHERE status = 'active' AND next_at > now())::int AS scheduled
                            FROM sequences WHERE campaign_id IS NULL GROUP BY step ORDER BY step`);
    const sentBy = await q(`SELECT step, count(*)::int AS n FROM messages WHERE status = 'sent' GROUP BY step`);
    const stoppedTotal = (await one(`SELECT count(*)::int AS n FROM sequences WHERE status <> 'active' AND campaign_id IS NULL`)).n;
    const log = await q(`SELECT m.id, m.employer_id, e.name, m.to_email, m.subject, m.status, m.error, m.step, m.sent_at, EXISTS (SELECT 1 FROM email_events x WHERE x.message_id = m.id AND x.kind = 'open' AND NOT x.machine) AS opened, EXISTS (SELECT 1 FROM email_events x WHERE x.message_id = m.id AND x.kind = 'click' AND NOT x.machine) AS clicked FROM messages m JOIN employers e ON e.id = m.employer_id ORDER BY m.sent_at DESC LIMIT 100`);
    return { send: { ...st, settings: undefined }, due, upcoming, stopped, log, counts, sentBy, stoppedTotal };
  },

  'POST /api/send/now': async () => sendTick({ force: true }),
  'POST /api/send/unblock': async () => { await clearSendBlock(); return { ok: true }; },

  'GET /api/replies': async () => ({
    replies: await q(`SELECT r.*, e.name AS employer_name, c.full_name AS contact_name, c.title AS contact_title FROM replies r
                      LEFT JOIN employers e ON e.id = r.employer_id LEFT JOIN contacts c ON c.id = r.contact_id ORDER BY r.handled, r.received_at DESC LIMIT 300`),
    tasks: await q(`SELECT t.*, e.name AS employer_name FROM tasks t LEFT JOIN employers e ON e.id = t.employer_id WHERE NOT t.done ORDER BY t.due_date NULLS LAST`),
  }),

  'POST /api/replies/:id/action': async ({ params, body }) => {
    const r = await one('SELECT * FROM replies WHERE id = $1', [params.id]);
    if (!r) throw httpError(404, 'Reply not found');
    const done = () => q('UPDATE replies SET handled = true WHERE id = $1', [r.id]);
    switch (body.action) {
      case 'handled': await done(); break;
      case 'optout': {
        const c = r.contact_id ? await one('SELECT email, full_name FROM contacts WHERE id = $1', [r.contact_id]) : null;
        const email = (c?.email && !/@practicematch\.com$/i.test(c.email) ? c.email : r.from_email);
        await optOutEmail(email, { reason: 'Opted out', source: 'reply', contactName: c?.full_name, employerId: r.employer_id, detail: String(r.body_preview || '').slice(0, 300) });
        await q(`UPDATE replies SET category = 'opt_out' WHERE id = $1`, [r.id]);
        await done();
        return { ok: true, message: `${email} opted out of all future emails` };
      }
      case 'meeting':
        await q('INSERT INTO meetings (employer_id, reply_id) VALUES ($1, $2)', [r.employer_id, r.id]);
        await q('UPDATE tasks SET done = true WHERE employer_id = $1', [r.employer_id]);
        await logEvent(r.employer_id, 'Meeting booked');
        await done(); break;
      case 'task':
        await q(`INSERT INTO tasks (employer_id, text, due_date) VALUES ($1, $2, (now() AT TIME ZONE $3)::date + 3)`, [r.employer_id, `Follow up with ${r.from_email}`, cfg.timezone]);
        break;
      case 'useReferral': {
        const email = (body.email || referralFrom(r.body_preview || '', [r.from_email]) || '').toLowerCase();
        if (!email) throw httpError(400, 'No referral email found in the reply. Add the contact from the employer profile.');
        const c = await addContact(r.employer_id, { fullName: body.name || email, firstName: (body.name || '').split(' ')[0] || '', title: 'Referred contact', email }, 'Referral');
        await q(`UPDATE employers SET selected_contact_id = $2, decision = 'recontact' WHERE id = $1`, [r.employer_id, c.contact.id]);
        await logEvent(r.employer_id, `Referral ${email} added`);
        await requalify(r.employer_id);
        try { await enroll(r.employer_id); } catch (e) { await done(); return { ok: true, message: `Referral added. Not enrolled yet: ${e.message}` }; }
        await done(); return { ok: true, message: `Referral ${email} enrolled.` };
      }
      case 'nextContact':
        await q(`UPDATE employers SET decision = 'recontact', selected_contact_id = NULL WHERE id = $1`, [r.employer_id]);
        await requalify(r.employer_id);
        await done(); return { ok: true, message: 'Cleared for a new contact. Review it in the Prospect Queue.' };
      case 'resumeOoo': {
        const at = new Date(Date.now() + 7 * 864e5);
        await resumeSequence(r.employer_id, at);
        await done(); return { ok: true, message: `Sequence resumes ${at.toDateString()}.` };
      }
      default: throw httpError(400, 'Unknown action');
    }
    return { ok: true };
  },

  'POST /api/tasks/:id/done': async ({ params }) => { await q('UPDATE tasks SET done = true WHERE id = $1', [params.id]); return { ok: true }; },

  'GET /api/performance': async () => {
    const s = await getSettings();
    const bySource = await q(`
      WITH e AS (SELECT id, CASE WHEN array_length(sources,1) > 1 THEN 'Both sources' WHEN sources = ARRAY['PM'] THEN 'PracticeMatch only' WHEN sources = ARRAY['Lusha'] THEN 'Lusha only' ELSE 'Other' END AS src FROM employers)
      SELECT e.src,
        count(DISTINCT e.id) AS employers,
        count(DISTINCT m.employer_id) AS contacted,
        count(DISTINCT r.employer_id) FILTER (WHERE r.category NOT IN ('ooo','bounce')) AS replied,
        count(DISTINCT r.employer_id) FILTER (WHERE r.category IN ('interested','referral')) AS positive
      FROM e LEFT JOIN messages m ON m.employer_id = e.id AND m.status = 'sent'
             LEFT JOIN replies r ON r.employer_id = e.id
      GROUP BY e.src ORDER BY e.src`);
    const daily = await q(`SELECT d::date AS day,
        (SELECT count(*) FROM messages m WHERE m.status = 'sent' AND (m.sent_at AT TIME ZONE $1)::date = d::date) AS sent,
        (SELECT count(*) FROM replies r WHERE (r.received_at AT TIME ZONE $1)::date = d::date AND r.category NOT IN ('ooo','bounce')) AS replies
      FROM generate_series((now() AT TIME ZONE $1)::date - 13, (now() AT TIME ZONE $1)::date, interval '1 day') d ORDER BY d`, [cfg.timezone]);
    const k = await one(`SELECT
        (SELECT count(*) FROM employers WHERE bucket <> 'suppressed') AS qualified,
        (SELECT count(*) FROM employers WHERE bucket = 'suppressed') AS blocked,
        (SELECT count(DISTINCT employer_id) FROM messages WHERE status = 'sent') AS contacted,
        (SELECT count(*) FROM messages WHERE status = 'sent') AS sent,
        (SELECT count(*) FROM contacts WHERE email IS NOT NULL AND NOT bad) AS usable_contacts,
        (SELECT count(*) FROM replies WHERE category NOT IN ('ooo','bounce')) AS human_replies,
        (SELECT count(DISTINCT employer_id) FROM replies WHERE category IN ('interested','referral')) AS positive,
        (SELECT count(*) FROM meetings) AS meetings,
        (SELECT count(*) FROM replies WHERE category = 'bounce') AS bounces`);
    const byStep = await q(`SELECT m.step, count(*)::int AS sent,
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM email_events e WHERE e.message_id = m.id AND e.kind IN ('open','click') AND NOT e.machine))::int AS opened,
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM email_events e WHERE e.message_id = m.id AND e.kind = 'click' AND NOT e.machine))::int AS clicked,
        count(*) FILTER (WHERE EXISTS (SELECT 1 FROM replies r WHERE r.message_id = m.id AND r.category NOT IN ('ooo','bounce')))::int AS replied
      FROM messages m WHERE m.status = 'sent' AND coalesce(m.open_tracked, m.track_token IS NOT NULL) GROUP BY m.step ORDER BY m.step`);
    const opensDaily = await q(`SELECT d::date AS day,
        (SELECT count(DISTINCT e.message_id) FROM email_events e WHERE e.kind = 'open' AND NOT e.machine AND (e.at AT TIME ZONE $1)::date = d::date)::int AS opens,
        (SELECT count(DISTINCT e.message_id) FROM email_events e WHERE e.kind = 'click' AND NOT e.machine AND (e.at AT TIME ZONE $1)::date = d::date)::int AS clicks
      FROM generate_series((now() AT TIME ZONE $1)::date - 13, (now() AT TIME ZONE $1)::date, interval '1 day') d ORDER BY d`, [cfg.timezone]);
    const machine = await one(`SELECT count(*) FILTER (WHERE machine)::int AS machine, count(*)::int AS total FROM email_events`);
    return {
      kpis: Object.fromEntries(Object.entries(k).map(([a, b]) => [a, Number(b)])), bySource, daily, credits: await lusha.creditsUsed(),
      engagement: { all: await engagement(), week: await engagement(7), byStep, opensDaily, machine, opensOn: s.tracking?.opens !== false, clicksOn: s.tracking?.clicks !== false },
      health: await healthHistory(30),
      lusha: await lushaCreditsSummary(),
    };
  },
  // Every live email with who received it and what they did (machine opens from security scanners excluded)
  'GET /api/performance/emails': async ({ query }) => {
    const filter = ['opened', 'unopened', 'clicked', 'replied'].includes(query.filter) ? query.filter : 'all';
    const where = { all: '', opened: 'AND (x.opens > 0 OR x.clicks > 0)', unopened: 'AND x.opens = 0 AND x.clicks = 0', clicked: 'AND x.clicks > 0', replied: 'AND x.reply IS NOT NULL' }[filter];
    const size = 50; const page = Math.max(0, Number(query.page) || 0);
    const rows = await q(`
      WITH x AS (
        SELECT m.id, m.step, m.to_email, m.subject, m.sent_at, m.employer_id, e.name AS employer,
               coalesce(c.full_name, nullif(concat_ws(' ', c.first_name, c.last_name), '')) AS name, c.title,
               (SELECT count(*) FROM email_events v WHERE v.message_id = m.id AND v.kind = 'open' AND NOT v.machine)::int AS opens,
               (SELECT min(at) FROM email_events v WHERE v.message_id = m.id AND v.kind = 'open' AND NOT v.machine) AS first_open,
               (SELECT max(at) FROM email_events v WHERE v.message_id = m.id AND v.kind = 'open' AND NOT v.machine) AS last_open,
               (SELECT count(*) FROM email_events v WHERE v.message_id = m.id AND v.kind = 'click' AND NOT v.machine)::int AS clicks,
               (SELECT min(at) FROM email_events v WHERE v.message_id = m.id AND v.kind = 'click' AND NOT v.machine) AS first_click,
               (SELECT category FROM replies r WHERE r.message_id = m.id AND r.category NOT IN ('ooo','bounce') ORDER BY received_at LIMIT 1) AS reply,
               (SELECT count(*) FROM replies r WHERE r.message_id = m.id AND r.category = 'bounce')::int AS bounced,
               m.track_token IS NOT NULL AS tracked
          FROM messages m JOIN employers e ON e.id = m.employer_id LEFT JOIN contacts c ON c.id = m.contact_id
         WHERE m.status = 'sent')
      SELECT *, count(*) OVER () AS total FROM x WHERE true ${where} ORDER BY sent_at DESC LIMIT ${size} OFFSET ${page * size}`);
    const total = Number(rows[0]?.total || 0);
    return { rows: rows.map(({ total: _, ...r }) => r), page, pages: Math.max(1, Math.ceil(total / size)), total, filter };
  },
  'POST /api/lusha/balance': async () => { const b = await lusha.accountBalance({ force: true }); if (b?.error) throw httpError(502, `Lusha: ${b.error}`); return { ok: true, message: `Lusha: ${b.remaining.toLocaleString()} credits left of ${b.total.toLocaleString()}` }; },
  'POST /api/health/run': async () => { const h = await runHealthCheck(); return { ok: true, message: `Email health: ${h.score}/100 (${h.status})` }; },

  'GET /api/settings': async () => {
    const protectedAccounts = await q('SELECT id, name, domain FROM protected_accounts ORDER BY name');
    const suppressions = await q('SELECT id, kind, value, reason, created_at FROM suppressions ORDER BY created_at DESC LIMIT 500');
    return {
      settings: await getSettings(), defaults: { templates: DEFAULT_TEMPLATES }, types: Object.values(EMPLOYER_TYPES).filter((t) => ![EMPLOYER_TYPES.UNKNOWN, EMPLOYER_TYPES.SA, EMPLOYER_TYPES.OTHER].includes(t)),
      protectedAccounts, suppressions,
      integrations: { ...integrations(), outlook: await outlook.connection(), redirectUri: outlook.redirectUri(), dryRun: cfg.dryRun, scheduler: cfg.schedulerEnabled, timezone: cfg.timezone, sendBlocked: await kvGet('send_blocked') },
      credits: await lusha.creditsUsed(),
      brochure: await brochureMeta().then((m) => (m ? { ...m, url: publicUrl(m) } : null)),
    };
  },

  'PUT /api/settings': async ({ body }) => {
    const s = await saveSettings(body || {});
    await requalifyAll();
    return { ok: true, settings: s };
  },

  // Opt-out list: everyone who asked not to be emailed (and bounced addresses), newest first
  'GET /api/optouts': async ({ query }) => {
    const kind = ['opt', 'bounce'].includes(query.kind) ? query.kind : 'all';
    const search = String(query.q || '').trim();
    const rows = await q(`SELECT s.id, s.kind, s.value, s.reason, s.source, s.detail, s.created_at,
        coalesce(s.contact_name, c.full_name) AS name, coalesce(s.employer_name, e.name) AS employer, coalesce(s.employer_id, e.id) AS employer_id
      FROM suppressions s
      LEFT JOIN LATERAL (SELECT * FROM contacts c WHERE s.kind = 'email' AND lower(c.email) = s.value ORDER BY c.id LIMIT 1) c ON true
      LEFT JOIN employers e ON e.id = c.employer_id
      WHERE ($1 = 'all' OR ($1 = 'opt' AND s.reason <> 'Bounced') OR ($1 = 'bounce' AND s.reason = 'Bounced'))
        AND ($2 = '' OR s.value ILIKE '%' || $2 || '%' OR coalesce(s.contact_name, c.full_name, '') ILIKE '%' || $2 || '%' OR coalesce(s.employer_name, e.name, '') ILIKE '%' || $2 || '%')
      ORDER BY s.created_at DESC LIMIT 2000`, [kind, search]);
    const counts = await one(`SELECT count(*) FILTER (WHERE reason <> 'Bounced')::int AS opt, count(*) FILTER (WHERE reason = 'Bounced')::int AS bounce, count(*)::int AS all FROM suppressions`);
    return { rows, counts, kind };
  },
  'POST /api/optouts': async ({ body }) => {
    const r = await optOutEmail(body.email, { reason: 'Opted out', source: 'manual', detail: String(body.note || '').slice(0, 300) || 'Added by you' });
    return { ok: true, message: `${r.email} opted out${r.stopped ? `; ${r.stopped} running sequence${r.stopped > 1 ? 's' : ''} stopped` : ''}` };
  },
  'DELETE /api/optouts/:id': async ({ params }) => {
    const s = await one('DELETE FROM suppressions WHERE id = $1 RETURNING value', [Number(params.id)]);
    await requalifyAll();
    return { ok: true, message: s ? `${s.value} can be emailed again` : 'Removed' };
  },
  'GET /api/optouts/export': async () => {
    const rows = await q(`SELECT s.value, s.reason, s.source, s.detail, s.created_at, coalesce(s.contact_name, c.full_name) AS name, coalesce(s.employer_name, e.name) AS employer
      FROM suppressions s LEFT JOIN LATERAL (SELECT * FROM contacts c WHERE lower(c.email) = s.value ORDER BY c.id LIMIT 1) c ON true LEFT JOIN employers e ON e.id = c.employer_id
      ORDER BY s.created_at DESC`);
    const data = writeXlsx([{ name: 'Opt-outs', columns: [{ header: 'Name', width: 24 }, { header: 'Email', width: 34 }, { header: 'Client', width: 32 }, { header: 'Type', width: 12 }, { header: 'Date', width: 12 }, { header: 'How', width: 14 }, { header: 'What they said / note', width: 60 }],
      rows: rows.map((r) => [r.name || '', r.value, r.employer || '', r.reason === 'Bounced' ? 'Bounced' : 'Opted out', new Date(r.created_at).toISOString().slice(0, 10), r.source === 'manual' ? 'Added by you' : r.source === 'reply' ? 'Email reply' : '', r.detail || '']) }]);
    return { __file: { name: `MedConnect-Opt-outs-${new Date().toISOString().slice(0, 10)}.xlsx`, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data } };
  },
  // Client contact database
  'GET /api/contacts': async ({ query }) => {
    const rows = await listContacts({ search: query.q, source: query.source, state: query.state, status: query.status, direct: query.direct, limit: 20000 });
    const totals = await one(`SELECT count(*)::int AS contacts, count(DISTINCT employer_id)::int AS clients, count(*) FILTER (WHERE email IS NOT NULL AND email NOT ILIKE '%@practicematch.com')::int AS direct FROM contacts`);
    const size = 50; const pages = Math.max(1, Math.ceil(rows.length / size)); const page = Math.min(Math.max(0, Number(query.page) || 0), pages - 1);
    return { rows: rows.slice(page * size, page * size + size), page, pages, matched: rows.length, totals, statuses: STATUSES };
  },
  'GET /api/contacts/export': async ({ query }) => exportContacts({ search: query.q, source: query.source, state: query.state, status: query.status, direct: query.direct }),
  'POST /api/contacts': async ({ body }) => createContact(body),
  'PATCH /api/contacts/:id': async ({ params, body }) => updateContact(Number(params.id), body),
  // Live preview of a template being edited, filled with sample data, exactly as the email will look
  'POST /api/templates/preview': async ({ body }) => {
    const s = await getSettings();
    const key = s.templates[body.key] ? body.key : 'initial_opening';
    const step = /followup_1$/.test(key) ? 1 : /followup_2$/.test(key) ? 2 : 0;
    const comp = key.startsWith('competition_');
    const settings = { ...s, templates: { ...s.templates, [key]: { ...s.templates[key], subject: String(body.subject ?? s.templates[key].subject), body: String(body.body ?? s.templates[key].body) } } };
    const emp = { id: 0, name: 'Riverside Regional Medical Center', type: 'HS', city: 'Dallas', state: 'TX', domain: 'riversideregional.org', sources: comp ? ['Competition'] : ['PM'] };
    const src = comp ? 'Competition' : 'PM';
    const openings = key === 'initial_general' ? [] : [
      { active: true, source: src, specialty: 'Cardiology', role: 'Physician', title: 'Cardiology Physician', city: 'Dallas', state: 'TX', posted_at: new Date().toISOString(), contact_email: 'liz@riversideregional.org' },
      { active: true, source: src, specialty: 'Hospitalist', role: 'Physician', city: 'Dallas', state: 'TX', contact_email: 'liz@riversideregional.org', posted_at: new Date(Date.now() - 864e5).toISOString() },
      { active: true, source: src, specialty: 'Family Medicine', role: 'Nurse Practitioner', city: 'Plano', state: 'TX', contact_email: 'liz@riversideregional.org', posted_at: new Date(Date.now() - 2 * 864e5).toISOString() },
    ];
    const bro = await brochureFor(step, settings, { lineOnly: true });
    const m = compose(emp, { email: 'liz@riversideregional.org', first_name: 'Liz' }, openings, step, settings, bro);
    return { subject: m.subject, html: m.html, missing: m.missing, attachment: m.attachment };
  },
  'POST /api/brochure': async ({ body }) => {
    const m = await saveBrochure(body);
    return { ok: true, message: `${m.name} uploaded (${(m.size / 1048576).toFixed(1)} MB)` };
  },
  'DELETE /api/brochure': async () => {
    await deleteBrochure();
    const s = await getSettings();
    if (s.brochure?.mode === 'attach' || (s.brochure?.mode === 'link' && !s.brochure.url)) await saveSettings({ brochure: { mode: 'off' } });
    return { ok: true, message: 'Brochure removed; emails no longer include it' };
  },
  'POST /api/protected': async ({ body }) => {
    const lines = String(body.text || '').split('\n').map((l) => l.trim()).filter(Boolean);
    let n = 0;
    for (const l of lines) {
      let [name, domain] = l.split(/[|,\t]/).map((x) => (x || '').trim());
      // A bare domain, @domain or email on its own line protects that domain.
      if (!domain && /^[^\s|]*@?[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(name)) { domain = name.replace(/^.*@/, ''); name = normDomain(domain); }
      domain = normDomain((domain || '').replace(/^.*@/, ''));
      if (!name) continue;
      await q(`INSERT INTO protected_accounts (name, norm_name, domain) VALUES ($1, $2, $3) ON CONFLICT (norm_name) DO UPDATE SET domain = coalesce(EXCLUDED.domain, protected_accounts.domain)`, [name, normName(name), normDomain(domain)]);
      n++;
    }
    const stoppedIds = await q(`SELECT e.id FROM employers e JOIN protected_accounts p ON p.norm_name = e.norm_name OR (p.domain IS NOT NULL AND p.domain = e.domain)
                                JOIN sequences s ON s.employer_id = e.id AND s.status IN ('active','paused')`);
    for (const { id } of stoppedIds) await stopSequence(id, 'Employer added to protected accounts');
    await requalifyAll();
    return { ok: true, message: `${n} protected account(s) saved.` };
  },
  'DELETE /api/protected/:id': async ({ params }) => { await q('DELETE FROM protected_accounts WHERE id = $1', [params.id]); await requalifyAll(); return { ok: true }; },
  'DELETE /api/suppressions/:id': async ({ params }) => { await q('DELETE FROM suppressions WHERE id = $1', [params.id]); await requalifyAll(); return { ok: true }; },

  'POST /api/import/practicematch': async ({ body }) => {
    let rows;
    try { rows = pm.parseImport(String(body.text || ''), body.kind); } catch (e) { throw httpError(400, `Could not read that file: ${e.message}`); }
    if (!rows.length) throw httpError(400, 'No listings found. The file needs at least an employer column.');
    const sum = await importListings(rows, 'upload');
    return { ok: true, message: `${sum.listings} listings read: ${sum.newEmployers} new employers, ${sum.newOpenings} new openings, ${sum.newContacts} new contacts.`, summary: sum };
  },

  'POST /api/jobs/discovery': async () => {
    const key = `manual-${zoned().ymd}-${Date.now()}`;
    return { ok: true, summary: await runJob('discovery', key, () => runDiscovery({ trigger: 'manual' })) };
  },
  'GET /api/collector': async () => ({ starter: starter(await ingestToken()) }),
  'POST /api/collector/rotate': async () => ({ starter: starter(await ingestToken({ rotate: true })), message: 'New scan link created. Old links stop working.' }),

  'POST /api/jobs/practicematch': async () => {
    if ((await getSettings()).practicematch?.mode === 'browser') return { ok: true, browser: true, message: 'Runs in your browser: opening PracticeMatch…' };
    const running = await one(`SELECT 1 FROM job_runs WHERE job = 'pm-scan' AND status = 'running' AND started_at > now() - interval '2 hours'`);
    if (running) return { ok: true, message: 'A PracticeMatch scan is already running. Results appear on Today when it finishes.' };
    const key = `manual-${zoned().ymd}-${Date.now()}`;
    runJob('pm-scan', key, () => runPracticeMatchScan({ autoEnroll: true })).catch((e) => console.error('[pm-scan]', e.message));
    return { ok: true, message: 'PracticeMatch scan started. It reads today\'s postings at a gentle pace (up to ~30 minutes the first time). New clients appear on Today as it goes.' };
  },
  'GET /api/jobs/practicematch': async () => ({ runs: await q(`SELECT * FROM job_runs WHERE job = 'pm-scan' ORDER BY started_at DESC LIMIT 10`) }),
  'POST /api/jobs/replies': async () => ({ ok: true, summary: await pollReplies() }),
  'GET /api/jobs': async () => ({ runs: await q(`SELECT * FROM job_runs WHERE job = 'discovery' ORDER BY started_at DESC LIMIT 20`) }),

  'POST /api/outlook/disconnect': async () => { await outlook.disconnect(); return { ok: true }; },
  'POST /api/outlook/test': async ({ body }) => {
    const me = await outlook.whoAmI();
    const to = body.to || me.mail || me.userPrincipalName;
    await outlook.sendNew({ to, subject: 'MedConnect platform: test email', body: 'This is a test from your Client Acquisition Platform. Outlook sending works.' });
    return { ok: true, message: `Test email sent to ${to}.` };
  },

  'GET /api/lusha/industries': async () => lusha.industryValues(),

  'GET /api/lusha/check': async () => {
    const s = await getSettings();
    const r = await lusha.prospectContacts({ ...s, lusha: { ...s.lusha, pageSize: 25 } }, 0);
    const ctx = await loadContext();
    await resolveIndustries(r.results);
    const previews = r.results.slice(0, 25).map((p) => {
      const d = prospectDecision(p, ctx, inferType);
      return { ...p, type: d.type, decision: d.reason, ok: d.ok, tier: d.tier };
    });
    return { ok: true, previews, passed: previews.filter((x) => x.ok).length, titlesSearched: lusha.searchTitles(s).length, pagination: r.pagination, rawKeys: Object.keys(r.raw || {}), rawSample: (r.raw?.results || [])[0] || null, filters: { used: r.filterUsed, sent: r.companyFilterSent }, credits: await lusha.creditsUsed() };
  },
};

export function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
