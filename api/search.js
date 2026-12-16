// Lookout search API: runs on Vercel, keeps the API keys secret.
// Environment variables (set in Vercel > Settings > Environment Variables):
//   JSEARCH_KEY  - RapidAPI key for JSearch (OpenWeb Ninja)
//   SERPAPI_KEY  - SerpApi key (Google Jobs)
//   ADZUNA_ID, ADZUNA_KEY - optional, only if you have a paid Adzuna plan

const TZ = 'Asia/Kolkata';
const dayStr = d => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const clean = (s, n = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const httpsOnly = u => (typeof u === 'string' && /^https:\/\//i.test(u) ? u : '');

export const config = { maxDuration: 30 };

async function getJSON(url, opts = {}, ms = 12000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await r.text();
    if (!r.ok) throw new Error('HTTP ' + r.status + (text ? ': ' + text.slice(0, 120) : ''));
    return JSON.parse(text);
  } finally { clearTimeout(t); }
}

// "3 days ago", "5 hours ago", "30+ days ago", "just posted" -> YYYY-MM-DD (India time)
function relToDate(s) {
  if (!s) return null;
  const m = /(\d+)\+?\s*(minute|hour|day|week|month)/i.exec(s);
  const now = Date.now();
  if (/just|today|now/i.test(s) && !m) return dayStr(new Date(now));
  if (!m) return null;
  const n = +m[1], u = m[2].toLowerCase();
  const ms = { minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5, month: 2592e6 }[u];
  return dayStr(new Date(now - n * ms));
}

async function fromJSearch(p, city, key) {
  const date = { 1: 'today', 3: '3days', 7: 'week' }[p.days] || 'week';
  const q = new URLSearchParams({
    query: p.role + ' jobs in ' + (city || 'India'),
    page: '1', num_pages: '1', country: 'in', date_posted: date,
  });
  if (p.mode === 'Remote') q.set('work_from_home', 'true');
  // JSearch has moved its search path between versions, so try the known ones in order.
  let d, lastErr;
  for (const path of ['/search', '/search-v2', '/job-search']) {
    try {
      d = await getJSON('https://jsearch.p.rapidapi.com' + path + '?' + q, {
        headers: { 'x-rapidapi-key': key, 'x-rapidapi-host': 'jsearch.p.rapidapi.com' },
      }, 22000);
      break;
    } catch (e) { lastErr = e; if (!/HTTP 404/.test(String(e.message))) throw e; }
  }
  if (!d) throw lastErr;
  // v5 returns { data: { jobs: [...] } }, older versions { data: [...] }
  const list = Array.isArray(d.data) ? d.data : (d.data && Array.isArray(d.data.jobs) ? d.data.jobs : []);
  return list.filter(j => !j.job_country || j.job_country === 'IN').map(j => ({
    title: clean(j.job_title, 120),
    company: clean(j.employer_name, 80),
    location: clean(j.job_city ? [j.job_city, j.job_state].filter(Boolean).join(', ') : (j.job_is_remote ? 'Remote' : j.job_state || 'India'), 80),
    posted: j.job_posted_at_timestamp ? dayStr(new Date(j.job_posted_at_timestamp * 1000))
      : j.job_posted_at_datetime_utc ? dayStr(new Date(j.job_posted_at_datetime_utc)) : null,
    source: clean(j.job_publisher || 'JSearch', 40),
    url: httpsOnly(j.job_apply_link) || httpsOnly(j.job_google_link),
    salary: j.job_min_salary && j.job_max_salary ? fmtSalary(j.job_min_salary, j.job_max_salary, j.job_salary_period) : '',
    text: clean(j.job_description, 3000),
    via: 'JSearch',
  }));
}

async function fromSerpApi(p, city, key) {
  const q = new URLSearchParams({
    engine: 'google_jobs', q: p.role + ' jobs' + (city ? ' in ' + city : ''),
    location: city ? city + ', India' : 'India', gl: 'in', hl: 'en', api_key: key,
  });
  if (p.mode === 'Remote') q.set('ltype', '1');
  const d = await getJSON('https://serpapi.com/search.json?' + q, {}, 20000);
  if (d.error && !/hasn't returned any results/i.test(d.error)) throw new Error(d.error);
  return (d.jobs_results || []).map(j => {
    const ex = j.detected_extensions || {};
    const apply = (j.apply_options || []).find(a => httpsOnly(a.link));
    return {
      title: clean(j.title, 120),
      company: clean(j.company_name, 80),
      location: clean(j.location, 80),
      posted: relToDate(ex.posted_at || (j.extensions || []).find(x => /ago|posted/i.test(x))),
      source: clean(apply ? apply.title : (j.via || 'Google Jobs').replace(/^via\s+/i, ''), 40),
      url: apply ? apply.link : httpsOnly(j.share_link),
      salary: clean(ex.salary, 60),
      text: clean(j.description, 3000),
      via: 'Google Jobs',
    };
  });
}

async function fromAdzuna(p, city, id, key) {
  const q = new URLSearchParams({
    app_id: id, app_key: key, what: p.role, results_per_page: '20', sort_by: 'date', max_days_old: String(p.days),
  });
  if (city) q.set('where', city);
  const d = await getJSON('https://api.adzuna.com/v1/api/jobs/in/search/1?' + q);
  return (d.results || []).map(j => ({
    title: clean(j.title, 120), company: clean(j.company && j.company.display_name, 80),
    location: clean(j.location && j.location.display_name, 80),
    posted: j.created ? dayStr(new Date(j.created)) : null, source: 'Adzuna', url: httpsOnly(j.redirect_url),
    salary: j.salary_min && j.salary_max && !j.salary_is_predicted ? fmtSalary(j.salary_min, j.salary_max, 'YEAR') : '',
    text: clean(j.description, 3000), via: 'Adzuna',
  }));
}

function fmtSalary(min, max, period) {
  const f = n => n >= 1e5 ? (n / 1e5).toFixed(n >= 1e6 ? 0 : 1).replace(/\.0$/, '') + ' L' : Math.round(n).toLocaleString('en-IN');
  const per = { YEAR: ' a year', MONTH: ' a month', HOUR: ' an hour' }[String(period).toUpperCase()] || '';
  return '₹' + f(min) + ' to ' + f(max) + per;
}

// Simple, explainable fit score: title words, skills, work type.
function score(j, p) {
  const words = s => String(s).toLowerCase().match(/[a-z0-9+#.]+/g) || [];
  const title = j.title.toLowerCase(), body = (j.title + ' ' + j.text).toLowerCase();
  const rw = words(p.role).filter(w => w.length > 2);
  const stem = w => w.slice(0, Math.max(4, w.length - 3));
  const titleHit = rw.length ? rw.filter(w => title.includes(stem(w))).length / rw.length : 0;
  const skills = (p.skills || []).filter(Boolean);
  const found = skills.filter(s => body.includes(s.toLowerCase()));
  const skillHit = skills.length ? found.length / skills.length : 0.5;
  const modeHit = !p.mode ? 1 : p.mode === 'Remote' ? (/remote|work from home|wfh/.test(body) ? 1 : 0.3)
    : p.mode === 'Hybrid' ? (/hybrid/.test(body) ? 1 : 0.5) : 0.8;
  const junior = ['under 1 year', '1 to 2 years'].includes(p.exp), senior = ['6 to 10 years', 'over 10 years'].includes(p.exp);
  const seniorTitle = /\b(senior|sr\.?|lead|principal|staff|manager|head|director|vp|architect)\b|\b(ii|iii|iv|2|3)\b/i.test(j.title);
  const juniorTitle = /\b(intern|internship|trainee|fresher|junior|jr\.?|entry|graduate|apprentice)\b/i.test(j.title);
  // Years asked for, from the title first, then from the description.
  const yt = /(\d{1,2})\s*\+?\s*(?:-|to|–)?\s*\d{0,2}\s*(?:years?|yrs?)\b/i.exec(j.title)
    || /(\d{1,2})\s*\+?\s*(?:-|to|–)?\s*\d{0,2}\s*(?:years?|yrs?)\s+(?:of\s+)?(?:relevant\s+|work\s+|professional\s+|industry\s+)?experience/i.exec(j.text);
  const need = yt ? +yt[1] : null;
  const allowed = { 'under 1 year': 1, '1 to 2 years': 2, '3 to 5 years': 5, '6 to 10 years': 10, 'over 10 years': 40 }[p.exp];
  const tooMuch = need !== null && allowed !== undefined && need > allowed + 1;
  let levelHit = junior ? (seniorTitle ? 0.15 : juniorTitle ? 1 : 0.8) : senior ? (juniorTitle ? 0.2 : seniorTitle ? 1 : 0.7) : (juniorTitle ? 0.6 : 1);
  if (tooMuch) levelHit = Math.min(levelHit, 0.15);
  let fit = Math.round(100 * (0.5 * titleHit + 0.25 * levelHit + 0.15 * skillHit + 0.1 * modeHit));
  if (levelHit < 0.5) fit = Math.min(fit, 45); // clear level mismatch is never a good fit
  const why = tooMuch ? 'Asks for ' + need + '+ years of experience'
    : levelHit < 0.5 ? (junior ? 'Asks for more experience than you have' : 'Looks junior for your experience')
    : found.length ? 'Mentions ' + found.slice(0, 3).join(', ')
    : titleHit === 1 && levelHit === 1 ? 'Title and level match you' : titleHit === 1 ? 'Title matches what you do' : '';
  return { fit, why };
}

function readInput(req) {
  const q = req.query || {};
  const list = v => (Array.isArray(v) ? v.join(',') : String(v || '')).split(',');
  return { role: q.role, exp: q.exp, skills: list(q.skills), cities: list(q.cities), mode: q.mode || '', days: q.days };
}

export default async function handler(req, res) {
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return res.status(405).json({ error: 'Use GET' }); }
  const b = readInput(req);
  const p = {
    role: clean(b.role, 80),
    exp: ['under 1 year', '1 to 2 years', '3 to 5 years', '6 to 10 years', 'over 10 years'].includes(b.exp) ? b.exp : '',
    skills: Array.isArray(b.skills) ? b.skills.map(s => clean(s, 40)).filter(Boolean).slice(0, 8) : [],
    cities: Array.isArray(b.cities) ? b.cities.map(s => clean(s, 40)).filter(Boolean).slice(0, 6) : [],
    mode: ['', 'Office', 'Hybrid', 'Remote'].includes(b.mode) ? b.mode : '',
    days: [1, 3, 7].includes(+b.days) ? +b.days : 3,
  };
  if (!p.role) return res.status(400).json({ error: 'Job title is required' });

  const { JSEARCH_KEY, SERPAPI_KEY, ADZUNA_ID, ADZUNA_KEY } = process.env;
  if (!JSEARCH_KEY && !SERPAPI_KEY) return res.status(500).json({ error: 'No API keys are set on the server' });

  // Keep free quotas safe: at most 2 cities per source.
  const cities = p.cities.length ? p.cities.slice(0, 2) : [''];
  const tasks = [];
  if (JSEARCH_KEY) cities.forEach(c => tasks.push(['JSearch', fromJSearch(p, c, JSEARCH_KEY)]));
  if (SERPAPI_KEY) tasks.push(['Google Jobs', fromSerpApi(p, cities[0], SERPAPI_KEY)]);
  if (ADZUNA_ID && ADZUNA_KEY) tasks.push(['Adzuna', fromAdzuna(p, cities[0], ADZUNA_ID, ADZUNA_KEY)]);

  const settled = await Promise.allSettled(tasks.map(t => t[1]));
  const status = {};
  let all = [];
  settled.forEach((r, i) => {
    const name = tasks[i][0];
    status[name] = status[name] || { name, ok: false, count: 0, error: '' };
    if (r.status === 'fulfilled') { status[name].ok = true; status[name].count += r.value.length; all = all.concat(r.value); }
    else if (!status[name].ok) {
      const msg = String(r.reason && r.reason.message || r.reason);
      console.error(name, msg); // visible in Vercel > Logs
      const code = (/HTTP (\d{3})/.exec(msg) || [])[1];
      const timedOut = /abort/i.test(msg) || (r.reason && r.reason.name === 'AbortError');
      status[name].error = timedOut ? 'Took too long, try again' : /429|quota|limit/i.test(msg) ? 'Monthly limit reached'
        : code === '401' || code === '403' ? 'Key not accepted' : code ? 'Unavailable (' + code + ')' : 'Unavailable: ' + msg.slice(0, 60);
    }
  });

  // Drop jobs without a link, de-duplicate by link and by title + company.
  const seenUrl = new Set(), seenKey = new Set();
  const today = new Date(dayStr(new Date()));
  const jobs = all.filter(j => j.url && j.title).filter(j => {
    const k = (j.title + '|' + j.company).toLowerCase().replace(/[^a-z0-9|]/g, '');
    if (seenUrl.has(j.url) || seenKey.has(k)) return false;
    seenUrl.add(j.url); seenKey.add(k); return true;
  }).filter(j => {
    if (!j.posted) return true; // kept, shown as "Date not shown" at the end
    return Math.round((today - new Date(j.posted)) / 864e5) <= p.days;
  }).filter(j => p.mode === 'Remote' || !/^(anywhere|worldwide)$/i.test(j.location.trim())).map(j => { const s = score(j, p); const { text, ...rest } = j; return { ...rest, ...s }; })
    .sort((a, b) => (b.posted || '0').localeCompare(a.posted || '0') || b.fit - a.fit)
    .slice(0, 40);

  // Same search within 30 minutes is served from Vercel's cache and uses no quota.
  res.setHeader('Cache-Control', 'public, s-maxage=1800, stale-while-revalidate=600');
  return res.status(200).json({ jobs, sources: Object.values(status) });
}
