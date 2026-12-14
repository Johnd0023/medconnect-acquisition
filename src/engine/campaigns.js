// Client campaigns: outreach to the people at ONE client the owner already has a contract with (e.g. CommonSpirit
// Health under a nationwide MSA). Completely separate from prospect outreach:
//  - its own contact list: everyone at the client's entities in the database, including protected/suppressed ones
//  - its own 3-email sequence and templates
//  - nothing is sent until the owner approves that specific email (follow-ups included, by default)
//  - right before each send, Outlook is searched again for any email with that person since the approval
import { q, one, logEvent } from '../db.js';
import { normName, normDomain, emailDomain, isFreeMail, lines, isRelay, startOfBusinessDay } from '../util.js';
import { domainRoot, loadContext, protectedRecipientMatch } from './qualify.js';
import * as outlook from '../integrations/outlook.js';
import { getSettings } from '../settings.js';
import { askJson } from '../integrations/ai.js';
import { cfg } from '../config.js';

export const COMMONSPIRIT_FAMILY = `CommonSpirit Health | commonspirit.org
CommonSpirit Careers | commonspirit.careers
Dignity Health | dignityhealth.org
Dignity Health Medical Foundation
Catholic Health Initiatives | catholichealth.net
CHI *
CHI Health | chihealth.com
CHI St. Luke's Health | stlukeshealth.org
CHI St. Vincent | chistvincent.com
CHI Saint Joseph Health | chisaintjosephhealth.org
CHI St. Alexius Health | chistalexiushealth.org
CHI Memorial
CHI Mercy Health
Virginia Mason Franciscan Health | vmfh.org
Virginia Mason Medical Center | virginiamason.org
St. Joseph's Hospital and Medical Center
Barrow Neurological Institute | barrowneuro.org
St. Rose Dominican
Chandler Regional Medical Center
Mercy Gilbert Medical Center`;

export const COMMONSPIRIT_TEMPLATES = {
  initial_opening: {
    label: 'Initial email: they have an opening',
    subject: '{{client}} MSA in place: {{specialty}} {{role}} in {{city}}, {{state}}',
    body: `Hi {{first_name}},

We came across your {{specialty}} {{role}} opening in {{city}}, {{state}} on PracticeMatch{{more_openings}}.

I wanted to reach out because MedConnect Staffing already has a master services agreement in place with {{client}} nationwide, so there's no new contract or vendor setup needed on your end.

Are these openings available for us to recruit on, and approved for outside partners? If so, I'd be happy to connect so I can get more details and have our team get started on them right away.

{{brochure}}

Thank you,
{{sender_name}}`,
  },
  initial_general: {
    label: 'Initial email: no opening on file',
    subject: '{{client}} MSA in place: provider recruiting support for {{employer}}',
    body: `Hi {{first_name}},

We came across your information on PracticeMatch and wanted to reach out.

MedConnect Staffing already has a master services agreement in place with {{client}} nationwide, so there's no new contract or vendor setup needed on your end.

Do you have any physician or APP openings that are available for us to recruit on and approved for outside partners? If so, I'd be happy to connect so I can get more details and have our team get started on them right away.

{{brochure}}

Thank you,
{{sender_name}}`,
  },
  followup_1: {
    label: 'Follow-up 1',
    subject: 'RE: {{client}} MSA in place: recruiting support for {{employer}}',
    body: `Hi {{first_name}},

Just following up on my note below. Since MedConnect already has a nationwide master services agreement with {{client}}, we can start on {{signal_line}} as soon as it's approved for outside recruiting, with no new paperwork.

Is it open to outside partners? If you're not the right person for this, I'd appreciate a point in the right direction.

Thank you,
{{sender_name}}`,
  },
  followup_2: {
    label: 'Follow-up 2',
    subject: 'RE: {{client}} MSA in place: recruiting support for {{employer}}',
    body: `Hi {{first_name}},

One last note from me. If {{employer}} has any physician or APP searches approved for agency support, now or in the coming months, we're already contracted with {{client}} through our master services agreement and can start right away.

Happy to connect whenever the timing works.

Thank you,
{{sender_name}}`,
  },
};

export const CAMPAIGN_DEFAULT_SETTINGS = { approveFollowUps: true, defaultSteps: 3, goFirst: true };

/** Competition Outreach starts from the Competition emails in Settings → Email templates. */
async function competitionTemplates() {
  const t = (await getSettings()).templates || {};
  const pick = (k, label) => (t[k] ? { label, subject: t[k].subject, body: t[k].body } : null);
  const first = pick('competition_initial', 'Initial email: they have an opening');
  return Object.fromEntries(Object.entries({
    initial_opening: first,
    initial_general: first && { ...first, label: 'Initial email: no opening on file' },
    followup_1: pick('competition_followup_1', 'Follow-up 1'),
    followup_2: pick('competition_followup_2', 'Follow-up 2 (last)'),
  }).filter(([, v]) => v));
}
export const isCompetition = (camp) => camp?.settings?.kind === 'competition' || camp?.slug === 'competition';

