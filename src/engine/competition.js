// Competition: read competitors' public job boards every day, work out which healthcare employer is
// behind each posting, and turn confirmed clients into prospects. Lusha is only used on demand
// (free decision-maker previews, then credits only for the people the owner ticks).
import { readFile } from 'node:fs/promises';
import { q, one, logEvent, kvGet } from '../db.js';
import { cfg } from '../config.js';
import { normName, normDomain, sleep } from '../util.js';
import { askJson } from '../integrations/ai.js';
import { getSettings } from '../settings.js';
import * as lusha from '../integrations/lusha.js';
import { upsertEmployer, addContact } from './ingest.js';
import { loadContext, requalify, protectionMatch, titleRank } from './qualify.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const MAX_JOBS = 600;
export const DEFAULTS = { scanTime: '06:15', researchPerRun: 60, autoScan: true };
export async function compSettings() { return { ...DEFAULTS, ...(await kvGet('competition_settings', {})) }; }

const STATES = { alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT', delaware: 'DE', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY', 'district of columbia': 'DC' };
const ABBR = new Set(Object.values(STATES));

/** "Moultrie GA", "West Des Moines Iowa", "Pensacola, Florida" → { city, state } */
export function splitLocation(loc) {
  const s = String(loc || '').replace(/\s+/g, ' ').trim();
  if (!s || s === '—') return { city: null, state: null };
  for (const [full, ab] of Object.entries(STATES).sort((a, b) => b[0].length - a[0].length)) {
    const m = s.match(new RegExp(`^(.*?)[ ,]*\\b${full}$`, 'i'));
    if (m) return { city: m[1].trim() || null, state: ab };
  }
  const m = s.match(/^(.*?)[ ,]+([A-Z]{2})$/);
  if (m && ABBR.has(m[2])) return { city: m[1].trim() || null, state: m[2] };
  if (ABBR.has(s.toUpperCase())) return { city: null, state: s.toUpperCase() };
  return { city: s, state: null };
}
const matchKey = (title, city) => `${normName(title)}|${normName(city || '')}`;
const htmlText = (h) => String(h || '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<br\s*\/?>|<\/(p|li|h\d|div|tr)>/gi, '\n')
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#8211;|&ndash;/g, '–').replace(/&#8217;|&rsquo;/g, "'").replace(/&#038;/g, '&')
  .replace(/&#\d+;/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();

async function get(url, { json = false, timeout = 20000 } = {}) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: json ? 'application/json' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }, redirect: 'follow', signal: ctl.signal });
    if (!res.ok) return { ok: false, status: res.status, headers: res.headers };
    const body = json ? await res.json().catch(() => null) : await res.text();
    return { ok: true, status: res.status, headers: res.headers, body, url: res.url };
  } catch (e) { return { ok: false, status: 0, error: e.message }; } finally { clearTimeout(t); }
}

/* ---------------- reading a job board ---------------- */

// 1. WordPress sites: the REST API lists every job post with its id, date and full text.
async function readWordPress(origin) {
  const types = await get(`${origin}/wp-json/wp/v2/types`, { json: true });
  if (!types.ok || !types.body || typeof types.body !== 'object') return null;
  const jobTypes = Object.values(types.body).filter((t) => t && t.rest_base && /job|career|position|opening|vacanc|listing/i.test(`${t.slug} ${t.name} ${t.rest_base}`));
  if (!jobTypes.length) return null;
  const jobs = [];
  for (const t of jobTypes) {
    for (let page = 1; page <= 20 && jobs.length < MAX_JOBS; page++) {
      const r = await get(`${origin}/wp-json/wp/v2/${t.rest_base}?per_page=100&page=${page}&orderby=date&order=desc`, { json: true });
      if (!r.ok || !Array.isArray(r.body) || !r.body.length) break;
      for (const p of r.body) {
        const meta = p.meta && typeof p.meta === 'object' ? p.meta : {};
        if (Number(meta._filled) === 1) continue; // marked filled on the competitor's site
        const loc = meta._job_location || meta.job_location || meta.location || '';
        const terms = (p.class_list || []).filter((c) => /location|region|city|state/i.test(c)).map((c) => c.replace(/^[a-z_-]*(location|region|city|state)[a-z_]*-/i, '').replace(/-/g, ' '));
        jobs.push({
          extId: `id:${p.id}`, url: p.link || `${origin}/?p=${p.id}`, title: htmlText(p.title?.rendered || ''), postedAt: p.date_gmt ? `${p.date_gmt}Z` : p.date || null,
          location: String(loc || terms[0] || ''), body: htmlText(p.content?.rendered || p.excerpt?.rendered || '').slice(0, 6000),
          jobType: ((p.class_list || []).find((c) => /^job-type-/.test(c)) || '').replace(/^job-type-/, '').replace(/-/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase()).replace('Full Time', 'Full-time').replace('Part Time', 'Part-time') || null,
          pay: meta._job_salary ? `${meta._job_salary}${meta._job_salary_unit ? ` / ${String(meta._job_salary_unit).toLowerCase()}` : ''}` : null,
        });
      }
      const pages = Number(r.headers.get('x-wp-totalpages') || 1);
      if (page >= pages) break;
    }
  }
  return jobs.length ? { method: `WordPress (${jobTypes.map((t) => t.rest_base).join(', ')})`, jobs } : null;
}

