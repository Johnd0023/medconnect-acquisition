// Competition Outreach: a separate campaign for clients of competing agencies.
//  - PracticeMatch contacts not yet emailed move over (their unsent prospect sequence stops); anyone already emailed stays
//  - Lusha-revealed contacts land there too; every email waits for approval; the client leaves the Prospect Queue
//  - its own Competition emails; "send before PracticeMatch emails" is a setting
import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.SCHEDULER = 'off';
const { q, one, migrate } = await import('../src/db.js');
const { invalidateSettings } = await import('../src/settings.js');
const campaigns = await import('../src/engine/campaigns.js');
const { routes } = await import('../src/api.js');
const { enroll } = await import('../src/engine/outreach.js');

test('Competition Outreach runs apart from PracticeMatch prospecting', async () => {
  await migrate();
  await q('TRUNCATE employers, openings, contacts, sequences, messages, competitors, competitor_clients, competitor_jobs RESTART IDENTITY CASCADE');
  await q(`UPDATE settings SET data = '{}'::jsonb`); invalidateSettings();
  await q(`UPDATE campaigns SET templates = '{}'::jsonb, settings = '{"kind":"competition","goFirst":true}'::jsonb WHERE slug = 'competition'`);
  const emp = (await one(`INSERT INTO employers (name, norm_name, domain, type, city, state, bucket, decision, sources) VALUES ('Colquitt Regional', 'colquitt regional', 'colquittregional.com', 'Hospital / health system', 'Moultrie', 'GA', 'ready', 'approved', '{PM}') RETURNING id`)).id;
  await q(`INSERT INTO openings (employer_id, source, external_id, active, specialty, role, city, state, contact_email, posted_at) VALUES
    ($1,'PM','1',true,'Urology','Physician','Moultrie','GA','jjohns@colquittregional.com', now()),
    ($1,'PM','2',true,'Family Medicine','Physician','Moultrie','GA','pat@colquittregional.com', now())`, [emp]);
  const mk = async (email, first, full, title, src) => (await one(`INSERT INTO contacts (employer_id, email, first_name, full_name, title, sources) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [emp, email, first, full, title, src])).id;
  const j = await mk('jjohns@colquittregional.com', 'J', 'J Johns', 'Recruiter', '{PM}');
  const pat = await mk('pat@colquittregional.com', 'Pat', 'Pat Lane', 'Physician Recruiter', '{PM}');
  const dawn = await mk('djohns@colquittregional.com', 'Dawn', 'Dawn Johns', 'Vice President of Human Resources', '{Lusha}');
  // PracticeMatch outreach: J has been emailed, Pat's sequence hasn't sent anything yet
  const sj = (await one(`INSERT INTO sequences (employer_id, contact_id, step, next_at, status) VALUES ($1,$2,1, now() + interval '2 days','active') RETURNING id`, [emp, j])).id;
  await q(`INSERT INTO messages (sequence_id, employer_id, contact_id, step, to_email, subject, body, status) VALUES ($1,$2,$3,0,'jjohns@colquittregional.com','Urology Physician search','Hi J','sent')`, [sj, emp, j]);
  const sp = (await one(`INSERT INTO sequences (employer_id, contact_id, step, next_at, status) VALUES ($1,$2,0, now(),'active') RETURNING id`, [emp, pat])).id;

  // A competitor recruits for Colquitt: the Competition board flags it's already in PracticeMatch
  const co = (await one(`INSERT INTO competitors (name, url, host) VALUES ('Health Plus Staffing', 'https://healthplusstaffing.com/jobs/', 'healthplusstaffing.com') RETURNING id`)).id;
  const cl = (await one(`INSERT INTO competitor_clients (name, norm_name) VALUES ('Colquitt Regional Medical Center', 'colquitt regional medical center') RETURNING id`)).id;
  await q(`INSERT INTO competitor_jobs (competitor_id, ext_id, title, city, state, client_id, confidence) VALUES ($1,'x1','Urologist','Moultrie','GA',$2,'High')`, [co, cl]);
  let board = await routes['GET /api/competition']({});
  const row = board.clients.find((c) => c.id === cl);
  assert.equal(row.practiceMatch?.contacts, 2, 'flags the 2 PracticeMatch contacts already on file (name differs: "Medical Center")');

  // Confirm it: Pat's unsent prospect sequence moves over, J keeps his PracticeMatch sequence
  await routes['POST /api/competition/clients/:id']({ params: { id: cl }, body: { action: 'confirm' } });
  assert.equal((await one('SELECT employer_id FROM competitor_clients WHERE id = $1', [cl])).employer_id, emp, 'linked to the PracticeMatch record, not a new one');
  assert.equal(Number((await one('SELECT count(*) n FROM employers')).n), 1);
  assert.equal((await one('SELECT status, stop_reason FROM sequences WHERE id = $1', [sp])).stop_reason, 'Moved to Competition Outreach');
  assert.equal((await one('SELECT status FROM sequences WHERE id = $1', [sj])).status, 'active');
  await assert.rejects(() => enroll(emp), /Competition Outreach/, 'no new PracticeMatch sequences at a competitor client');

  const camp = await campaigns.getCampaign('competition');
  const b = await campaigns.campaignBoard(camp.id);
  const stage = Object.fromEntries(b.rows.map((r) => [r.email, r.stage]));
  assert.equal(stage['jjohns@colquittregional.com'], 'pm', 'already emailed by PracticeMatch: stays there');
  assert.equal(stage['pat@colquittregional.com'], 'review');
  assert.equal(stage['djohns@colquittregional.com'], 'review');

  // Its own emails
  const pv = await routes['GET /api/campaigns/:id/preview']({ params: { id: camp.id }, query: { email: 'djohns@colquittregional.com', step: 0 } });
  assert.match(pv.body, /using an outside staffing firm/, 'Competition email one');
  assert.match(pv.body, /^Hi Dawn,/);

  // Approval: J refused, Pat and Dawn queued (approved initial only until follow-ups are approved)
  const r = await campaigns.approvePeople(camp.id, ['jjohns@colquittregional.com', 'pat@colquittregional.com', 'djohns@colquittregional.com']);
  assert.equal(r.queued, 2);
  assert.match(r.skipped.join(' '), /already emailed by PracticeMatch/);
  const cs = await q('SELECT contact_id, campaign_id, approved_step FROM sequences WHERE campaign_id = $1 ORDER BY contact_id', [camp.id]);
  assert.deepEqual(cs.map((x) => x.contact_id), [pat, dawn]);

  // J's PracticeMatch sequence finishes: he is no longer in an active sequence, so he moves to Competition too
  await q(`UPDATE sequences SET status = 'completed' WHERE id = $1`, [sj]);
  await (await import('../src/engine/qualify.js')).requalify(emp);
  assert.equal((await one('SELECT bucket FROM employers WHERE id = $1', [emp])).bucket, 'outreach', 'J got a PracticeMatch email, so the client shows its outreach history');
  const b2 = await campaigns.campaignBoard(camp.id);
  assert.equal(b2.rows.find((x) => x.email === 'jjohns@colquittregional.com').stage, 'review', 'finished sequence: transferred to Competition');

  // Client panel: preview a contact gets the Competition email; Dawn's queued preview is not offered as a prospect start
  const d = await routes['GET /api/employers/:id']({ params: { id: emp } });
  assert.equal(d.competition, true);
  assert.ok(!d.previews.some((p) => p.queued));
  const one1 = await routes['GET /api/employers/:id/contacts/:cid/preview']({ params: { id: emp, cid: dawn } });
  assert.equal(one1.sequence, 'Competition Outreach');

  // Go-first setting
  await routes['PUT /api/campaigns/:id']({ params: { id: camp.id }, body: { settings: { goFirst: false } } });
  assert.equal((await campaigns.getCampaign('competition')).settings.goFirst, false);
});

test('A client added from Competition before its PracticeMatch record was linked still gets the PracticeMatch contacts', async () => {
  await q('TRUNCATE employers, openings, contacts, sequences, messages, competitors, competitor_clients, competitor_jobs, campaign_contacts RESTART IDENTITY CASCADE');
  // PracticeMatch record, different name, no website on file; contacts at colquittregional.com
  const pm = (await one(`INSERT INTO employers (name, norm_name, type, city, state, sources) VALUES ('Colquitt Regional Medical Center', 'colquitt regional medical center', 'Hospital / health system', 'Moultrie', 'GA', '{PM}') RETURNING id`)).id;
  const a = (await one(`INSERT INTO contacts (employer_id, email, first_name, full_name, sources) VALUES ($1,'amy@colquittregional.com','Amy','Amy Hart','{PM}') RETURNING id`, [pm])).id;
  const b = (await one(`INSERT INTO contacts (employer_id, email, first_name, full_name, sources) VALUES ($1,'bo@colquittregional.com','Bo','Bo Reed','{PM}') RETURNING id`, [pm])).id;
  const sa = (await one(`INSERT INTO sequences (employer_id, contact_id, step, next_at, status) VALUES ($1,$2,0, now(),'active') RETURNING id`, [pm, a])).id;
  const sb = (await one(`INSERT INTO sequences (employer_id, contact_id, step, next_at, status) VALUES ($1,$2,1, now() + interval '2 days','active') RETURNING id`, [pm, b])).id;
  await q(`INSERT INTO messages (sequence_id, employer_id, contact_id, step, to_email, subject, body, status) VALUES ($1,$2,$3,0,'bo@colquittregional.com','s','b','sent')`, [sb, pm, b]);
  // Competition record created on its own (as happened before the matching existed), with Lusha contacts
  const ce = (await one(`INSERT INTO employers (name, norm_name, domain, state, sources) VALUES ('Colquitt Regional Health System', 'colquitt regional health system', 'colquittregional.com', 'GA', '{Competition}') RETURNING id`)).id;
  await q(`INSERT INTO contacts (employer_id, email, first_name, full_name, sources) VALUES ($1,'dawn@colquittregional.com','Dawn','Dawn Johns','{Lusha}')`, [ce]);
  const co = (await one(`INSERT INTO competitors (name, url, host) VALUES ('Health Plus Staffing', 'https://hp.example/jobs/', 'hp.example') RETURNING id`)).id;
  const cl = (await one(`INSERT INTO competitor_clients (name, norm_name, status, employer_id) VALUES ('Colquitt Regional Health System', 'colquitt regional health system', 'confirmed', $1) RETURNING id`, [ce])).id;
  await q(`INSERT INTO competitor_jobs (competitor_id, ext_id, title, city, state, client_id, confidence) VALUES ($1,'x1','Urologist','Moultrie','GA',$2,'High')`, [co, cl]);

  const camp = await campaigns.getCampaign('competition');
  const board = await campaigns.campaignBoard(camp.id);
  const stage = Object.fromEntries(board.rows.map((r) => [r.email, r.stage]));
  assert.equal(stage['dawn@colquittregional.com'], 'review');
  assert.equal(stage['amy@colquittregional.com'], 'review', 'PracticeMatch contact not yet emailed: transferred');
  assert.equal(stage['bo@colquittregional.com'], 'pm', 'already emailed by an active PracticeMatch sequence: stays there');
  assert.equal((await one('SELECT stop_reason FROM sequences WHERE id = $1', [sa])).stop_reason, 'Moved to Competition Outreach');
  assert.equal((await one('SELECT status FROM sequences WHERE id = $1', [sb])).status, 'active');
  assert.deepEqual((await one('SELECT linked_employer_ids FROM competitor_clients WHERE id = $1', [cl])).linked_employer_ids, [pm]);
});