/** Create the built-in CommonSpirit campaign once. */
export async function ensureCampaigns() {
  await q(`INSERT INTO campaigns (slug, name, client, family, templates, settings) VALUES ('commonspirit', 'CommonSpirit MSA', 'CommonSpirit Health', $1, $2::jsonb, $3::jsonb)
           ON CONFLICT (slug) DO NOTHING`, [COMMONSPIRIT_FAMILY, JSON.stringify(COMMONSPIRIT_TEMPLATES), JSON.stringify(CAMPAIGN_DEFAULT_SETTINGS)]);
}

export async function getCampaign(idOrSlug) {
  const c = /^\d+$/.test(String(idOrSlug))
    ? await one('SELECT * FROM campaigns WHERE id = $1', [Number(idOrSlug)])
    : await one('SELECT * FROM campaigns WHERE slug = $1', [String(idOrSlug)]);
  if (!c) return null;
  const comp = c.slug === 'competition' || c.settings?.kind === 'competition';
  const base = comp ? { ...COMMONSPIRIT_TEMPLATES, ...(await competitionTemplates()) } : COMMONSPIRIT_TEMPLATES;
  return { ...c, kind: comp ? 'competition' : 'client', family: c.family || (c.slug === 'commonspirit' ? COMMONSPIRIT_FAMILY : ''),
    settings: { ...CAMPAIGN_DEFAULT_SETTINGS, ...(c.settings || {}), ...(comp ? { kind: 'competition' } : {}) }, templates: { ...base, ...(c.templates || {}) } };
}
export async function defaultTemplates(camp) {
  return isCompetition(camp) ? { ...COMMONSPIRIT_TEMPLATES, ...(await competitionTemplates()) } : COMMONSPIRIT_TEMPLATES;
}

/* ---------------- Competition Outreach: who belongs ---------------- */

/** Employers a competing agency recruits for, that you confirmed (or revealed contacts at), with the competitors' names. */
export async function competitionEmployers() {
  const rows = await q(`SELECT x.id, string_agg(DISTINCT co.name, ', ') AS competitors
    FROM competitor_clients cc
    CROSS JOIN LATERAL unnest(array_prepend(cc.employer_id, cc.linked_employer_ids)) AS x(id)
    LEFT JOIN competitor_jobs j ON j.client_id = cc.id LEFT JOIN competitors co ON co.id = j.competitor_id
    WHERE cc.status = 'confirmed' AND cc.employer_id IS NOT NULL AND x.id IS NOT NULL GROUP BY x.id`);
  return new Map(rows.map((r) => [r.id, r.competitors || 'a competing agency']));
}

/**
 * The same client can exist twice: the record Competition created and the one PracticeMatch already had
 * (e.g. "Colquitt Regional Health System" and "Colquitt Regional Medical Center"). Link every record that shares
 * the client's website or staff email domain, or has the same core name in the same state, so all their
 * contacts show up in Competition Outreach.
 */
export async function linkCompetitionRecords() {
  const { coreName } = await import('./competition.js');
  const clients = await q(`SELECT cc.id, cc.name, cc.domain, cc.employer_id, cc.linked_employer_ids, e.name AS emp_name, e.domain AS emp_domain, e.state AS emp_state
    FROM competitor_clients cc JOIN employers e ON e.id = cc.employer_id WHERE cc.status = 'confirmed'`);
  if (!clients.length) return 0;
  const emps = await q('SELECT id, name, domain, state FROM employers');
  const contactDomains = await q(`SELECT employer_id, array_agg(DISTINCT lower(split_part(email, '@', 2))) AS domains FROM contacts
    WHERE email LIKE '%@%' GROUP BY employer_id`);
  const domsBy = new Map(contactDomains.map((r) => [r.employer_id, (r.domains || []).filter((d) => d && !isFreeMail('x@' + d) && !isRelay('x@' + d))]));
  let changed = 0;
  for (const cl of clients) {
    const states = new Set((await q('SELECT DISTINCT state FROM competitor_jobs WHERE client_id = $1 AND state IS NOT NULL', [cl.id])).map((r) => r.state));
    if (cl.emp_state) states.add(cl.emp_state);
    const doms = new Set([cl.domain, cl.emp_domain].filter(Boolean).map((d) => normDomain(d)));
    for (const d of domsBy.get(cl.employer_id) || []) doms.add(normDomain(d));
    const cores = new Set([coreName(cl.name), coreName(cl.emp_name)].filter((c) => c.split(' ').length >= 2 && c.length >= 8));
    const linked = emps.filter((e) => e.id !== cl.employer_id && (
      (e.domain && doms.has(normDomain(e.domain)))
      || (domsBy.get(e.id) || []).some((d) => doms.has(normDomain(d)))
      || (cores.has(coreName(e.name)) && (!e.state || !states.size || states.has(e.state)))
    )).map((e) => e.id).sort((a, b) => a - b);
    const before = [...(cl.linked_employer_ids || [])].sort((a, b) => a - b);
    if (linked.join(',') !== before.join(',')) {
      await q('UPDATE competitor_clients SET linked_employer_ids = $2 WHERE id = $1', [cl.id, linked]);
      const names = emps.filter((e) => linked.includes(e.id)).map((e) => e.name);
      if (names.length) await logEvent(cl.employer_id, `Competition: linked the existing record${names.length === 1 ? '' : 's'} ${names.join(', ')} (same client), so those contacts are included`);
      changed++;
    }
  }
  return changed;
}

