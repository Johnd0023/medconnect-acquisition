// Optional AI checks (only when ANTHROPIC_API_KEY is set). Used for the cases rules can't settle:
// an employer whose type is unknown, and a reply the keyword rules couldn't categorize.
import { cfg } from '../config.js';
import { EMPLOYER_TYPES } from '../settings.js';

async function ask(system, user) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': cfg.anthropicApiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: cfg.anthropicModel, max_tokens: 300, system, messages: [{ role: 'user', content: user }] }),
  });
  if (!res.ok) throw new Error(`AI request failed: ${res.status}`);
  const json = await res.json();
  const text = json.content?.map((c) => c.text || '').join('') || '';
  const m = text.match(/\{[\s\S]*\}/);
  return m ? JSON.parse(m[0]) : null;
}

export async function classifyEmployer({ name, domain, industry, context }) {
  if (!cfg.anthropicApiKey) return null;
  const types = Object.values(EMPLOYER_TYPES).filter((t) => t !== EMPLOYER_TYPES.UNKNOWN);
  try {
    const r = await ask(
      `You classify US healthcare organizations for a provider-staffing firm's prospect list. Answer only with JSON: {"type": one of ${JSON.stringify(types)} or "Unknown", "confidence": 0-1, "reason": short}. A staffing, locum tenens, or recruiting company is "${EMPLOYER_TYPES.SA}". Do not guess: use "Unknown" when the name and context don't say.`,
      JSON.stringify({ name, domain, industry, context }),
    );
    if (!r || !types.includes(r.type) || !(r.confidence >= 0.7)) return null;
    return r;
  } catch { return null; }
}

export async function classifyReply({ subject, text }) {
  if (!cfg.anthropicApiKey) return null;
  const cats = ['interested', 'not_now', 'referral', 'wrong_contact', 'opt_out', 'ooo', 'other'];
  try {
    const r = await ask(
      `Categorize a reply to a staffing firm's cold email. Answer only with JSON: {"category": one of ${JSON.stringify(cats)}, "referralEmail": email address if they point to someone else, else null}.`,
      `Subject: ${subject}\n\n${(text || '').slice(0, 2000)}`,
    );
    return r && cats.includes(r.category) ? r : null;
  } catch { return null; }
}

/**
 * Ask for a JSON answer, optionally letting the model search the web.
 * Returns the parsed JSON (object or array) or throws.
 */
export async function askJson(system, user, { model = cfg.anthropicModel, webSearch = 0, webFetch = 0, maxTokens = 4000 } = {}) {
  if (!cfg.anthropicApiKey) throw new Error('ANTHROPIC_API_KEY is not set on Railway');
  const list = [];
  if (webSearch) list.push({ type: 'web_search_20250305', name: 'web_search', max_uses: webSearch });
  if (webFetch) list.push({ type: 'web_fetch_20250910', name: 'web_fetch', max_uses: webFetch, max_content_tokens: 60000 });
  const tools = list.length ? list : undefined;
  const messages = [{ role: 'user', content: user }];
  let text = '';
  for (let turn = 0; turn < 4; turn++) {
    let res;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': cfg.anthropicApiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', ...(webFetch ? { 'anthropic-beta': 'web-fetch-2025-09-10' } : {}) },
        body: JSON.stringify({ model, max_tokens: maxTokens, system, messages, ...(tools ? { tools } : {}) }),
      });
      if (res.status !== 429 && res.status !== 529 && res.status < 500) break;
      await new Promise((r) => setTimeout(r, 4000 * (attempt + 1)));
    }
    if (!res.ok) throw new Error(`AI request failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
    const json = await res.json();
    text += (json.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    if (json.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: json.content });
  }
  const m = text.match(/```(?:json)?\s*([\s\S]*?)```/) || text.match(/(\[[\s\S]*\]|\{[\s\S]*\})/);
  if (!m) throw new Error('AI answer had no JSON');
  return JSON.parse(m[1]);
}
