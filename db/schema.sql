-- MedConnect Client Acquisition Platform — database schema
-- Idempotent: safe to run on every deploy (npm run migrate).

CREATE TABLE IF NOT EXISTS settings (
  id          int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS kv (
  key         text PRIMARY KEY,
  value       jsonb,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS employers (
  id                  serial PRIMARY KEY,
  name                text NOT NULL,
  norm_name           text NOT NULL,
  domain              text,
  type                text NOT NULL DEFAULT 'Unknown',
  city                text,
  state               text,
  sources             text[] NOT NULL DEFAULT '{}',
  lusha_company_id    text,
  first_seen          timestamptz NOT NULL DEFAULT now(),
  last_signal         timestamptz NOT NULL DEFAULT now(),
  decision            text,              -- approved | held | suppressed | null
  selected_contact_id int,
  status              text NOT NULL DEFAULT 'new',   -- qualified | review | needs_contact | excluded | protected | suppressed
  bucket              text NOT NULL DEFAULT 'review', -- ready | review | contact | suppressed | outreach
  score               int,
  reasons             jsonb NOT NULL DEFAULT '[]'::jsonb,
  enrich_attempted_at timestamptz,
  notes               jsonb NOT NULL DEFAULT '[]'::jsonb
);
ALTER TABLE employers ADD COLUMN IF NOT EXISTS ai_checked boolean NOT NULL DEFAULT false;
ALTER TABLE employers ADD COLUMN IF NOT EXISTS selected_contact_ids int[] NOT NULL DEFAULT '{}';
CREATE UNIQUE INDEX IF NOT EXISTS employers_domain_uq ON employers (domain) WHERE domain IS NOT NULL;
CREATE INDEX IF NOT EXISTS employers_norm_name_ix ON employers (norm_name);
CREATE INDEX IF NOT EXISTS employers_bucket_ix ON employers (bucket);

CREATE TABLE IF NOT EXISTS openings (
  id           serial PRIMARY KEY,
  employer_id  int NOT NULL REFERENCES employers(id) ON DELETE CASCADE,
  source       text NOT NULL DEFAULT 'PM',
  external_id  text NOT NULL,
  role         text,
  specialty    text,
  city         text,
  state        text,
  url          text,
  restriction  text,
  posted_at    timestamptz,
  first_seen   timestamptz NOT NULL DEFAULT now(),
  last_seen    timestamptz NOT NULL DEFAULT now(),
  active       boolean NOT NULL DEFAULT true,
  raw          jsonb,
  UNIQUE (source, external_id)
);
CREATE INDEX IF NOT EXISTS openings_employer_ix ON openings (employer_id);
ALTER TABLE openings ADD COLUMN IF NOT EXISTS pm_code text;
ALTER TABLE openings ADD COLUMN IF NOT EXISTS contact_email text;
ALTER TABLE openings ADD COLUMN IF NOT EXISTS title text;
CREATE INDEX IF NOT EXISTS openings_contact_email_ix ON openings (lower(contact_email));

CREATE TABLE IF NOT EXISTS contacts (
  id               serial PRIMARY KEY,
  employer_id      int NOT NULL REFERENCES employers(id) ON DELETE CASCADE,
  first_name       text,
  last_name        text,
  full_name        text,
  title            text,
  email            text,
  email_confidence text,
  phone            text,
  sources          text[] NOT NULL DEFAULT '{}',
  lusha_id         text,
  bad              boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now()
);
DROP INDEX IF EXISTS contacts_email_uq;
-- A PracticeMatch forwarding address is shared by many clients, so uniqueness is per employer.
CREATE UNIQUE INDEX IF NOT EXISTS contacts_employer_email_uq ON contacts (employer_id, lower(email)) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS contacts_email_ix ON contacts (lower(email));
CREATE INDEX IF NOT EXISTS contacts_employer_ix ON contacts (employer_id);

CREATE TABLE IF NOT EXISTS sequences (
  id              serial PRIMARY KEY,
  employer_id     int NOT NULL REFERENCES employers(id) ON DELETE CASCADE,
  contact_id      int NOT NULL REFERENCES contacts(id),
  step            int NOT NULL DEFAULT 0,
  next_at         timestamptz,
  status          text NOT NULL DEFAULT 'active', -- active | paused | stopped | completed
  stop_reason     text,
  replied         boolean NOT NULL DEFAULT false,
  started_at      timestamptz NOT NULL DEFAULT now(),
  conversation_id text,
  claimed_at      timestamptz
);
-- Several contacts at one client can each have their own sequence.
DROP INDEX IF EXISTS sequences_one_open_per_employer;
ALTER TABLE sequences ADD COLUMN IF NOT EXISTS cc_contact_ids int[] NOT NULL DEFAULT '{}';
CREATE UNIQUE INDEX IF NOT EXISTS sequences_one_active_per_contact ON sequences (contact_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS sequences_due_ix ON sequences (next_at) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS sequences_employer_ix ON sequences (employer_id, started_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id                  serial PRIMARY KEY,
  sequence_id         int REFERENCES sequences(id) ON DELETE SET NULL,
  employer_id         int NOT NULL REFERENCES employers(id) ON DELETE CASCADE,
  contact_id          int NOT NULL REFERENCES contacts(id),
  step                int NOT NULL,
  to_email            text NOT NULL,
  subject             text NOT NULL,
  body                text NOT NULL,
  status              text NOT NULL,       -- sent | dry_run | failed
  error               text,
  graph_id            text,
  internet_message_id text,
  conversation_id     text,
  sent_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_sent_ix ON messages (sent_at);
CREATE INDEX IF NOT EXISTS messages_conv_ix ON messages (conversation_id);

CREATE TABLE IF NOT EXISTS replies (
  id            serial PRIMARY KEY,
  employer_id   int REFERENCES employers(id) ON DELETE CASCADE,
  contact_id    int REFERENCES contacts(id),
  message_id    int REFERENCES messages(id),
  graph_id      text UNIQUE,
  from_email    text,
  subject       text,
  body_preview  text,
  received_at   timestamptz NOT NULL,
  category      text NOT NULL,   -- interested | not_now | referral | wrong_contact | opt_out | ooo | bounce | other
  handled       boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS suppressions (
  id          serial PRIMARY KEY,
  kind        text NOT NULL,     -- email | domain
  value       text NOT NULL,
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, value)
);

CREATE TABLE IF NOT EXISTS protected_accounts (
  id          serial PRIMARY KEY,
  name        text NOT NULL,
  norm_name   text NOT NULL,
  domain      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS protected_norm_uq ON protected_accounts (norm_name);

CREATE TABLE IF NOT EXISTS tasks (
  id           serial PRIMARY KEY,
  employer_id  int REFERENCES employers(id) ON DELETE CASCADE,
  text         text NOT NULL,
  due_date     date,
  done         boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS meetings (
  id           serial PRIMARY KEY,
  employer_id  int REFERENCES employers(id) ON DELETE CASCADE,
  reply_id     int REFERENCES replies(id) ON DELETE SET NULL,
  booked_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS events (
  id           bigserial PRIMARY KEY,
  employer_id  int REFERENCES employers(id) ON DELETE CASCADE,
  at           timestamptz NOT NULL DEFAULT now(),
  text         text NOT NULL
);
CREATE INDEX IF NOT EXISTS events_employer_ix ON events (employer_id, at DESC);

CREATE TABLE IF NOT EXISTS job_runs (
  id           serial PRIMARY KEY,
  job          text NOT NULL,
  run_key      text NOT NULL,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  status       text NOT NULL DEFAULT 'running',  -- running | ok | error
  summary      jsonb,
  UNIQUE (job, run_key)
);

CREATE TABLE IF NOT EXISTS lusha_usage (
  day       date PRIMARY KEY,
  credits   int NOT NULL DEFAULT 0,
  calls     int NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  provider           text PRIMARY KEY,
  account_email      text,
  refresh_token_enc  text NOT NULL,
  access_token_enc   text,
  expires_at         timestamptz,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

INSERT INTO settings (id, data) VALUES (1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING;

-- Repair protected accounts entered as a bare domain or @domain (no "Name | domain").
UPDATE protected_accounts
   SET domain = lower(regexp_replace(name, '^.*@', '')),
       name = lower(regexp_replace(name, '^.*@', '')),
       norm_name = regexp_replace(lower(regexp_replace(name, '^.*@', '')), '[^a-z0-9 ]', ' ', 'g')
 WHERE domain IS NULL AND name ~* '^[^ ]*@?[a-z0-9-]+(\.[a-z0-9-]+)+$'
   AND NOT EXISTS (SELECT 1 FROM protected_accounts p2 WHERE p2.norm_name = regexp_replace(lower(regexp_replace(protected_accounts.name, '^.*@', '')), '[^a-z0-9 ]', ' ', 'g') AND p2.id <> protected_accounts.id);

CREATE TABLE IF NOT EXISTS files (
  kind         text PRIMARY KEY,
  name         text NOT NULL,
  content_type text NOT NULL,
  size         int NOT NULL,
  slug         text NOT NULL,
  data         text NOT NULL,
  uploaded_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachment text;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS notes text;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS name_from_email boolean NOT NULL DEFAULT false;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS track_token text;
CREATE UNIQUE INDEX IF NOT EXISTS messages_track_token_uq ON messages (track_token) WHERE track_token IS NOT NULL;
CREATE TABLE IF NOT EXISTS email_events (
  id          bigserial PRIMARY KEY,
  message_id  int NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  at          timestamptz NOT NULL DEFAULT now(),
  ua          text,
  ip          text,
  machine     boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS email_events_message_ix ON email_events (message_id, kind);
CREATE TABLE IF NOT EXISTS domain_health (
  day         date PRIMARY KEY,
  score       int NOT NULL,
  details     jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS lusha_balance (
  day        date PRIMARY KEY,
  total      int,
  used       int,
  remaining  int,
  checked_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE employers ADD COLUMN IF NOT EXISTS drafts jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE sequences ADD COLUMN IF NOT EXISTS priority int NOT NULL DEFAULT 0;
ALTER TABLE suppressions ADD COLUMN IF NOT EXISTS contact_name text;
ALTER TABLE suppressions ADD COLUMN IF NOT EXISTS employer_id int;
ALTER TABLE suppressions ADD COLUMN IF NOT EXISTS employer_name text;
ALTER TABLE suppressions ADD COLUMN IF NOT EXISTS detail text;
ALTER TABLE suppressions ADD COLUMN IF NOT EXISTS source text;
-- Opt-outs need no action from the owner
UPDATE replies SET handled = true WHERE category = 'opt_out' AND NOT handled;
-- Out-of-office sequences resume on their own 7 days after the auto-reply
UPDATE sequences s SET status = 'active', stop_reason = NULL,
  next_at = GREATEST(now(), COALESCE((SELECT max(r.received_at) FROM replies r WHERE r.employer_id = s.employer_id AND r.category = 'ooo'), now()) + interval '7 days')
WHERE s.status = 'paused' AND s.stop_reason LIKE 'Out-of-office%';
UPDATE replies SET handled = true WHERE category = 'ooo' AND NOT handled;
-- Never email @practicematch.com addresses: stop any sequence addressed to one, drop them from shared emails
UPDATE sequences s SET status = 'stopped', stop_reason = 'PracticeMatch address (@practicematch.com): never emailed'
WHERE s.status IN ('active','paused') AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = s.contact_id AND c.email ILIKE '%@practicematch.com');
UPDATE sequences s SET cc_contact_ids = ARRAY(SELECT x FROM unnest(s.cc_contact_ids) x WHERE NOT EXISTS (SELECT 1 FROM contacts c WHERE c.id = x AND c.email ILIKE '%@practicematch.com'))
WHERE s.status IN ('active','paused') AND EXISTS (SELECT 1 FROM contacts c WHERE c.id = ANY(s.cc_contact_ids) AND c.email ILIKE '%@practicematch.com');
UPDATE settings SET data = jsonb_set(data, '{practicematch,relayOutreach}', 'false') WHERE data ? 'practicematch';
-- Client campaigns (e.g. CommonSpirit MSA): separate contact list, own templates, every email approved by the owner
CREATE TABLE IF NOT EXISTS campaigns (
  id          serial PRIMARY KEY,
  slug        text NOT NULL UNIQUE,
  name        text NOT NULL,
  client      text NOT NULL,
  active      boolean NOT NULL DEFAULT true,
  family      text NOT NULL DEFAULT '',
  templates   jsonb NOT NULL DEFAULT '{}'::jsonb,
  settings    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS campaign_contacts (
  campaign_id int NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  email       text NOT NULL,
  decision    text,
  note        text,
  drafts      jsonb NOT NULL DEFAULT '{}'::jsonb,
  outlook     jsonb,
  checked_at  timestamptz,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (campaign_id, email)
);
ALTER TABLE sequences ADD COLUMN IF NOT EXISTS campaign_id int REFERENCES campaigns(id) ON DELETE SET NULL;
ALTER TABLE sequences ADD COLUMN IF NOT EXISTS approved_step int NOT NULL DEFAULT -1;
ALTER TABLE sequences ADD COLUMN IF NOT EXISTS approved_at timestamptz;
ALTER TABLE sequences ADD COLUMN IF NOT EXISTS hold_note text;
CREATE INDEX IF NOT EXISTS sequences_campaign_ix ON sequences (campaign_id) WHERE campaign_id IS NOT NULL;
INSERT INTO campaigns (slug, name, client) VALUES ('commonspirit', 'CommonSpirit MSA', 'CommonSpirit Health') ON CONFLICT (slug) DO NOTHING;
-- Competition Outreach: contacts at clients a competing agency recruits for (own list, own 3 emails, approval per email).
INSERT INTO campaigns (slug, name, client, settings) VALUES ('competition', 'Competition Outreach', 'Competition', '{"kind": "competition", "goFirst": true}'::jsonb) ON CONFLICT (slug) DO NOTHING;
ALTER TABLE sequences ADD COLUMN IF NOT EXISTS max_steps int NOT NULL DEFAULT 3;
ALTER TABLE sequences ADD COLUMN IF NOT EXISTS editing boolean NOT NULL DEFAULT false;
-- Was the open pixel in this email? (emails sent with open tracking off don't count toward open rates)
ALTER TABLE messages ADD COLUMN IF NOT EXISTS open_tracked boolean;
UPDATE messages m SET open_tracked = (m.track_token IS NOT NULL AND (
    EXISTS (SELECT 1 FROM email_events e WHERE e.message_id = m.id AND e.kind = 'open')
    OR m.sent_at <= coalesce((SELECT max(m2.sent_at) FROM messages m2 WHERE EXISTS (SELECT 1 FROM email_events e2 WHERE e2.message_id = m2.id AND e2.kind = 'open')), '-infinity')))
  WHERE m.open_tracked IS NULL;

-- Competition: competitor job boards scanned daily, the clients behind their postings, and Lusha lookups on demand.
CREATE TABLE IF NOT EXISTS competitors (
  id            serial PRIMARY KEY,
  name          text NOT NULL,
  url           text NOT NULL,
  host          text NOT NULL,
  active        boolean NOT NULL DEFAULT true,
  added_at      timestamptz NOT NULL DEFAULT now(),
  last_scan_at  timestamptz,
  last_scan     jsonb
);
CREATE UNIQUE INDEX IF NOT EXISTS competitors_host_uq ON competitors (host);

CREATE TABLE IF NOT EXISTS competitor_clients (
  id           serial PRIMARY KEY,
  name         text NOT NULL,
  norm_name    text NOT NULL,
  domain       text,
  status       text NOT NULL DEFAULT 'pending',   -- pending | confirmed | rejected
  employer_id  int REFERENCES employers(id) ON DELETE SET NULL,
  evidence     text,
  previews     jsonb,
  previews_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  decided_at   timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS competitor_clients_norm_uq ON competitor_clients (norm_name);
-- Other records for the same client (e.g. its PracticeMatch employer record), found by website, email domain or name
ALTER TABLE competitor_clients ADD COLUMN IF NOT EXISTS linked_employer_ids int[] NOT NULL DEFAULT '{}';
-- When we last searched the web for the client's website (so a client with no site isn't searched every run)
ALTER TABLE competitor_clients ADD COLUMN IF NOT EXISTS website_checked_at timestamptz;

CREATE TABLE IF NOT EXISTS competitor_jobs (
  id             serial PRIMARY KEY,
  competitor_id  int NOT NULL REFERENCES competitors(id) ON DELETE CASCADE,
  ext_id         text NOT NULL,
  match_key      text,
  url            text,
  title          text NOT NULL,
  city           text,
  state          text,
  location       text,
  job_type       text,
  pay            text,
  specialty      text,
  posted_at      timestamptz,
  posted_label   text,
  body           text,
  internal       boolean NOT NULL DEFAULT false,
  client_id      int REFERENCES competitor_clients(id) ON DELETE SET NULL,
  client_guess   text,
  confidence     text,               -- High | Medium | Low | None
  evidence       text,
  extracted_at   timestamptz,
  researched_at  timestamptz,
  first_seen     timestamptz NOT NULL DEFAULT now(),
  last_seen      timestamptz NOT NULL DEFAULT now(),
  active         boolean NOT NULL DEFAULT true,
  UNIQUE (competitor_id, ext_id)
);
CREATE INDEX IF NOT EXISTS competitor_jobs_client_ix ON competitor_jobs (client_id);
CREATE INDEX IF NOT EXISTS competitor_jobs_key_ix ON competitor_jobs (competitor_id, match_key)
;

-- Owner's manual enroll: this contact may be emailed even though the employer matches a protected client.
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS manual_override_at timestamptz;