/**
 * Move people at competitor clients into Competition Outreach. Anyone a PracticeMatch (prospect) sequence has
 * already emailed stays there and finishes it; a prospect sequence that hasn't sent anything yet is stopped so they
 * get the Competition emails instead (after your approval). Then the client leaves the Prospect Queue.
 */
export async function syncCompetition() {
  await linkCompetitionRecords();
  const emps = await competitionEmployers();
  if (!emps.size) return { moved: 0 };
  const ids = [...emps.keys()];
  const moved = await q(`UPDATE sequences s SET status = 'stopped', stop_reason = 'Moved to Competition Outreach', claimed_at = NULL
    WHERE s.employer_id = ANY($1::int[]) AND s.campaign_id IS NULL AND s.status IN ('active', 'paused')
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.sequence_id = s.id AND m.status IN ('sent', 'dry_run')) RETURNING s.employer_id`, [ids]);
  for (const r of moved) await logEvent(r.employer_id, 'Prospect sequence (nothing sent yet) moved to Competition Outreach');
  const ctx = await loadContext();
  const { requalify } = await import('./qualify.js');
  for (const id of ids) await requalify(id, ctx);
  return { moved: moved.length };
}

/* ---------------- who belongs to the client ---------------- */

const GENERIC = new Set(['health', 'healthcare', 'hospital', 'medical', 'medical center', 'clinic', 'physicians', 'medical group', 'health system', 'care']);

/** "Name | domain" lines → matcher. A line ending in " *" matches names that start with it ("CHI *"). */
export function parseFamily(text) {
  const names = []; const prefixes = []; const domains = [];
  for (const line of lines(text)) {
    const [rawName, rawDomain] = line.split('|').map((x) => (x || '').trim());
    if (/\s\*$/.test(rawName)) { const p = normName(rawName.replace(/\s*\*$/, '')); if (p) prefixes.push([p, rawName.replace(/\s*\*$/, '').trim()]); }
    else if (rawName && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(rawName)) { const n = normName(rawName); if (n && !GENERIC.has(n)) names.push([n, rawName]); }
    const d = normDomain(rawDomain || (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(rawName) ? rawName : ''));
    if (d) domains.push([d, rawName || d]);
  }
  return { names, prefixes, domains };
}

function nameHit(norm, fam) {
  if (!norm) return null;
  const padded = ` ${norm} `;
  for (const [n, label] of fam.names) if (norm === n || (n.length >= 8 && padded.includes(` ${n} `))) return label;
  for (const [p, label] of fam.prefixes) if (norm === p || norm.startsWith(p + ' ')) return label;
  return null;
}
function domainHit(d, fam) {
  d = normDomain(d || '');
  if (!d) return null;
  for (const [fd, label] of fam.domains) {
    if (d === fd || d.endsWith('.' + fd)) return label;
    const r = domainRoot(d);
    if (r && r.length >= 6 && r === domainRoot(fd)) return label;
  }
  return null;
}

/** Which of the client's entities (if any) an employer, contact or posting belongs to. */
export function familyMatch({ employer, contacts = [], openings = [] }, fam) {
  if (employer) {
    const h = nameHit(employer.norm_name || normName(employer.name || ''), fam) || domainHit(employer.domain, fam);
    if (h) return h;
  }
  for (const c of contacts) if (c?.email && !isRelay(c.email)) { const h = domainHit(emailDomain(c.email), fam); if (h) return h; }
  for (const o of openings) {
    const raw = o.raw || {};
    const h = (raw.employer && nameHit(normName(raw.employer), fam)) || domainHit(raw.domain || raw.website, fam)
      || (o.contact_email && !isRelay(o.contact_email) && domainHit(emailDomain(o.contact_email), fam));
    if (h) return h;
  }
  return null;
}

export const isClientEmail = (email, fam) => Boolean(email && !isRelay(email) && domainHit(emailDomain(email), fam));
/** A company address that isn't the client's (free mail and the employer's own website domain don't count). */
export function isOtherCompanyEmail(email, fam, employer) {
  if (!email || isRelay(email) || isFreeMail(email) || isClientEmail(email, fam)) return false;
  const d = emailDomain(email);
  return !(employer?.domain && (d === normDomain(employer.domain) || d.endsWith('.' + normDomain(employer.domain))));
}
/** Is this person, at this employer, someone the campaign may email as the client's staff? */
export function eligibleForCampaign(contact, employer, openings, fam) {
  if (!contact?.email || isRelay(contact.email)) return false;
  if (isClientEmail(contact.email, fam)) return true;
  return Boolean(familyMatch({ employer }, fam)) && !isOtherCompanyEmail(contact.email, fam, employer);
}

