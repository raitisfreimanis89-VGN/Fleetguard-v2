// Runs the real driver-apply code in Node with a fake database and a fake SMS bot.
// Usage: node driver-apply-test.mjs <path to driver-apply/index.ts>
import fs from 'node:fs';

const src = fs.readFileSync(process.argv[2], 'utf8');
let handler = null;
const leads = [];          // fake driver_leads (unique submission_key like the real index)
const sms = [];            // texts the bot would have sent
const marked = [];         // analytics sessions marked submitted
let insertDelay = 0;

function table(name) {
  if (name !== 'driver_leads') throw new Error('unexpected table ' + name);
  const q = { filters: [], head: false, countMode: null };
  const api = {
    select(_cols, opts) { if (opts && opts.head) { q.head = true; q.countMode = opts.count; } return api; },
    eq(col, val) { q.filters.push(r => r[col] === val); return api; },
    gte(col, val) { q.filters.push(r => r[col] >= val); return api; },
    maybeSingle() { const rows = leads.filter(r => q.filters.every(f => f(r))); return Promise.resolve({ data: rows[0] ? { id: rows[0].id } : null, error: null }); },
    then(res, rej) { const rows = leads.filter(r => q.filters.every(f => f(r))); return Promise.resolve(q.head ? { count: rows.length, error: null } : { data: rows, error: null }).then(res, rej); },
    insert(row) {
      return { select() { return { async single() {
        await new Promise(r => setTimeout(r, insertDelay));
        if (row.submission_key && leads.some(l => l.submission_key === row.submission_key)) return { data: null, error: { code: '23505', message: 'duplicate key' } };
        const rec = { ...row, id: 'lead-' + (leads.length + 1), created_at: new Date().toISOString() };
        leads.push(rec); return { data: { id: rec.id }, error: null };
      } }; } };
    },
    update(vals) { return { eq(col, val) { leads.filter(l => l[col] === val).forEach(l => Object.assign(l, vals)); return Promise.resolve({ error: null }); } }; },
  };
  return api;
}
const svc = { from: table, rpc: async (fn, args) => { marked.push(args.p_session); return { error: null }; } };
const env = { SUPABASE_URL: 'x', SERVICE_ROLE_KEY: 'x', GV_SERVICE_URL: 'http://bot', GV_SERVICE_SECRET: 's', CRM_TEST_KEY: 'k'.repeat(30) };

const body = src
  .replace(/^import .*$/gm, '')
  .replace(/serve\(/, '__serve(');
const run = new Function('Deno', 'createClient', '__serve', 'fetch', 'globalThis', 'AbortSignal', 'Response', body);
const fakeFetch = async (url, init) => { sms.push(JSON.parse(init.body)); return { ok: true }; };
const waits = [];
const g = { EdgeRuntime: { waitUntil: p => waits.push(p) } };
run({ env: { get: k => env[k] } }, () => svc, h => { handler = h; }, fakeFetch, g, AbortSignal, Response);

const post = async (payload, headers = {}) => {
  const res = await handler(new Request('http://x/driver-apply', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) }));
  await Promise.all(waits.splice(0));
  return res.json();
};
const base = { full_name: 'Test Driver', consent: true, recruiter: 'Either', program: 'Rental', source: 'indeed' };
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const reset = () => { leads.length = 0; sms.length = 0; marked.length = 0; };

// 1. Normal submission still works exactly as before: 1 lead, 1 text to Ray.
reset(); let r = await post({ ...base, phone: '5550102001', session_id: '11111111-1111-4111-8111-111111111111' });
ok(r.ok && leads.length === 1 && sms.length === 1 && marked.length === 1 && leads[0].test === false, 'normal submission');

// 2. Same submission key twice (lost reply → driver taps Send again): 1 lead, 1 text.
reset(); const key = '22222222-2222-4222-8222-222222222222';
await post({ ...base, phone: '5550102002', submission_key: key }); r = await post({ ...base, phone: '5550102002', submission_key: key });
ok(r.ok && leads.length === 1 && sms.length === 1, 'sequential retry: leads=' + leads.length + ' sms=' + sms.length);

// 3. Same key three times at the same moment: still 1 lead, 1 text.
reset(); insertDelay = 30; const key3 = '33333333-3333-4333-8333-333333333333';
const rs = await Promise.all([1, 2, 3].map(() => post({ ...base, phone: '5550102003', submission_key: key3 })));
insertDelay = 0;
ok(rs.every(x => x.ok) && leads.length === 1 && sms.length === 1, 'concurrent retries: leads=' + leads.length + ' sms=' + sms.length);

// 4. Two genuinely different submissions (different keys) from the same driver: 2 leads.
reset(); await post({ ...base, phone: '5550102004', submission_key: '44444444-4444-4444-8444-444444444441' });
await post({ ...base, phone: '5550102004', submission_key: '44444444-4444-4444-8444-444444444442' });
ok(leads.length === 2 && sms.length === 2, 'two genuine submissions');

// 5. Old cached page with no key: behaves exactly like today.
reset(); await post({ ...base, phone: '5550102005' }); await post({ ...base, phone: '5550102005' });
ok(leads.length === 2 && leads.every(l => l.submission_key === null), 'no key = old behaviour');

// 6. Garbage key is ignored, not stored.
reset(); await post({ ...base, phone: '5550102006', submission_key: 'not-a-uuid' });
ok(leads.length === 1 && leads[0].submission_key === null, 'bad key ignored');

// 7. Test mode needs the exact secret header; wrong header = normal path.
reset(); r = await post({ ...base, phone: '5550102007', submission_key: '77777777-7777-4777-8777-777777777777' }, { 'x-crm-test-key': 'k'.repeat(30) });
ok(r.test === true && leads[0].test === true && sms.length === 0 && marked.length === 0, 'test mode: saved as test, nobody texted');
reset(); r = await post({ ...base, phone: '5550102008' }, { 'x-crm-test-key': 'wrong' });
ok(!r.test && leads[0].test === false && sms.length === 1, 'wrong test key = normal');

// 8. Honeypot and validation unchanged.
reset(); r = await post({ ...base, phone: '5550102009', company: 'bot inc' });
ok(r.ok && leads.length === 0 && sms.length === 0, 'honeypot');
r = await post({ ...base, phone: '12' }); ok(r.error && leads.length === 0, 'bad phone rejected');

// 9. Meta click/browser IDs: valid ones stored, junk dropped, absent = null (old pages).
reset(); await post({ ...base, phone: '5550102010', fbc: 'fb.1.1733300000000.IwAR0abc_DEF-123', fbp: 'fb.1.1733300000000.1234567890' });
ok(leads[0].fbc === 'fb.1.1733300000000.IwAR0abc_DEF-123' && leads[0].fbp === 'fb.1.1733300000000.1234567890' && sms.length === 1, 'meta ids stored');
reset(); await post({ ...base, phone: '5550102011', fbc: '<script>x</script>', fbp: 'fb.1.abc.1' });
await post({ ...base, phone: '5550102012' });
ok(leads[0].fbc === null && leads[0].fbp === null && leads[1].fbc === null && leads[1].fbp === null, 'junk / missing meta ids = null');

console.log('driver-apply checks: PASS', pass, 'FAIL', fail);
