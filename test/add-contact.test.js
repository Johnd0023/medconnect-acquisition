// A client already in outreach: newly ticked contacts preview as "not started yet" and can be started,
// without restarting anyone already in a sequence. Any contact's email can be previewed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.SCHEDULER = 'off';
const { q, one, migrate } = await import('../src/db.js');
const { enroll } = await import('../src/engine/outreach.js');
const { invalidateSettings } = await import('../src/settings.js');
const { routes } = await import('../src/api.js');

test('add a contact to a client already in outreach', async () => {
  await migrate();
  await q('TRUNCATE employers, openings, contacts, sequences, messages RESTART IDENTITY CASCADE');
  await q(`UPDATE settings SET data = '{}'::jsonb`); invalidateSettings();
  const emp = (await one(`INSERT INTO employers (name, norm_name, domain, type, bucket, decision) VALUES ('Colquitt Regional', 'colquitt regional', 'colquittregional.com', 'Hospital / health system', 'ready', 'approved') RETURNING id`)).id;
  await q(`INSERT INTO openings (employer_id, source, external_id, active, specialty, role, city, state, contact_email, posted_at)
           VALUES ($1,'PM','1',true,'Urology','Physician','Moultrie','GA','jjohns@colquittregional.com', now()),
                  ($1,'PM','2',true,'Family Medicine','Physician','Moultrie','GA','djohns@colquittregional.com', now())`, [emp]);
  const a = (await one(`INSERT INTO contacts (employer_id, email, first_name, full_name, title, sources) VALUES ($1,'jjohns@colquittregional.com','J','J Johns','Recruiter','{PM}') RETURNING id`, [emp])).id;
  const b = (await one(`INSERT INTO contacts (employer_id, email, first_name, full_name, title, sources) VALUES ($1,'djohns@colquittregional.com','Dawn','Dawn Johns','Vice President of Human Resources','{LUSHA}') RETURNING id`, [emp])).id;
  await q('UPDATE employers SET selected_contact_ids = ARRAY[$2]::int[], selected_contact_id = $2 WHERE id = $1', [emp, a]);
  await enroll(emp);
  assert.equal(Number((await one(`SELECT count(*) n FROM sequences WHERE employer_id = $1`, [emp])).n), 1);

  // Tick Dawn too: she previews as queued, J keeps his running preview.
  await routes['POST /api/employers/:id/action']({ params: { id: emp }, body: { action: 'chooseMany', contactIds: [a, b] } });
  const d = await routes['GET /api/employers/:id']({ params: { id: emp } });
  assert.equal(d.employer.bucket, 'outreach');
  const queued = d.previews.filter((p) => p.queued);
  assert.equal(queued.length, 1, 'Dawn previews as not started');
  assert.equal(queued[0].to, 'djohns@colquittregional.com');
  assert.ok(d.previews.some((p) => p.status === 'active' && p.to === 'jjohns@colquittregional.com'), 'J still previews his next email');

  // Start their emails: Dawn gets a sequence, J is not restarted.
  await routes['POST /api/employers/:id/action']({ params: { id: emp }, body: { action: 'enroll' } });
  const seqs = await q(`SELECT contact_id, status FROM sequences WHERE employer_id = $1 ORDER BY id`, [emp]);
  assert.deepEqual(seqs.map((s) => s.contact_id), [a, b]);
  assert.ok(seqs.every((s) => s.status === 'active'));

  // Per-contact preview
  const p = await routes['GET /api/employers/:id/contacts/:cid/preview']({ params: { id: emp, cid: b } });
  assert.equal(p.step, 0); assert.equal(p.status, 'active'); assert.ok(p.subject && (p.body || p.html));
  assert.match(p.body || p.html, /Dawn/);
});