/** Protected-account context with the campaign client's own entries removed (so only OTHER protected clients block). */
export async function otherProtectedContext(fam) {
  const ctx = await loadContext();
  const isFam = (name, domain) => nameHit(normName(name || ''), fam) || (domain && domainHit(domain, fam));
  const strip = (m, isDomain) => new Map([...m].filter(([k, name]) => !isFam(name, isDomain ? k : null)));
  return { ...ctx, protectedByName: strip(ctx.protectedByName), protectedByDomain: strip(ctx.protectedByDomain, true), protectedByRoot: strip(ctx.protectedByRoot) };
}

/* ---------------- the contact list ---------------- */

async function familyEmployers(fam) {
  const [emps, openings, contacts] = await Promise.all([
    q('SELECT id, name, norm_name, domain, city, state, status, decision FROM employers'),
    q(`SELECT id, employer_id, role, specialty, city, state, posted_at, first_seen, active, pm_code, contact_email, raw, url FROM openings`),
    q('SELECT * FROM contacts WHERE email IS NOT NULL'),
  ]);
  const oBy = new Map(); for (const o of openings) { if (!oBy.has(o.employer_id)) oBy.set(o.employer_id, []); oBy.get(o.employer_id).push(o); }
  const cBy = new Map(); for (const c of contacts) { if (!cBy.has(c.employer_id)) cBy.set(c.employer_id, []); cBy.get(c.employer_id).push(c); }
  const out = [];
  for (const e of emps) {
    const os = oBy.get(e.id) || []; const cs = cBy.get(e.id) || [];
    const named = familyMatch({ employer: e }, fam);
    const entity = named || familyMatch({ openings: os }, fam);
    // Who counts as the client's own staff:
    //  - employer record named for the client: everyone there (a non-client email domain is flagged for review)
    //  - only a posting mentions the client (e.g. SCP Health or Sound Physicians recruiting FOR a CHI hospital):
    //    only people with a client email address. Vendors and staffing firms are never emailed as the client.
    const people = cs.filter((c) => isClientEmail(c.email, fam) || (named && !isOtherCompanyEmail(c.email, fam, e)));
    if (people.length || (entity && os.some((o) => o.active))) out.push({ employer: e, entity: entity || familyMatch({ contacts: people }, fam), openings: os, contacts: people, named: Boolean(named) });
  }
  return out;
}

async function competitionGroups() {
  const emps = await competitionEmployers();
  if (!emps.size) return [];
  const ids = [...emps.keys()];
  const [es, openings, contacts] = await Promise.all([
    q('SELECT id, name, norm_name, domain, city, state, status, decision FROM employers WHERE id = ANY($1::int[])', [ids]),
    q(`SELECT id, employer_id, role, specialty, city, state, posted_at, first_seen, active, pm_code, contact_email, raw, url, source FROM openings WHERE employer_id = ANY($1::int[])`, [ids]),
    q('SELECT * FROM contacts WHERE email IS NOT NULL AND employer_id = ANY($1::int[])', [ids]),
  ]);
  return es.map((e) => ({ employer: e, entity: `Client of ${emps.get(e.id)}`, openings: openings.filter((o) => o.employer_id === e.id),
    contacts: contacts.filter((c) => c.employer_id === e.id && !isRelay(c.email)), named: true }));
}

/**
 * Everyone at the client the owner could email, one row per email address, with what's known about prior contact.
 * Opted-out, bounced and @practicematch.com addresses are never listed.
 */