// 2. Sitemaps and plain HTML: find job-page links, then read each page.
const JOB_PATH = /\/(jobs?|careers?|positions?|openings?|opportunit(y|ies)|vacanc(y|ies)|job-listing|requisition)s?\/[^/?#]+|[?&](p|job|jobid|job_id|id)=\d+/i;
async function sitemapLinks(origin) {
  const out = new Set(); const seen = new Set();
  const queue = [`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`, `${origin}/wp-sitemap.xml`];
  while (queue.length && seen.size < 30) {
    const u = queue.shift(); if (seen.has(u)) continue; seen.add(u);
    const r = await get(u); if (!r.ok || typeof r.body !== 'string') continue;
    for (const m of r.body.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
      const loc = m[1].replace(/&amp;/g, '&');
      if (/\.xml(\?|$)/.test(loc)) { if (/job|career|position|opening|post-?type|posts?-/i.test(loc) || seen.size < 3) queue.push(loc); } else if (JOB_PATH.test(new URL(loc).pathname + new URL(loc).search)) out.add(loc);
    }
  }
  return [...out];
}
async function pageLinks(startUrl, host) {
  const out = new Set();
  const pages = [startUrl];
  for (let i = 2; i <= 15; i++) pages.push(startUrl.replace(/\/?$/, `/page/${i}/`), `${startUrl}${startUrl.includes('?') ? '&' : '?'}page=${i}`);
  let misses = 0;
  for (const p of pages) {
    const r = await get(p); if (!r.ok) { if (++misses > 6) break; continue; }
    const before = out.size;
    for (const m of String(r.body).matchAll(/href=["']([^"'#]+)["']/gi)) {
      try {
        const u = new URL(m[1].replace(/&amp;/g, '&'), r.url || p);
        if (u.host.replace(/^www\./, '') !== host) continue;
        if (u.href.replace(/\/$/, '') === startUrl.replace(/\/$/, '')) continue;
        if (JOB_PATH.test(u.pathname + u.search) && !/\/(page|category|tag|feed)\//.test(u.pathname)) out.add(u.href.split('#')[0]);
      } catch { /* skip */ }
    }
    if (out.size === before && p !== startUrl) { if (++misses > 6) break; }
  }
  return [...out];
}
async function readPages(urls) {
  const jobs = []; const list = urls.slice(0, MAX_JOBS);
  for (let i = 0; i < list.length; i += 4) {
    const batch = await Promise.all(list.slice(i, i + 4).map(async (u) => {
      const r = await get(u); if (!r.ok) return null;
      const html = String(r.body);
      const title = htmlText((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').slice(0, 200);
      const main = (html.match(/<(main|article)[^>]*>([\s\S]*?)<\/\1>/i) || [])[2] || html;
      const id = (u.match(/[?&](?:p|job|jobid|job_id|id)=(\d+)/i) || [])[1];
      return title ? { extId: id ? `id:${id}` : `url:${u.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '')}`, url: u, title, location: '', postedAt: null, body: htmlText(main).slice(0, 6000) } : null;
    }));
    jobs.push(...batch.filter(Boolean));
    await sleep(400);
  }
  return jobs;
}

// 3. Last resort: Claude opens the jobs page itself (and its next pages or the site's own job feed) and lists every posting.
async function readWithAI(url, name) {
  const jobs = [];
  for (let part = 0; part < 4; part++) {
    let out;
    try {
      out = await askJson(
        `You collect every open job posting from a staffing agency's public job board. Open the page with web_fetch, follow its "next page" / "load more" links, its job sitemap, or the feed it loads jobs from (for example a WordPress /wp-json/ endpoint, an RSS feed, or an embedded job-board page), and list the postings. Answer only with a JSON object: {"jobs": [{"title", "location", "url" (the posting's own link), "posted" (date if shown, else null)}], "more": true if there are more postings you couldn't list yet}. List at most 120 per answer.${part ? ` You already listed ${jobs.length}; skip those and continue with the rest.` : ''}`,
        JSON.stringify({ agency: name, jobBoard: url, alreadyListed: part ? jobs.slice(-40).map((j) => j.url || j.title) : [] }),
        { model: cfg.researchModel, webFetch: 25, webSearch: 3, maxTokens: 16000 },
      );
    } catch (e) { console.error('[competition] AI read', e.message); break; }
    const got = (Array.isArray(out?.jobs) ? out.jobs : []).filter((j) => j && j.title);
    const before = jobs.length;
    for (const j of got) {
      const key = (j.url || `${j.title}|${j.location}`).toLowerCase();
      if (jobs.some((x) => (x.url || `${x.title}|${x.location}`).toLowerCase() === key)) continue;
      const id = String(j.url || '').match(/[?&](?:p|job|jobid|job_id|id)=(\d+)/i)?.[1];
      jobs.push({ extId: id ? `id:${id}` : j.url ? `url:${String(j.url).replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '')}` : `t:${matchKey(j.title, j.location)}`,
        url: j.url || null, title: String(j.title).slice(0, 300), location: String(j.location || ''), postedAt: j.posted && !Number.isNaN(Date.parse(j.posted)) ? new Date(j.posted).toISOString() : null, body: '' });
    }
    if (!out?.more || jobs.length === before || jobs.length >= MAX_JOBS) break;
  }
  return jobs;
}

export async function readBoard(url, name = '') {
  const u = new URL(url);
  const origin = u.origin; const host = u.host.replace(/^www\./, '');
  const wp = await readWordPress(origin).catch(() => null);
  if (wp && wp.jobs.length) return wp; // the site's own job feed is complete
  let links = await sitemapLinks(origin).catch(() => []);
  let method = 'sitemap';
  if (links.length < 3) { links = await pageLinks(url, host).catch(() => []); method = 'job page links'; }
  const direct = links.length ? await readPages(links) : [];
  if (direct.length >= 3 || (direct.length && !cfg.anthropicApiKey)) return { method, jobs: direct };
  if (cfg.anthropicApiKey) {
    const ai = await readWithAI(url, name);
    if (ai.length) {
      // Fill in each posting's text from its own page when the site lets us; otherwise the AI read the title and location.
      const pages = await readPages(ai.filter((j) => j.url).map((j) => j.url).slice(0, 300)).catch(() => []);
      const byUrl = new Map(pages.map((p) => [p.url, p]));
      return { method: 'read by Claude', jobs: ai.map((j) => ({ ...j, body: byUrl.get(j.url)?.body || '' })) };
    }
  }
  if (direct.length) return { method, jobs: direct };
  return { method: 'none', jobs: [], note: 'Couldn\'t read any jobs from this link. Try the page that lists the jobs (or the outside job board it links to, like Recruiterflow or Bullhorn).' };
}

/* ---------------- AI: tidy fields, then find the client ---------------- */

async function extractFields(competitor, jobs) {
  for (let i = 0; i < jobs.length; i += 10) {
    const batch = jobs.slice(i, i + 10);
    let out = [];
    try {
      out = await askJson(
        `You read job postings from ${competitor.name}, a healthcare staffing agency, and pull out fields. Answer only with a JSON array, one object per posting: {"id", "city", "state" (2-letter US code or null), "jobType" ("Full-time"|"Part-time"|"Locum"|"Contract"|null), "pay" (base pay or rate exactly as stated, else null), "specialty" (e.g. "OB/GYN", "Hospitalist", "General Dentist"), "internal" (true only if ${competitor.name} is hiring for itself, e.g. recruiters), "namedClient" (the employer's name only if the post states it, else null), "clues" (one short line of details that could identify the employer: bed count, EHR, nearby landmarks, exact pay, program names)}.`,
        JSON.stringify(batch.map((j) => ({ id: j.id, title: j.title, location: j.location, text: (j.body || '').slice(0, 2500) }))),
        { maxTokens: 4000 },
      );
    } catch (e) { console.error('[competition] extract', e.message); }
    for (const j of batch) {
      const f = (Array.isArray(out) ? out : []).find((x) => String(x.id) === String(j.id)) || {};
      const loc = splitLocation(j.location);
      await q(`UPDATE competitor_jobs SET city = coalesce(city, $2), state = coalesce(state, $3), job_type = coalesce(job_type, $4), pay = coalesce(pay, $5),
                 specialty = coalesce(specialty, $6), internal = internal OR $7, client_guess = coalesce(client_guess, $8), evidence = coalesce(evidence, $9), extracted_at = now() WHERE id = $1`,
      [j.id, f.city || loc.city, (ABBR.has(String(f.state || '').toUpperCase()) ? String(f.state).toUpperCase() : null) || loc.state, f.jobType || null, f.pay || null, f.specialty || null,
        f.internal === true, f.namedClient || null, f.clues ? `Clues: ${f.clues}` : null]);
    }
  }
}

async function clientFor(name, domain, evidence) {
  const nn = normName(name);
  if (!nn) return null;
  const row = await one(`INSERT INTO competitor_clients (name, norm_name, domain, evidence) VALUES ($1, $2, $3, $4)
                         ON CONFLICT (norm_name) DO UPDATE SET domain = coalesce(competitor_clients.domain, EXCLUDED.domain), evidence = coalesce(competitor_clients.evidence, EXCLUDED.evidence)
                         RETURNING *`, [name.trim(), nn, normDomain(domain), evidence || null]);
  return row;
}

const CONF = ['High', 'Medium', 'Low', 'None'];
async function research(competitor, jobs) {
  let done = 0;
  // Group by state so one search session covers nearby postings that often share a client.
  const byState = new Map();
  for (const j of jobs) { const k = j.state || '?'; if (!byState.has(k)) byState.set(k, []); byState.get(k).push(j); }
  const batches = [];
  for (const list of byState.values()) for (let i = 0; i < list.length; i += 6) batches.push(list.slice(i, i + 6));
  for (const batch of batches) {
    let out = [];
    try {
      out = await askJson(
        `You work for MedConnect Staffing. ${competitor.name} is a competing healthcare staffing agency; its job posts hide which hospital, clinic or medical group the job is really for. For each posting, find the real employer. Search the web for the employer's own careers page or job listings with the same role, city, pay, schedule or other details. Be strict:
- "High": you found the employer's own posting or page matching the details (say where).
- "Medium": strong circumstantial match (the only employer of that kind there, same distinctive template or benefits) but no matching posting.
- "Low": a plausible guess.
- "None": can't tell (many practices fit). Use client null.
Use the employer's official name (the specific hospital or clinic, not just the parent system) and its website domain. Answer only with a JSON array: [{"id", "client", "domain", "confidence", "evidence" (one or two sentences, include any public recruiter phone or careers URL you found)}].`,
        JSON.stringify(batch.map((j) => ({ id: j.id, title: j.title, city: j.city, state: j.state, pay: j.pay, details: [j.evidence, (j.body || '').slice(0, 1200)].filter(Boolean).join(' | ') }))),
        { model: cfg.researchModel, webSearch: Math.min(8, batch.length + 2), maxTokens: 3000 },
      );
    } catch (e) { console.error('[competition] research', e.message); if (/not set|401|403/.test(e.message)) throw e; }
    for (const j of batch) {
      const r = (Array.isArray(out) ? out : []).find((x) => String(x.id) === String(j.id));
      if (!r) continue;
      const conf = CONF.includes(r.confidence) ? r.confidence : 'None';
      const client = r.client && conf !== 'None' ? await clientFor(String(r.client), r.domain, r.evidence) : null;
      await q(`UPDATE competitor_jobs SET client_id = $2, confidence = $3, evidence = $4, researched_at = now() WHERE id = $1`,
        [j.id, client?.id || null, conf, String(r.evidence || '').slice(0, 1000) || null]);
      done++;
    }
  }
  return done;
}

/* ---------------- scan ---------------- */

/** Copy the client found by earlier research (Grok) onto the matching live posting, so it isn't researched again. */
async function applySeedKnowledge(competitorId) {
  const seeds = await q(`SELECT * FROM competitor_jobs WHERE competitor_id = $1 AND ext_id LIKE 'seed:%' AND researched_at IS NOT NULL`, [competitorId]);
  if (!seeds.length) return;
  const byKey = new Map(); const byTitle = new Map();
  for (const s of seeds) {
    byKey.set(s.match_key, s);
    const t = normName(s.title); byTitle.set(t, byTitle.has(t) ? 'many' : s);
  }
  const live = await q(`SELECT id, title, city FROM competitor_jobs WHERE competitor_id = $1 AND ext_id NOT LIKE 'seed:%' AND researched_at IS NULL AND client_id IS NULL`, [competitorId]);
  for (const j of live) {
    const t = byTitle.get(normName(j.title));
    const s = byKey.get(matchKey(j.title, j.city)) || (t && t !== 'many' ? t : null);
    if (!s) continue;
    await q(`UPDATE competitor_jobs SET client_id = $2, confidence = $3, evidence = $4, internal = internal OR $5, posted_label = coalesce(posted_label, $6), researched_at = now(), match_key = coalesce(match_key, $7) WHERE id = $1`,
      [j.id, s.client_id, s.confidence, s.evidence, s.internal, s.posted_label, s.match_key]);
    await q(`DELETE FROM competitor_jobs WHERE id = $1`, [s.id]);
  }
}

export async function scanCompetitor(id, { research: doResearch = true } = {}) {
  const c = await one('SELECT * FROM competitors WHERE id = $1', [id]);
  if (!c) throw new Error('Competitor not found');
  const started = Date.now();
  const sum = { method: null, found: 0, new: 0, closed: 0, researched: 0, note: null };
  const board = await readBoard(c.url, c.name);
  sum.method = board.method; sum.found = board.jobs.length; sum.note = board.note || null;
  const seenIds = [];
  for (const j of board.jobs) {
    if (!j.title) continue;
    const loc = splitLocation(j.location);
    const key = matchKey(j.title, loc.city);
    let row = await one(`SELECT id FROM competitor_jobs WHERE competitor_id = $1 AND (ext_id = $2 OR (url IS NOT NULL AND url = $3)) ORDER BY (ext_id = $2) DESC LIMIT 1`, [c.id, j.extId, j.url || null]);
    if (row) {
      await q(`UPDATE competitor_jobs SET ext_id = $2, url = $3, title = $4, body = coalesce($5, body), posted_at = coalesce($6, posted_at), location = coalesce(nullif($7, ''), location),
                 city = coalesce(city, $8), state = coalesce(state, $9), match_key = $10, job_type = coalesce(job_type, $11), pay = coalesce(pay, $12), last_seen = now(), active = true WHERE id = $1`,
      [row.id, j.extId, j.url, j.title, j.body || null, j.postedAt, j.location, loc.city, loc.state, key, j.jobType || null, j.pay || null]);
    } else {
      row = await one(`INSERT INTO competitor_jobs (competitor_id, ext_id, match_key, url, title, location, city, state, posted_at, body, job_type, pay)
                       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (competitor_id, ext_id) DO UPDATE SET last_seen = now(), active = true RETURNING id`,
      [c.id, j.extId, key, j.url, j.title, j.location || null, loc.city, loc.state, j.postedAt, j.body || null, j.jobType || null, j.pay || null]);
      sum.new++;
    }
    seenIds.push(row.id);
  }
  // Only mark jobs closed when the read looks complete (a partial read must not close real openings).
  const prevActive = Number((await one(`SELECT count(*) AS n FROM competitor_jobs WHERE competitor_id = $1 AND active AND ext_id NOT LIKE 'seed:%'`, [c.id])).n);
  if (board.jobs.length && (board.method.startsWith('WordPress') || board.jobs.length >= prevActive * 0.6)) {
    // Rows loaded from earlier research stay until their knowledge has been copied onto the real postings.
    const closed = await q(`UPDATE competitor_jobs SET active = false WHERE competitor_id = $1 AND active AND NOT (id = ANY($2::int[]))
                              AND ($3 OR ext_id NOT LIKE 'seed:%') RETURNING id`, [c.id, seenIds, Boolean(cfg.anthropicApiKey)]);
    sum.closed = closed.length;
  }
  await applySeedKnowledge(c.id);
  if (cfg.anthropicApiKey) {
    const todo = await q(`SELECT * FROM competitor_jobs WHERE competitor_id = $1 AND active AND extracted_at IS NULL AND ext_id NOT LIKE 'seed:%' ORDER BY id`, [c.id]);
    await extractFields(c, todo.map((j) => ({ id: j.id, title: j.title, location: j.location || [j.city, j.state].filter(Boolean).join(' '), body: j.body })));
    await applySeedKnowledge(c.id);
    if (doResearch) {
      const s = await compSettings();
      // Posts that name their client need no search.
      for (const j of await q(`SELECT * FROM competitor_jobs WHERE competitor_id = $1 AND client_guess IS NOT NULL AND client_id IS NULL AND researched_at IS NULL`, [c.id])) {
        const cl = await clientFor(j.client_guess, null, `Named in ${c.name}'s posting.`);
        await q(`UPDATE competitor_jobs SET client_id = $2, confidence = 'High', evidence = 'The posting names the employer.', researched_at = now() WHERE id = $1`, [j.id, cl?.id || null]);
      }
      const need = await q(`SELECT * FROM competitor_jobs WHERE competitor_id = $1 AND active AND NOT internal AND researched_at IS NULL AND client_id IS NULL ORDER BY posted_at DESC NULLS LAST, id DESC LIMIT $2`, [c.id, s.researchPerRun]);
      sum.researched = await research(c, need);
      sum.waiting = Number((await one(`SELECT count(*) AS n FROM competitor_jobs WHERE competitor_id = $1 AND active AND NOT internal AND researched_at IS NULL AND client_id IS NULL`, [c.id])).n);
    }
  } else sum.note = [sum.note, 'Client matching is off until ANTHROPIC_API_KEY is set on Railway.'].filter(Boolean).join(' ');
  sum.seconds = Math.round((Date.now() - started) / 1000);
  await q('UPDATE competitors SET last_scan_at = now(), last_scan = $2::jsonb WHERE id = $1', [c.id, JSON.stringify(sum)]);
  return sum;
}

export async function scanAll(trigger = 'schedule') {
  const out = [];
  for (const c of await q('SELECT id, name FROM competitors WHERE active ORDER BY id')) {
    try { out.push({ name: c.name, ...(await scanCompetitor(c.id)) }); } catch (e) { out.push({ name: c.name, error: e.message }); }
  }
  let websites = null;
  try { websites = await fillWebsites(40); } catch (e) { websites = { error: e.message }; }
  return { trigger, competitors: out, websites };
}

/* ---------------- competitors ---------------- */

export async function addCompetitor(url, name) {
  let u;
  try { u = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`); } catch { throw new Error('That doesn\'t look like a website link.'); }
  const host = u.host.replace(/^www\./, '').toLowerCase();
  const nice = name?.trim() || host.split('.')[0].replace(/[-_]/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
  const row = await one(`INSERT INTO competitors (name, url, host) VALUES ($1, $2, $3)
                         ON CONFLICT (host) DO UPDATE SET url = EXCLUDED.url, active = true RETURNING *`, [nice, u.href, host]);
  return row;
}

/** One-time: load the Health Plus research done in Grok so those 216 postings don't need researching again. */
export async function seedFromFile() {
  if (await one(`SELECT 1 FROM kv WHERE key = 'competition_seeded'`)) return;
  const data = JSON.parse(await readFile(new URL('../../db/seed/healthplus-grok.json', import.meta.url), 'utf8'));
  const comp = await addCompetitor(data.competitor.url, data.competitor.name);
  const year = 2026;
  for (const r of data.jobs) {
    const loc = splitLocation(r.location);
    const internal = /itself/i.test(r.client);
    let name = r.client.replace(/^Likely\s+/i, '').trim();
    let conf = { High: 'High', Medium: 'Medium', Low: 'Low' }[r.confidence] || 'None';
    let evidence = null;
    if (/^Unconfirmed/i.test(name)) { evidence = `Possibly: ${name.replace(/^Unconfirmed\s*[–-]\s*/i, '')}`; name = null; }
    const notCare = /not healthcare/i.test(name);
    if (/^Not identified$/i.test(name) || internal || notCare) name = null;
    if (/^Likely\s/i.test(r.client) && conf === 'High') conf = 'Medium';
    const ev = Object.entries(data.evidence).find(([k]) => name && name.includes(k));
    evidence = evidence || (ev ? ev[1] : name ? 'Matched in your Grok research (Dec 9, 2026).' : null);
    const client = name ? await clientFor(name, null, ev ? ev[1] : null) : null;
    const md = r.posted.match(/^(\d{2})\/(\d{2})$/);
    const posted = md ? `${year}-${md[1]}-${md[2]}T12:00:00Z` : '2026-09-11T12:00:00Z';
    await q(`INSERT INTO competitor_jobs (competitor_id, ext_id, match_key, title, location, city, state, job_type, pay, posted_at, posted_label, internal, client_id, confidence, evidence, extracted_at, researched_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, now(), now()) ON CONFLICT DO NOTHING`,
    [comp.id, `seed:${matchKey(r.title, loc.city)}:${r.posted}`, matchKey(r.title, loc.city), r.title, r.location, loc.city, loc.state, r.type, r.pay, posted,
      md ? null : 'Borderline (Sep 8–14 import)', internal || notCare, client?.id || null, internal || notCare ? null : conf, evidence]);
  }
  await q(`INSERT INTO kv (key, value) VALUES ('competition_seeded', 'true'::jsonb) ON CONFLICT (key) DO NOTHING`);
}

/* ---------------- board for the dashboard ---------------- */

export async function board() {
  const competitors = await q(`SELECT c.*, (SELECT count(*) FROM competitor_jobs j WHERE j.competitor_id = c.id AND j.active) AS active_jobs,
      (SELECT count(*) FROM competitor_jobs j WHERE j.competitor_id = c.id AND j.active AND j.first_seen >= now() - interval '7 days' AND j.ext_id NOT LIKE 'seed:%') AS new_week
    FROM competitors c ORDER BY c.added_at`);
  const jobs = await q(`SELECT j.id, j.competitor_id, j.url, j.title, j.city, j.state, j.location, j.job_type, j.pay, j.specialty, j.posted_at, j.posted_label, j.internal, j.client_id,
      j.confidence, j.evidence, j.researched_at, j.first_seen, j.active FROM competitor_jobs j WHERE j.active ORDER BY j.posted_at DESC NULLS LAST, j.id DESC`);
  const clients = await q(`SELECT cc.*, e.bucket, e.status AS employer_status, (SELECT count(*) FROM contacts ct WHERE ct.employer_id = cc.employer_id) AS contact_count
    FROM competitor_clients cc LEFT JOIN employers e ON e.id = cc.employer_id`);
  // Is this client already in your PracticeMatch data? Its PracticeMatch contacts are usually more accurate than Lusha's.
  const allEmps = await q('SELECT id, name, norm_name, domain, state FROM employers');
  const pmStats = new Map((await q(`SELECT e.id,
      count(DISTINCT ct.id) FILTER (WHERE 'PM' = ANY(ct.sources) AND ct.email NOT ILIKE '%@practicematch.com') AS pm_contacts,
      count(DISTINCT o.id) FILTER (WHERE o.source = 'PM' AND o.active) AS pm_openings
    FROM employers e LEFT JOIN contacts ct ON ct.employer_id = e.id LEFT JOIN openings o ON o.employer_id = e.id
    WHERE EXISTS (SELECT 1 FROM openings x WHERE x.employer_id = e.id AND x.source = 'PM') GROUP BY e.id`)).map((r) => [r.id, r]));
  const pmBy = new Map();
  for (const c of clients) {
    const e = c.employer_id ? allEmps.find((x) => x.id === c.employer_id) : await existingEmployer(c, allEmps);
    const st = e && pmStats.get(e.id);
    if (st && (Number(st.pm_contacts) || Number(st.pm_openings))) pmBy.set(c.id, { employerId: e.id, name: e.name, contacts: Number(st.pm_contacts), openings: Number(st.pm_openings) });
  }
  // People already at each confirmed client (its own record plus linked PracticeMatch records)
  const empIds = [...new Set(clients.flatMap((c) => (c.status === 'confirmed' && c.employer_id ? [c.employer_id, ...(c.linked_employer_ids || [])] : [])))];
  const peopleRows = empIds.length ? await q(`SELECT employer_id, id, full_name, title, email, phone, sources FROM contacts WHERE employer_id = ANY($1) ORDER BY id DESC`, [empIds]) : [];
  const ctx = await loadContext();
  const rank = { High: 0, Medium: 1, Low: 2, None: 3 };
  const byClient = new Map();
  for (const j of jobs) if (j.client_id) { if (!byClient.has(j.client_id)) byClient.set(j.client_id, []); byClient.get(j.client_id).push(j); }
  const comps = new Map(competitors.map((c) => [c.id, c.name]));
  const clientRows = clients.map((c) => {
    const js = byClient.get(c.id) || [];
    const best = js.reduce((b, j) => Math.min(b, rank[j.confidence] ?? 3), 3);
    const prot = protectionMatch({ norm_name: c.norm_name, domain: c.domain }, ctx);
    return {
      id: c.id, name: c.name, domain: c.domain, status: c.status, employerId: c.employer_id, evidence: c.evidence, protectedAs: prot || null,
      people: c.status === 'confirmed' && c.employer_id
        ? peopleRows.filter((p) => [c.employer_id, ...(c.linked_employer_ids || [])].includes(p.employer_id)).slice(0, 25)
          .map((p) => ({ id: p.id, name: p.full_name, title: p.title, email: p.email, phone: p.phone, sources: p.sources || [] }))
        : [],
      bucket: c.bucket, contactCount: Number(c.contact_count || 0), previews: c.previews, previewsAt: c.previews_at, practiceMatch: pmBy.get(c.id) || null,
      confidence: ['High', 'Medium', 'Low', 'None'][best], jobCount: js.length,
      competitors: [...new Set(js.map((j) => comps.get(j.competitor_id)))],
      newest: js.reduce((m, j) => (j.posted_at && (!m || j.posted_at > m) ? j.posted_at : m), null),
      locations: [...new Set(js.map((j) => [j.city, j.state].filter(Boolean).join(', ')).filter(Boolean))].slice(0, 6),
      jobs: js.map((j) => ({ id: j.id, title: j.title, city: j.city, state: j.state, pay: j.pay, postedAt: j.posted_at, url: j.url, confidence: j.confidence, evidence: j.evidence, competitor: comps.get(j.competitor_id) })),
    };
  }).filter((c) => c.jobCount || c.status === 'confirmed')
    .sort((a, b) => (rank[a.confidence] - rank[b.confidence]) || (b.jobCount - a.jobCount));
  const counts = {
    review: clientRows.filter((c) => c.status === 'pending').length,
    pipeline: clientRows.filter((c) => c.status === 'confirmed').length,
    rejected: clientRows.filter((c) => c.status === 'rejected').length,
    unknown: jobs.filter((j) => !j.client_id && !j.internal).length,
    jobs: jobs.filter((j) => !j.internal).length,
  };
  return {
    competitors: competitors.map((c) => ({ id: c.id, name: c.name, url: c.url, active: c.active, lastScanAt: c.last_scan_at, lastScan: c.last_scan, activeJobs: Number(c.active_jobs), newWeek: Number(c.new_week) })),
    clients: clientRows, counts,
    unknownJobs: jobs.filter((j) => !j.client_id && !j.internal).map((j) => ({ id: j.id, title: j.title, city: j.city, state: j.state, pay: j.pay, postedAt: j.posted_at, postedLabel: j.posted_label, url: j.url, competitor: comps.get(j.competitor_id), confidence: j.confidence, evidence: j.evidence, researched: Boolean(j.researched_at) })),
    aiReady: Boolean(cfg.anthropicApiKey), lushaReady: Boolean(cfg.lushaApiKey), settings: await compSettings(),
  };
}

/* ---------------- same client in your PracticeMatch data? ---------------- */

const SUFFIX = /\s(medical center|medical centre|health system|healthcare system|health care system|health care|healthcare|health|hospitals?|medical group|physicians? group|clinics?|system)$/;
/** "Colquitt Regional Medical Center" and "Colquitt Regional Health System" → "colquitt regional". */
export const coreName = (n) => { let x = normName(n).replace(/\s+/g, ' ').trim(); for (let i = 0; i < 2 && SUFFIX.test(x); i++) x = x.replace(SUFFIX, '').trim(); return x; };

/** The employer record you already have for this client (by website, or by name without "Medical Center" etc. in the same state). */
async function existingEmployer(cl, emps = null) {
  emps = emps || await q('SELECT id, name, norm_name, domain, state FROM employers');
  const states = new Set((await q('SELECT DISTINCT state FROM competitor_jobs WHERE client_id = $1 AND state IS NOT NULL', [cl.id])).map((r) => r.state));
  const core = coreName(cl.name);
  const byDomain = cl.domain && emps.find((e) => e.domain && normDomain(e.domain) === normDomain(cl.domain));
  if (byDomain) return byDomain;
  const fuzzy = core.split(' ').length >= 2 && core.length >= 8; // one leftover word ("memorial", "mayo") is too common to match on
  const named = emps.filter((e) => e.norm_name === cl.norm_name || (fuzzy && coreName(e.name) === core));
  return named.find((e) => !states.size || !e.state || states.has(e.state)) || null;
}

/* ---------------- client decisions and Lusha ---------------- */

async function ensureEmployer(cl) {
  if (cl.employer_id) return cl.employer_id;
  const js = await q(`SELECT * FROM competitor_jobs WHERE client_id = $1 AND active`, [cl.id]);
  const first = js.find((j) => j.state) || {};
  // Same client already in your PracticeMatch data: use that record, so its PracticeMatch contacts come along
  const known = await existingEmployer(cl);
  const employer = known ? await one('SELECT * FROM employers WHERE id = $1', [known.id])
    : (await upsertEmployer({ name: cl.name, domain: cl.domain, city: first.city, state: first.state, source: 'Competition' })).employer;
  employer.sources = employer.sources || [];
  if (!employer.sources.includes('Competition')) await q(`UPDATE employers SET sources = array_append(sources, 'Competition') WHERE id = $1`, [employer.id]);
  for (const j of js) {
    await q(`INSERT INTO openings (employer_id, source, external_id, role, specialty, city, state, url, posted_at, title, raw)
             VALUES ($1, 'Competition', $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb) ON CONFLICT (source, external_id) DO UPDATE SET last_seen = now(), active = true`,
    [employer.id, `${j.competitor_id}:${j.ext_id}`, /\b(NP|PA|nurse practitioner|physician assistant)\b/i.test(j.title) ? 'NP/PA' : 'Physician', j.specialty || j.title, j.city, j.state, j.url, j.posted_at, j.title,
      JSON.stringify({ competitorJob: j.id, pay: j.pay })]);
  }
  await q('UPDATE competitor_clients SET employer_id = $2 WHERE id = $1', [cl.id, employer.id]);
  await logEvent(employer.id, `Added from Competition: ${js.length} posting${js.length === 1 ? '' : 's'} by a competing agency`);
  await requalify(employer.id);
  return employer.id;
}

export async function decide(clientId, action, patch = {}) {
  const cl = await one('SELECT * FROM competitor_clients WHERE id = $1', [clientId]);
  if (!cl) throw new Error('Client not found');
  if (patch.name || patch.domain !== undefined) {
    const name = String(patch.name || cl.name).trim().slice(0, 160);
    const nn = normName(name);
    const clash = await one('SELECT id FROM competitor_clients WHERE norm_name = $1 AND id <> $2', [nn, cl.id]);
    if (clash) { // merging into an existing client with that name
      await q('UPDATE competitor_jobs SET client_id = $2 WHERE client_id = $1', [cl.id, clash.id]);
      await q('DELETE FROM competitor_clients WHERE id = $1', [cl.id]);
      return { ok: true, message: `Merged into ${name}.` };
    }
    await q('UPDATE competitor_clients SET name = $2, norm_name = $3, domain = $4 WHERE id = $1', [cl.id, name, nn, patch.domain !== undefined ? normDomain(patch.domain) : cl.domain]);
    if (!action) return { ok: true, message: 'Saved.' };
  }
  if (action === 'reject') { await q(`UPDATE competitor_clients SET status = 'rejected', decided_at = now() WHERE id = $1`, [cl.id]); return { ok: true, message: `${cl.name} moved to Not a match.` }; }
  if (action === 'reopen') { await q(`UPDATE competitor_clients SET status = 'pending', decided_at = NULL WHERE id = $1`, [cl.id]); return { ok: true, message: 'Moved back to review.' }; }
  if (action === 'confirm') {
    const fresh = await one('SELECT * FROM competitor_clients WHERE id = $1', [cl.id]);
    await ensureEmployer(fresh);
    await q(`UPDATE competitor_clients SET status = 'confirmed', decided_at = now() WHERE id = $1`, [cl.id]);
    const { syncCompetition } = await import('./campaigns.js');
    await syncCompetition();
    const pm = await one(`SELECT count(*)::int AS n FROM contacts WHERE employer_id = $1 AND 'PM' = ANY(sources) AND email NOT ILIKE '%@practicematch.com'`, [fresh.employer_id || (await one('SELECT employer_id FROM competitor_clients WHERE id = $1', [cl.id])).employer_id]);
    return { ok: true, message: `${fresh.name} added to Competition Outreach.${pm.n ? ` ${pm.n} PracticeMatch contact${pm.n === 1 ? ' is' : 's are'} already on file there, ready to approve.` : ' Find contacts to pick who to reveal.'}` };
  }
  return { ok: true };
}

/* ---------------- client websites ---------------- */

// Never accept a job board, directory, social network or staffing agency as the client's own website.
const NOT_EMPLOYER_SITE = /(^|\.)(linkedin|indeed|glassdoor|ziprecruiter|facebook|instagram|twitter|x|youtube|doximity|healthecareers|practicematch|practicelink|monster|simplyhired|jooble|talent|careerbuilder|yelp|healthgrades|vitals|webmd|wikipedia|google|bing|mapquest|npiregistry|npino|usnews|bbb|zoominfo|crunchbase|rocketreach|lusha|hospitalcareers|physemp|nejmcareercenter|jamacareercenter|locumstory|healthplusstaffing)\.[a-z.]+$/i;

/** Search the web for a client's own website. Returns a bare domain such as "covenanthealth.com", or null. */
async function websiteFromWeb(cl) {
  const places = await q(`SELECT DISTINCT city, state FROM competitor_jobs WHERE client_id = $1 AND (city IS NOT NULL OR state IS NOT NULL) LIMIT 6`, [cl.id]);
  const out = await askJson(
    `Find the official website of this US healthcare employer (hospital, clinic, medical group, health system or practice). Search the web and check the result is really this employer in these locations. Give the employer's own website domain, for example "covenanthealth.com". Never give a job board, directory, review site, social network or staffing agency. If the location only exists as part of a larger health system with no site of its own, give the system's domain. Answer only with JSON: {"domain": string or null, "confidence": "High" | "Medium" | "Low"}.`,
    JSON.stringify({ name: cl.name, locations: places.map((p) => [p.city, p.state].filter(Boolean).join(', ')), notes: String(cl.evidence || '').slice(0, 600) }),
    { model: cfg.researchModel, webSearch: 3, maxTokens: 800 },
  );
  const d = normDomain(String(out?.domain || ''));
  if (!d || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d) || NOT_EMPLOYER_SITE.test(d) || out?.confidence === 'Low') return null;
  return d;
}

/** Find and save a client's website: a web search first, then Lusha's company lookup. Returns the updated client. */
export async function findWebsite(clientOrId) {
  let cl = typeof clientOrId === 'object' ? clientOrId : await one('SELECT * FROM competitor_clients WHERE id = $1', [clientOrId]);
  if (!cl || cl.domain) return cl;
  let domain = null;
  if (cfg.anthropicApiKey) {
    try { domain = await websiteFromWeb(cl); } catch (e) { console.error('[competition] website search', cl.name, e.message); }
  }
  if (!domain) {
    try { domain = normDomain((await lusha.companyDomains([{ ref: cl.id, name: cl.name }])).get(String(cl.id))?.domain || ''); } catch (e) { console.error('[competition] lusha domain', e.message); }
  }
  cl = await one(`UPDATE competitor_clients SET domain = coalesce(domain, $2), website_checked_at = now() WHERE id = $1 RETURNING *`, [cl.id, domain]);
  return cl;
}

/** Look up websites for clients that don't have one yet. Each client is searched at most once a week. */
export async function fillWebsites(limit = 25) {
  const rows = await q(`SELECT * FROM competitor_clients WHERE domain IS NULL AND status <> 'rejected'
                        AND (website_checked_at IS NULL OR website_checked_at < now() - interval '7 days') ORDER BY id LIMIT $1`, [limit]);
  let found = 0;
  for (const cl of rows) { if ((await findWebsite(cl))?.domain) found++; }
  return { checked: rows.length, found };
}

/** Free: Lusha's decision-makers at the client's website (names and titles, no emails). */
export async function findContacts(clientId) {
  let cl = await one('SELECT * FROM competitor_clients WHERE id = $1', [clientId]);
  if (!cl) throw new Error('Client not found');
  if (!cl.domain) {
    cl = await findWebsite(cl);
    if (!cl.domain) throw new Error(`Couldn't find ${cl.name}'s website online. Add it with Edit, then try again.`);
  }
  // Two free Lusha lookups: the people Lusha ranks as decision-makers there, plus everyone there with a title on your
  // contact tiers (Settings → Contacts), which is how recruiters and talent acquisition people show up.
  const settings = await getSettings();
  const [dm, byTitle] = await Promise.all([
    lusha.decisionMakers([cl.domain]).catch((e) => { console.error('[competition] decision-makers', e.message); return []; }),
    lusha.peopleAt(cl.domain, lusha.searchTitles(settings, [1, 2, 3, 4])).catch((e) => { console.error('[competition] title search', e.message); return []; }),
  ]);
  const seen = new Set(); const people = [];
  for (const p of [...byTitle, ...dm]) { if (!p.lushaId || seen.has(p.lushaId)) continue; seen.add(p.lushaId); people.push(p); }
  const ctx = await loadContext();
  const list = people.filter((p) => p.lushaId).map((p) => ({ lushaId: p.lushaId, name: p.fullName, title: p.title, city: p.city, state: p.state, hasEmail: p.hasEmail, rank: titleRank(p.title, ctx, p.departments) }))
    .sort((a, b) => a.rank - b.rank).slice(0, 100);
  const revealed = new Set((await q('SELECT lusha_id FROM contacts WHERE lusha_id = ANY($1::text[])', [list.map((p) => p.lushaId)])).map((r) => r.lusha_id));
  const previews = list.map((p) => ({ ...p, recommended: p.rank < 99, revealed: revealed.has(p.lushaId) }));
  await q('UPDATE competitor_clients SET previews = $2::jsonb, previews_at = now() WHERE id = $1', [cl.id, JSON.stringify(previews)]);
  const fits = previews.filter((p) => p.recommended).length;
  return { ok: true, count: previews.length, message: previews.length ? `${previews.length} people at ${cl.name} (${fits} good fit${fits === 1 ? '' : 's'}), free preview. Tick who to reveal.` : `Lusha has nobody at ${cl.domain}. Check the website with Edit.` };
}

/** Spends Lusha credits: reveal email and phone for the ticked people, add them as contacts, and confirm the client. */
export async function reveal(clientId, ids) {
  const cl = await one('SELECT * FROM competitor_clients WHERE id = $1', [clientId]);
  if (!cl) throw new Error('Client not found');
  const want = [...new Set((ids || []).map(String))].slice(0, 25);
  if (!want.length) throw new Error('Tick at least one person.');
  const empId = await ensureEmployer(cl);
  if (cl.status !== 'confirmed') await q(`UPDATE competitor_clients SET status = 'confirmed', decided_at = now() WHERE id = $1`, [cl.id]);
  const got = await lusha.enrichContacts(want);
  let added = 0; let noEmail = 0;
  for (const c of got) {
    if (!c.email && !c.phone) { noEmail++; continue; }
    const r = await addContact(empId, c, 'Lusha');
    if (r.isNew) { added++; await logEvent(empId, `Lusha revealed ${c.fullName} (${c.title}) from Competition`); }
  }
  const previews = (cl.previews || []).map((p) => (want.includes(p.lushaId) ? { ...p, revealed: true } : p));
  await q('UPDATE competitor_clients SET previews = $2::jsonb WHERE id = $1', [cl.id, JSON.stringify(previews)]);
  const { syncCompetition } = await import('./campaigns.js');
  await syncCompetition();
  return { ok: true, message: `${added} contact${added === 1 ? '' : 's'} added to ${cl.name}${noEmail ? `; ${noEmail} had no email or phone in Lusha` : ''}. They're in Competition Outreach, waiting for your approval.` };
}

/** Set a posting's client by hand (when the research missed it). */
export async function assignJob(jobId, name, domain) {
  const cl = await clientFor(name, domain, 'Set by hand.');
  await q(`UPDATE competitor_jobs SET client_id = $2, confidence = 'High', evidence = 'Set by hand.', researched_at = now() WHERE id = $1`, [jobId, cl.id]);
  return { ok: true, message: `Set to ${cl.name}.` };
}

export const scanning = new Set();