export async function campaignBoard(campaignId) {
  const camp = await getCampaign(campaignId);
  const comp = isCompetition(camp);
  if (comp) await syncCompetition();
  const fam = parseFamily(camp.family);
  const ctx = await loadContext();
  const groups = comp ? await competitionGroups() : await familyEmployers(fam);
  const decisions = new Map((await q('SELECT * FROM campaign_contacts WHERE campaign_id = $1', [camp.id])).map((d) => [d.email, d]));
  const seqs = await q(`SELECT s.*, c.email, (SELECT max(m.sent_at) FROM messages m WHERE m.sequence_id = s.id AND m.status = 'sent') AS last_sent
                        FROM sequences s JOIN contacts c ON c.id = s.contact_id WHERE s.campaign_id = $1 ORDER BY s.id DESC`, [camp.id]);
  const seqBy = new Map(); for (const s of seqs) if (!seqBy.has(s.email.toLowerCase())) seqBy.set(s.email.toLowerCase(), s);
  const people = new Map(); let optedOut = 0; let relayOnly = 0;
  const noContact = [];
  for (const g of groups) {
    const active = g.openings.filter((o) => o.active);
    let usable = 0; let optedHere = 0;
    for (const c of g.contacts) {
      const email = c.email.toLowerCase();
      if (isRelay(email)) continue;
      if (c.bad || ctx.suppressedEmails.has(email) || ctx.suppressedDomains.has(emailDomain(email))) { optedOut++; optedHere++; continue; }
      usable++;
      const mine = active.filter((o) => (o.contact_email || '').toLowerCase() === email);
      const ops = (mine.length ? mine : active).sort((a, b) => new Date(b.posted_at || b.first_seen) - new Date(a.posted_at || a.first_seen));
      const row = people.get(email) || { email, contactId: c.id, employerId: g.employer.id, name: c.full_name, firstName: c.first_name, title: c.title, sources: c.sources,
        entity: g.employer.name, matchedAs: g.entity, openings: [], otherEntities: [], freeMail: isFreeMail(email), clientEmail: comp ? !isFreeMail(email) : isClientEmail(email, fam) };
      if (people.has(email) && row.employerId !== g.employer.id) {
        // Same recruiter posting for several entities: keep the one with the most recent opening as the main record
        const newer = ops[0] && (!row.openings[0] || new Date(ops[0].posted_at || ops[0].first_seen) > new Date(row.openings[0].postedAt || 0));
        if (newer) { row.otherEntities.push(row.entity); Object.assign(row, { contactId: c.id, employerId: g.employer.id, entity: g.employer.name, name: row.name || c.full_name, title: row.title || c.title }); }
        else row.otherEntities.push(g.employer.name);
      }
      for (const o of ops.slice(0, 4)) row.openings.push({ role: o.role, specialty: o.specialty, city: o.city, state: o.state, postedAt: o.posted_at || o.first_seen, code: o.pm_code, url: o.url, entity: g.employer.name });
      people.set(email, row);
    }
    if (!usable && !optedHere && active.length) {
      if (g.contacts.some((c) => isRelay(c.email))) relayOnly++;
      noContact.push({ employerId: g.employer.id, entity: g.employer.name, matchedAs: g.entity, city: g.employer.city, state: g.employer.state, domain: g.employer.domain,
        openings: active.slice(0, 4).map((o) => ({ role: o.role, specialty: o.specialty, city: o.city, state: o.state, postedAt: o.posted_at || o.first_seen, code: o.pm_code })), openingCount: active.length });
    }
  }
  // What the app itself has sent them before (regular outreach), and replies
  const emails = [...people.keys()];
  const prior = emails.length ? await q(`SELECT lower(c.email) AS email, max(m.sent_at) AS at, count(*)::int AS n, bool_or(s.campaign_id IS NOT NULL) AS camp
      FROM messages m JOIN contacts c ON c.id = m.contact_id LEFT JOIN sequences s ON s.id = m.sequence_id
      WHERE m.status = 'sent' AND lower(c.email) = ANY($1) AND (s.campaign_id IS NULL OR s.campaign_id <> $2) GROUP BY 1`, [emails, camp.id]) : [];
  const priorBy = new Map(prior.map((p) => [p.email, p]));
  // Still in another sequence that has already emailed them: it finishes there. Anyone else moves to Competition.
  const enrolled = comp && emails.length ? await q(`SELECT DISTINCT lower(c.email) AS email FROM sequences s JOIN contacts c ON c.id = s.contact_id
      WHERE s.status IN ('active', 'paused') AND (s.campaign_id IS NULL OR s.campaign_id <> $2) AND lower(c.email) = ANY($1)
        AND EXISTS (SELECT 1 FROM messages m WHERE m.sequence_id = s.id AND m.status IN ('sent', 'dry_run'))`, [emails, camp.id]) : [];
  const enrolledSet = new Set(enrolled.map((r) => r.email));
  const reps = emails.length ? await q(`SELECT lower(from_email) AS email, max(received_at) AS at, (array_agg(category ORDER BY received_at DESC))[1] AS category FROM replies WHERE lower(from_email) = ANY($1) GROUP BY 1`, [emails]) : [];
  const repBy = new Map(reps.map((r) => [r.email, r]));

  // Approved earlier but not the client's own staff (vendor recruiters): stop before anything goes out
  for (const s of comp ? [] : seqs) {
    if (['active', 'paused'].includes(s.status) && !people.has(s.email.toLowerCase()) && !ctx.suppressedEmails.has(s.email.toLowerCase())) {
      await q(`UPDATE sequences SET status = 'stopped', stop_reason = $2, claimed_at = NULL WHERE id = $1`, [s.id, `${s.email} isn't a ${camp.client} address (a posting for a ${camp.client} hospital, from another company)`]);
      await logEvent(s.employer_id, `${camp.name}: stopped ${s.email}, not a ${camp.client} address`);
      s.status = 'stopped';
    }
  }
  const rows = [...people.values()].map((p) => {
    const d = decisions.get(p.email); const s = seqBy.get(p.email);
    let stage = 'review';
    if (s) {
      if (s.status === 'active' && s.approved_step < s.step) stage = 'followup';
      else if (s.status === 'active' && s.step === 0) stage = 'queued';
      else if (s.status === 'active') stage = 'sequence';
      else stage = 'done';
    } else if (comp && enrolledSet.has(p.email)) stage = 'pm';
    else if (d?.decision === 'skipped') stage = 'skipped';
    return { ...p, stage, decisionNote: d?.note || null, outlook: d?.outlook || null, checkedAt: d?.checked_at || null, edited: Object.keys(d?.drafts || {}).filter((k) => d.drafts[k]?.body),
      appEmailed: priorBy.get(p.email) || null, replied: repBy.get(p.email) || null,
      seq: s ? { id: s.id, step: s.step, maxSteps: s.max_steps, editing: s.editing, status: s.status, nextAt: s.next_at, approvedStep: s.approved_step, stopReason: s.stop_reason, holdNote: s.hold_note, lastSent: s.last_sent, replied: s.replied } : null };
  }).sort((a, b) => new Date(b.openings[0]?.postedAt || 0) - new Date(a.openings[0]?.postedAt || 0) || a.entity.localeCompare(b.entity));
  noContact.sort((a, b) => new Date(b.openings[0]?.postedAt || 0) - new Date(a.openings[0]?.postedAt || 0));
  const counts = { review: 0, followup: 0, queued: 0, sequence: 0, done: 0, skipped: 0, pm: 0 };
  for (const r of rows) counts[r.stage]++;
  counts.nocontact = noContact.length;
  const sentToday = (await one(`SELECT count(*)::int AS n FROM messages m JOIN sequences s ON s.id = m.sequence_id WHERE s.campaign_id = $1 AND m.status IN ('sent','dry_run') AND m.sent_at >= $2`, [camp.id, startOfBusinessDay()])).n;
  return { campaign: camp, rows, noContact, counts, optedOut, relayOnly, sentToday, entities: [...new Set(groups.map((g) => g.employer.name))].length };
}

/** How many people need the owner's decision (nav badge). */
let pendingCache = { at: 0, n: 0 };
export async function pendingCount() {
  if (Date.now() - pendingCache.at < 120000) return pendingCache.n; // the nav badge doesn't need to rescan every page load
  const camp = await getCampaign('commonspirit');
  if (!camp) return 0;
  const b = await campaignBoard(camp.id);
  pendingCache = { at: Date.now(), n: b.counts.review + b.counts.followup };
  return pendingCache.n;
}
export function setPendingFromBoard(b) { if (!isCompetition(b.campaign)) pendingCache = { at: Date.now(), n: b.counts.review + b.counts.followup }; }
let compPending = { at: 0, n: 0 };
export async function competitionPending() {
  if (Date.now() - compPending.at < 120000) return compPending.n;
  const camp = await getCampaign('competition');
  if (!camp) return 0;
  const b = await campaignBoard(camp.id);
  compPending = { at: Date.now(), n: b.counts.review + b.counts.followup };
  return compPending.n;
}

/* ---------------- Outlook history ---------------- */

/** Search Outlook for email with this person; emails sent by this app are told apart from the owner's own. */
export async function checkOutlook(campaignId, email) {
  email = email.toLowerCase();
  const conn = await outlook.connection();
  if (!conn.connected) throw new Error('Outlook is not connected');
  const msgs = await outlook.historyWith(email);
  // Only the emails this app itself sent are left out; a reply in the same thread still counts as history
  const ours = new Set((await q(`SELECT internet_message_id FROM messages WHERE status = 'sent' AND internet_message_id IS NOT NULL`)).map((m) => m.internet_message_id));
  const own = (conn.email || '').toLowerCase();
  const theirs = msgs.filter((m) => !ours.has(m.internetMessageId));
  const last = theirs[0];
  const summary = {
    total: theirs.length, fromApp: msgs.length - theirs.length,
    last: last ? { at: last.at, subject: last.subject, direction: last.from === email ? 'from them' : last.from === own ? 'from you' : 'cc' } : null,
    recent: theirs.slice(0, 5).map((m) => ({ at: m.at, subject: m.subject, direction: m.from === email ? 'from them' : 'from you' })),
  };
  await q(`INSERT INTO campaign_contacts (campaign_id, email, outlook, checked_at) VALUES ($1, $2, $3::jsonb, now())
           ON CONFLICT (campaign_id, email) DO UPDATE SET outlook = EXCLUDED.outlook, checked_at = now(), updated_at = now()`, [campaignId, email, JSON.stringify(summary)]);
  return { summary, messages: theirs };
}

/**
 * "Past emails" for one person: the recent emails from Outlook plus a short AI read of where things left off and
 * whether to email again. Advice only: it never changes who gets emailed.
 */
export async function emailHistory(campaignId, email, { refresh = false } = {}) {
  email = email.toLowerCase();
  const conn = await outlook.connection();
  if (!conn.connected) throw new Error('Outlook is not connected. Connect it in Settings → Integrations.');
  const own = (conn.email || '').toLowerCase();
  const camp = await getCampaign(campaignId);
  const ours = new Set((await q(`SELECT internet_message_id FROM messages WHERE status = 'sent' AND internet_message_id IS NOT NULL`)).map((m) => m.internet_message_id));
  const msgs = (await outlook.historyDetail(email, 10)).map((m) => ({
    at: m.at, subject: m.subject, text: m.text, webLink: m.webLink,
    direction: m.from === email ? 'from them' : m.from === own ? 'from you' : `from ${m.fromName || m.from}`,
    byApp: ours.has(m.internetMessageId),
  }));
  let ai = null;
  if (msgs.length && cfg.anthropicApiKey) {
    const key = `${msgs.length}|${msgs[0].at}`;
    const row = await one('SELECT outlook FROM campaign_contacts WHERE campaign_id = $1 AND email = $2', [campaignId, email]);
    const cached = row?.outlook?.historyAi;
    if (cached && cached.key === key && !refresh) ai = cached;
    else {
      try {
        const thread = [...msgs].reverse().map((m) => `--- ${new Date(m.at).toISOString().slice(0, 10)} · ${m.direction}${m.byApp ? ' (sent by the outreach app)' : ''} · Subject: ${m.subject}\n${m.text.slice(0, 1200)}`).join('\n\n');
        const r = await askJson(
          `You help the owner of MedConnect Staffing, a physician and advanced-practice recruiting firm, decide whether to email a client contact again. MedConnect is an approved vendor for ${camp.client || 'this client'}. Read the email history (oldest first) and answer ONLY with JSON:
{"summary": "2-3 short plain sentences: what was discussed and where it left off (who spoke last, any request, referral, or next step)",
 "advice": "email" | "wait" | "dont",
 "reason": "one short sentence"}
"dont": they asked not to be contacted, said they don't use outside vendors or staffing firms, left the organization, or pointed you to someone else for this.
"wait": a live conversation is going on (they wrote recently and are waiting on a personal reply from the owner, so a campaign email would be awkward), or the owner emailed them within the last 14 days.
"email": otherwise, for example the last contact was weeks ago with no reply, or they were friendly and open to hearing about candidates.
Today is ${new Date().toISOString().slice(0, 10)}. Never invent facts that are not in the emails.`,
          `Contact: ${email}\n\n${thread}`,
          { maxTokens: 600 },
        );
        if (r && typeof r.summary === 'string' && ['email', 'wait', 'dont'].includes(r.advice)) {
          ai = { key, summary: r.summary, advice: r.advice, reason: String(r.reason || ''), at: new Date().toISOString() };
          await q(`INSERT INTO campaign_contacts (campaign_id, email, outlook) VALUES ($1, $2, jsonb_build_object('historyAi', $3::jsonb))
                   ON CONFLICT (campaign_id, email) DO UPDATE SET outlook = COALESCE(campaign_contacts.outlook, '{}'::jsonb) || jsonb_build_object('historyAi', $3::jsonb), updated_at = now()`,
          [campaignId, email, JSON.stringify(ai)]);
        }
      } catch (e) { ai = { error: e.message }; }
    }
  }
  return { email, messages: msgs, ai };
}

/* ---------------- owner decisions ---------------- */

export async function approvePeople(campaignId, emails, steps = null) {
  const camp = await getCampaign(campaignId);
  const board = await campaignBoard(camp.id);
  const by = new Map(board.rows.map((r) => [r.email, r]));
  let queued = 0; const skipped = [];
  for (const raw of emails) {
    const r = by.get(String(raw).toLowerCase());
    if (!r) { skipped.push(`${raw} (not on the list, opted out, or a PracticeMatch address)`); continue; }
    if (r.seq && (r.seq.status === 'active' || r.seq.status === 'paused')) { skipped.push(`${r.email} (already in the campaign)`); continue; }
    if (r.seq) { skipped.push(`${r.email} (already received the campaign)`); continue; }
    if (r.stage === 'pm') { skipped.push(`${r.email} (already emailed by PracticeMatch outreach; that sequence finishes first)`); continue; }
    const busy = await one(`SELECT 1 FROM sequences WHERE contact_id = $1 AND status = 'active'`, [r.contactId]);
    if (busy) { skipped.push(`${r.email} (in a regular outreach sequence right now)`); continue; }
    const want = steps && typeof steps === 'object' ? steps[r.email] : steps;
    const max = Math.max(1, Math.min(3, Number(want || camp.settings.defaultSteps) || 3));
    const approvedStep = camp.settings.approveFollowUps ? 0 : max - 1;
    await q(`INSERT INTO sequences (employer_id, contact_id, step, next_at, status, campaign_id, approved_step, approved_at, priority, max_steps) VALUES ($1,$2,0, now(),'active',$3,$4, now(), 0, $5)`,
      [r.employerId, r.contactId, camp.id, approvedStep, max]);
    await q(`INSERT INTO campaign_contacts (campaign_id, email, decision) VALUES ($1,$2,'approved') ON CONFLICT (campaign_id, email) DO UPDATE SET decision = 'approved', updated_at = now()`, [camp.id, r.email]);
    await logEvent(r.employerId, `${camp.name}: ${max === 1 ? 'initial email only' : max === 2 ? 'initial email + follow-up 1' : 'all 3 emails'} to ${r.email} approved by owner`);
    queued++;
  }
  return { queued, skipped };
}

export async function approveFollowUps(campaignId, seqIds) {
  const rows = await q(`UPDATE sequences SET approved_step = step, approved_at = now(), hold_note = NULL
                        WHERE campaign_id = $1 AND id = ANY($2::int[]) AND status = 'active' AND approved_step < step RETURNING id, employer_id, step`, [campaignId, seqIds.map(Number)]);
  for (const r of rows) await logEvent(r.employer_id, `Campaign follow-up ${r.step} approved by owner`);
  return rows.length;
}

/** Change how many emails someone already in the campaign gets (1 = initial only … 3 = all). */
export async function setSteps(campaignId, seqId, steps) {
  const max = Math.max(1, Math.min(3, Number(steps) || 3));
  const s = await one('SELECT * FROM sequences WHERE id = $1 AND campaign_id = $2', [seqId, campaignId]);
  if (!s) throw new Error('Not found');
  const sent = (await one(`SELECT count(*)::int AS n FROM messages WHERE sequence_id = $1 AND status = 'sent'`, [s.id])).n;
  if (max <= sent && ['active', 'paused'].includes(s.status)) {
    await q(`UPDATE sequences SET max_steps = $2, status = 'completed', stop_reason = 'No more emails: you chose ${max === 1 ? 'initial only' : `${max} emails`}', claimed_at = NULL WHERE id = $1`, [s.id, max]);
  } else if (max > sent && s.status === 'completed' && !s.replied && /you chose/.test(s.stop_reason || '')) {
    // Asked for more emails after it finished early: pick up with the next follow-up
    await q(`UPDATE sequences SET max_steps = $2, status = 'active', stop_reason = NULL, step = $3, next_at = now() WHERE id = $1`, [s.id, max, sent]);
  } else {
    await q('UPDATE sequences SET max_steps = $2 WHERE id = $1', [s.id, max]);
  }
  await logEvent(s.employer_id, `Campaign emails for this contact set to ${max === 1 ? 'initial only' : max === 2 ? 'initial + follow-up 1' : 'all 3'}`);
  return max;
}

/** Hold one person's next email while the owner edits it (nothing sends until editing ends). */
export async function setEditing(campaignId, seqId, on) {
  const s = await one(`UPDATE sequences SET editing = $3, claimed_at = CASE WHEN $3 THEN claimed_at ELSE NULL END
                       WHERE id = $1 AND campaign_id = $2 AND status IN ('active','paused') RETURNING *`, [seqId, campaignId, Boolean(on)]);
  if (!s) throw new Error('This email has already gone out or the sequence ended.');
  const sent = await one(`SELECT 1 FROM messages WHERE sequence_id = $1 AND step = $2 AND status = 'sent'`, [s.id, s.step]);
  if (on && sent) { await q('UPDATE sequences SET editing = false WHERE id = $1', [s.id]); throw new Error('That email has already been sent.'); }
  return s;
}

export async function setDecision(campaignId, emails, decision, note = null) {
  for (const e of emails) {
    await q(`INSERT INTO campaign_contacts (campaign_id, email, decision, note) VALUES ($1,$2,$3,$4)
             ON CONFLICT (campaign_id, email) DO UPDATE SET decision = EXCLUDED.decision, note = EXCLUDED.note, updated_at = now()`, [campaignId, String(e).toLowerCase(), decision, note]);
  }
  return emails.length;
}

export async function saveDraft(campaignId, email, step, draft) {
  const val = draft ? JSON.stringify({ [String(step)]: { subject: String(draft.subject || '').slice(0, 300), body: String(draft.body || '').slice(0, 20000) } }) : null;
  if (val) {
    await q(`INSERT INTO campaign_contacts (campaign_id, email, drafts) VALUES ($1,$2,$3::jsonb)
             ON CONFLICT (campaign_id, email) DO UPDATE SET drafts = campaign_contacts.drafts || EXCLUDED.drafts, updated_at = now()`, [campaignId, email.toLowerCase(), val]);
  } else {
    await q(`UPDATE campaign_contacts SET drafts = drafts - $3 WHERE campaign_id = $1 AND email = $2`, [campaignId, email.toLowerCase(), String(step)]);
  }
}

/** Settings and fields used to compose this campaign's emails. */
export async function composeInputs(camp, email) {
  const d = await one('SELECT drafts FROM campaign_contacts WHERE campaign_id = $1 AND email = $2', [camp.id, email.toLowerCase()]);
  return { templates: camp.templates, drafts: d?.drafts || {}, extra: { client: camp.client } };
}

export { protectedRecipientMatch };
