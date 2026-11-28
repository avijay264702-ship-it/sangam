'use strict';
const http = require('http');
// Sangam - the whole website in one file (server + ranking + page).

// ===== FEEDS =====
const config = {
  "sources": {
    "et":    { "name": "The Economic Times", "short": "ET",  "color": "#D9482B" },
    "hindu": { "name": "The Hindu",          "short": "TH",  "color": "#1F6F5C" },
    "dc":    { "name": "Deccan Chronicle",   "short": "DC",  "color": "#7A3FB5" }
  },
  "feeds": [
    { "source": "et",    "topic": null,        "url": "https://economictimes.indiatimes.com/rssfeedstopstories.cms" },
    { "source": "et",    "topic": "business",  "url": "https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms" },
    { "source": "et",    "topic": "tech",      "url": "https://economictimes.indiatimes.com/tech/rssfeeds/13357270.cms" },
    { "source": "hindu", "topic": null,        "url": "https://www.thehindu.com/feeder/default.rss" },
    { "source": "hindu", "topic": "india",     "url": "https://www.thehindu.com/news/national/feeder/default.rss" },
    { "source": "hindu", "topic": "world",     "url": "https://www.thehindu.com/news/international/feeder/default.rss" },
    { "source": "hindu", "topic": "business",  "url": "https://www.thehindu.com/business/feeder/default.rss" },
    { "source": "hindu", "topic": "local",     "url": "https://www.thehindu.com/news/national/andhra-pradesh/feeder/default.rss" },
    { "source": "hindu", "topic": "local",     "url": "https://www.thehindu.com/news/national/telangana/feeder/default.rss" },
    { "source": "hindu", "topic": "sports",    "url": "https://www.thehindu.com/sport/feeder/default.rss" },
    { "source": "dc",    "topic": null,        "url": "https://www.deccanchronicle.com/rss_feed/" },
    { "source": "dc",    "topic": null,        "type": "sitemap", "url": "https://www.deccanchronicle.com/news-sitemap-daily.xml" }
  ]
};

// ===== RSS PARSER =====
const rssLib = (() => {
  const module = { exports: {} };
// Minimal dependency-free RSS/Atom parser. Good enough for news feeds.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—' };

function decode(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}

function clean(s) {
  if (!s) return '';
  s = s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  s = decode(s);                       // entity-encoded HTML becomes real tags...
  s = s.replace(/<[^>]*>/g, ' ');      // ...which we strip
  return decode(s).replace(/\s+/g, ' ').trim();
}

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? m[1] : '';
}

function atomLink(block) {
  const m = block.match(/<link[^>]*href=["']([^"']+)["'][^>]*>/i);
  return m ? decode(m[1]) : '';
}

function parseFeed(xml) {
  const items = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  for (const b of blocks) {
    const title = clean(tag(b, 'title'));
    let link = clean(tag(b, 'link')) || atomLink(b) || clean(tag(b, 'guid'));
    const summary = clean(tag(b, 'description') || tag(b, 'summary') || tag(b, 'content:encoded')).slice(0, 280);
    const dateStr = clean(tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated') || tag(b, 'dc:date'));
    const t = Date.parse(dateStr);
    if (!title || !/^https?:\/\//.test(link)) continue;
    items.push({ title, link, summary, publishedAt: Number.isNaN(t) ? null : t });
  }
  return items;
}

// Google News sitemap fallback (used for Deccan Chronicle's news-sitemap-daily.xml)
function parseNewsSitemap(xml) {
  const items = [];
  for (const b of xml.match(/<url>[\s\S]*?<\/url>/gi) || []) {
    const link = clean(tag(b, 'loc'));
    const title = clean(tag(b, 'news:title'));
    const t = Date.parse(clean(tag(b, 'news:publication_date')));
    if (!title || !/^https?:\/\//.test(link)) continue;
    items.push({ title, link, summary: '', publishedAt: Number.isNaN(t) ? null : t });
  }
  return items;
}

module.exports = { parseFeed, parseNewsSitemap };

  return module.exports;
})();
const { parseFeed, parseNewsSitemap } = rssLib;

// ===== RANKING ALGORITHM =====
const rankLib = (() => {
  const module = { exports: {} };
// The Sangam ranking algorithm.
//   1. Cluster: stories about the same event (across or within sources) merge into one card.
//   2. Score:   score = 100 * (0.50*freshness + 0.30*coverage + 0.20*prominence)
//        freshness  = 0.5 ^ (ageHours / 6)            -> halves every 6 hours
//        coverage   = (sources covering - 1) / (total sources - 1)
//        prominence = how high the story sat in its own site's feed (1 = top)
//   3. Balance: when picking the next story, subtract a penalty if the same lead source
//      already filled the last few slots, so one outlet cannot dominate the page.

const WEIGHTS = { freshness: 0.5, coverage: 0.3, prominence: 0.2 };
const HALF_LIFE_HOURS = 6;
const BALANCE_WINDOW = 3;
const BALANCE_PENALTY = 7;
const SIMILARITY = 0.34;

const STOP = new Set(('a an the and or but of to in on at for from by with as is are was were be been it its this that these those ' +
  'after before over under into out up down off about amid says say said will would could should may might can new news ' +
  'how why what when who which here there their his her than then also not no more most live updates update ' +
  'india indian').split(' '));

function tokens(title) {
  return new Set(
    title.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
      .filter(w => w.length > 2 && !STOP.has(w))
      .map(w => w.replace(/(ing|ed|es|s)$/, ''))
  );
}

function similar(a, b) {
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  if (shared < 2) return false;
  const union = a.size + b.size - shared;
  const overlap = shared / Math.min(a.size, b.size);
  return (shared >= 3 && shared / union >= SIMILARITY) || (shared >= 2 && overlap >= 0.75);
}

const TOPIC_WORDS = {
  business: /\b(sensex|nifty|stock|market|rbi|rupee|gdp|inflation|bank|ipo|shares|earnings|profit|tax|gst|economy|economic|trade|investor|budget|crore|sebi)\b/i,
  local: /\b(hyderabad|telangana|andhra|amaravati|vijayawada|visakhapatnam|vizag|tirupati|warangal|chandrababu|revanth|ghmc)\b/i,
  sports: /\b(cricket|ipl|bcci|football|tennis|olympic|match|tournament|kohli|hockey|badminton|kabaddi|test series|world cup)\b/i,
  tech: /\b(ai|startup|software|smartphone|chip|semiconductor|cyber|app|google|apple|microsoft|openai|tech)\b/i,
  world: /\b(us|u\.s\.|china|russia|ukraine|gaza|israel|pakistan|un|nato|europe|trump|biden|putin|iran)\b/i,
  entertainment: /\b(film|movie|bollywood|tollywood|box office|actor|actress|trailer|ott|series|singer|director)\b/i,
  politics: /\b(bjp|congress|parliament|lok sabha|rajya sabha|election|minister|chief minister|mla|mp|supreme court|high court|modi|bill)\b/i,
};

function classify(item) {
  if (item.topic) return item.topic;
  const text = `${item.title} ${item.summary || ''}`;
  for (const t of ['local', 'sports', 'business', 'entertainment', 'tech', 'world', 'politics']) {
    if (TOPIC_WORDS[t].test(text)) return t === 'politics' ? 'india' : t;
  }
  return 'india';
}

function cluster(items) {
  const clusters = [];
  for (const it of items) {
    const tk = tokens(it.title);
    const home = clusters.find(c => similar(tk, c.tokens));
    if (home) {
      if (!home.items.some(x => x.link === it.link)) home.items.push(it);
      for (const t of tk) home.tokens.add(t);
    } else {
      clusters.push({ tokens: tk, items: [it] });
    }
  }
  return clusters;
}

function scoreClusters(clusters, totalSources, now = Date.now()) {
  return clusters.map(c => {
    const sources = [...new Set(c.items.map(i => i.source))];
    const lead = c.items.slice().sort((a, b) => (b.prominence - a.prominence) || ((b.publishedAt || 0) - (a.publishedAt || 0)))[0];
    const newest = Math.max(...c.items.map(i => i.publishedAt || 0)) || now;
    const ageH = Math.max(0, (now - newest) / 36e5);
    const freshness = Math.pow(0.5, ageH / HALF_LIFE_HOURS);
    const coverage = totalSources > 1 ? (sources.length - 1) / (totalSources - 1) : 0;
    const prominence = Math.max(...c.items.map(i => i.prominence));
    const score = 100 * (WEIGHTS.freshness * freshness + WEIGHTS.coverage * coverage + WEIGHTS.prominence * prominence);
    return {
      id: Buffer.from(lead.link).toString('base64url').slice(-12),
      title: lead.title,
      summary: lead.summary || c.items.find(i => i.summary)?.summary || '',
      topic: classify(lead),
      publishedAt: newest,
      leadSource: lead.source,
      sources,
      links: c.items.map(i => ({ source: i.source, title: i.title, url: i.link })),
      score,
      breakdown: {
        freshness: Math.round(freshness * 100),
        coverage: Math.round(coverage * 100),
        prominence: Math.round(prominence * 100),
      },
    };
  });
}

function balance(scored) {
  const pool = scored.slice().sort((a, b) => b.score - a.score);
  const out = [];
  while (pool.length) {
    const recent = out.slice(-BALANCE_WINDOW).map(s => s.leadSource);
    let best = 0, bestVal = -Infinity;
    pool.forEach((s, i) => {
      const val = s.score - BALANCE_PENALTY * recent.filter(r => r === s.leadSource).length;
      if (val > bestVal) { bestVal = val; best = i; }
    });
    out.push(pool.splice(best, 1)[0]);
  }
  return out;
}

// items: [{source, topic?, title, link, summary, publishedAt, prominence}]
function rank(items, totalSources = 3, now = Date.now()) {
  return balance(scoreClusters(cluster(items), totalSources, now));
}

module.exports = { rank, tokens, similar, classify, cluster, WEIGHTS, HALF_LIFE_HOURS };

  return module.exports;
})();
const { rank } = rankLib;

// ===== DEMO STORIES =====
const sampleLib = (() => {
  const module = { exports: {} };
// Demo stories shown only when live feeds cannot be reached. Clearly flagged in the UI.
const H = 36e5;
function sample(now = Date.now()) {
  const mk = (source, topic, title, summary, hrs, prominence) =>
    ({ source, topic, title, summary, link: `https://example.com/demo/${source}/${encodeURIComponent(title).slice(0, 40)}`, publishedAt: now - hrs * H, prominence });
  return [
    mk('et', 'business', 'Sensex and Nifty close higher as banking stocks lead the rally', 'Benchmarks ended the session in the green on strong buying in private lenders.', 1.2, 0.95),
    mk('hindu', 'business', 'Sensex, Nifty end higher on banking stocks rally', 'Domestic indices rose as financial shares gained.', 1.8, 0.8),
    mk('dc', null, 'Sensex Nifty rally higher banking stocks lead gains', '', 2.1, 0.7),
    mk('hindu', 'local', 'Hyderabad Metro announces extended service hours for weekend', 'Services will run later on Friday and Saturday nights.', 3, 0.9),
    mk('dc', null, 'Hyderabad Metro extends weekend service hours', '', 3.5, 0.85),
    mk('et', 'tech', 'Indian startups raise record funding in AI infrastructure', 'Venture investors are backing compute and data-centre plays.', 2.5, 0.8),
    mk('hindu', 'india', 'Parliament winter session: opposition demands debate on farm prices', 'Members raised the issue on the first day of proceedings.', 4, 0.9),
    mk('dc', null, 'Winter session of Parliament begins amid opposition protest over farm prices', '', 4.2, 0.9),
    mk('hindu', 'world', 'Global leaders meet to discuss climate finance commitments', 'Negotiators aim to close the gap in funding for developing nations.', 6, 0.7),
    mk('dc', 'sports', 'India clinch ODI series with comfortable chase', 'The visitors were bowled out cheaply before the chase.', 5, 0.75),
    mk('hindu', 'sports', 'India win ODI series after comfortable chase', 'A fluent half-century anchored the successful chase.', 5.5, 0.7),
    mk('et', 'business', 'RBI keeps repo rate unchanged, signals cautious stance on inflation', 'The central bank said growth remains resilient.', 9, 0.9),
    mk('hindu', 'business', 'RBI holds repo rate steady, signals cautious inflation stance', 'Governor said risks remain balanced.', 9.5, 0.85),
    mk('dc', 'local', 'Andhra Pradesh cabinet approves new industrial corridor plan', '', 7, 0.6),
    mk('hindu', 'local', 'Andhra Pradesh cabinet clears industrial corridor proposal', 'The project is expected to generate employment.', 8, 0.65),
    mk('dc', 'entertainment', 'Tollywood film opens strongly at the box office', '', 10, 0.5),
    mk('et', 'tech', 'Smartphone shipments in India grow for the third straight quarter', 'Premium segment drives the growth.', 14, 0.6),
  ];
}
module.exports = { sample };

  return module.exports;
})();
const { sample } = sampleLib;

// ===== THE WEB PAGE =====
const PAGES = {
  html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sangam - three newsrooms, one ranked front page</title>
<meta name="description" content="Headlines from The Economic Times, The Hindu and Deccan Chronicle, merged and ranked by freshness, coverage and prominence.">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,500;12..96,700;12..96,800&family=Newsreader:opsz,wght@6..72,400;6..72,500&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/style.css">
</head>
<body>
<header class="masthead">
  <div class="wrap bar">
    <a class="brand" href="/" aria-label="Sangam home">
      <svg class="mark" viewBox="0 0 40 24" aria-hidden="true"><circle cx="9" cy="12" r="8" fill="var(--et)"/><circle cx="20" cy="12" r="8" fill="var(--hindu)" style="mix-blend-mode:multiply"/><circle cx="31" cy="12" r="8" fill="var(--dc)" style="mix-blend-mode:multiply"/></svg>
      <span>Sangam</span>
    </a>
    <form id="search" role="search"><label class="sr" for="q">Search headlines</label><input id="q" type="search" placeholder="Search headlines" autocomplete="off"></form>
  </div>
  <nav class="wrap topics" id="topics" aria-label="Topics"></nav>
</header>

<main class="wrap">
  <div id="demo" class="demo" hidden>These are demo stories. The live feeds could not be reached from this server, so the headlines and links are placeholders.</div>
  <p class="status" id="status" aria-live="polite">Loading stories</p>
  <section id="lead" aria-label="Lead story"></section>
  <section id="list" aria-label="More stories"></section>
</main>

<footer class="wrap foot">
  <p>Sangam shows headlines and short snippets and links to the original article on each publisher's site. Stories are ranked by freshness, how many outlets cover them, and how prominently each outlet placed them. Open <em>How it was ranked</em> on any story to see its numbers.</p>
  <p id="legend" class="legend"></p>
</footer>
<script src="/app.js"></script>
</body>
</html>
`,
  css: `:root{
  --bg:#EDF0F3; --surface:#F8F9FB; --ink:#0F1B2D; --muted:#5A6678; --rule:#CBD3DC; --accent:#2338D9;
  --et:#D9482B; --hindu:#1F6F5C; --dc:#7A3FB5;
  --head:'Bricolage Grotesque',system-ui,sans-serif; --body:'Newsreader',Georgia,serif;
}
@media (prefers-color-scheme:dark){
  :root{--bg:#0E1622; --surface:#152132; --ink:#E8EDF4; --muted:#93A1B5; --rule:#2A384D; --accent:#8C9BFF;
        --et:#F26B4F; --hindu:#3FB596; --dc:#B07CE8}
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:400 1.0625rem/1.55 var(--body)}
a{color:inherit}
.wrap{width:min(100% - 32px,860px);margin-inline:auto}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px;border-radius:3px}

.masthead{border-bottom:1px solid var(--rule);background:var(--bg);position:sticky;top:0;z-index:5}
.bar{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 0 6px}
.brand{display:flex;align-items:center;gap:10px;text-decoration:none;font:800 1.7rem/1 var(--head);letter-spacing:-.03em}
.mark{width:44px;height:26px}
#search input{font:inherit;font-size:.95rem;width:min(44vw,240px);padding:8px 12px;border:1px solid var(--rule);border-radius:8px;background:var(--surface);color:var(--ink)}
.topics{display:flex;gap:4px;overflow-x:auto;padding:4px 0 10px;scrollbar-width:none}
.topics button{font:600 .9rem var(--head);white-space:nowrap;padding:7px 13px;border:0;border-radius:999px;background:transparent;color:var(--muted);cursor:pointer}
.topics button:hover{color:var(--ink)}
.topics button[aria-pressed=true]{background:var(--ink);color:var(--bg)}

.demo{margin:16px 0 0;padding:10px 14px;border-left:4px solid var(--et);background:var(--surface);font-size:.95rem}
.status{color:var(--muted);font-size:.9rem;margin:18px 0 8px}

/* lead story: the one big moment */
.lead{padding:20px 0 28px;border-bottom:2px solid var(--ink)}
.lead h1{font:800 clamp(1.9rem,5.5vw,3.1rem)/1.05 var(--head);letter-spacing:-.025em;margin:12px 0 12px;text-wrap:balance}
.lead h1 a{text-decoration:none}
.lead h1 a:hover{text-decoration:underline;text-decoration-thickness:3px;text-underline-offset:5px}
.lead p.sum{font-size:1.2rem;color:var(--muted);max-width:60ch;margin:0 0 14px}

/* story rows */
.story{display:grid;grid-template-columns:2.4rem 1fr;gap:0 14px;padding:18px 0;border-bottom:1px solid var(--rule)}
.rank{font:700 1.15rem/1.6 var(--head);color:var(--muted);text-align:right;font-variant-numeric:tabular-nums}
.story h2{font:700 1.3rem/1.22 var(--head);letter-spacing:-.01em;margin:0 0 6px;text-wrap:balance}
.story h2 a{text-decoration:none}
.story h2 a:hover{text-decoration:underline;text-underline-offset:4px}
.story .sum{margin:0 0 8px;color:var(--muted)}

.meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;font:500 .85rem var(--head);color:var(--muted)}
.dots{display:inline-flex}
.dot{width:14px;height:14px;border-radius:50%;margin-right:-4px;border:2px solid var(--bg);background:var(--rule)}
.dot.on{background:var(--c)}
.dots.lg .dot{width:20px;height:20px;margin-right:-6px}
.pill{background:var(--surface);border:1px solid var(--rule);border-radius:999px;padding:1px 9px}
.score{font-variant-numeric:tabular-nums}

.srcs{display:flex;flex-wrap:wrap;gap:6px 8px;margin:10px 0 0}
.srcs a{font:600 .85rem var(--head);text-decoration:none;padding:4px 10px;border-radius:6px;background:var(--surface);border:1px solid var(--rule);border-left:4px solid var(--c)}
.srcs a:hover{border-color:var(--c)}

details{margin-top:10px;font:500 .85rem var(--head)}
summary{cursor:pointer;color:var(--accent);width:max-content}
.bars{display:grid;grid-template-columns:auto 1fr 2.6rem;gap:6px 10px;align-items:center;margin-top:8px;max-width:420px;color:var(--muted)}
.bar-track{height:8px;border-radius:4px;background:var(--rule);overflow:hidden}
.bar-fill{height:100%;background:var(--accent);border-radius:4px;transition:width .35s ease}
.bars b{text-align:right;color:var(--ink);font-variant-numeric:tabular-nums}

.empty{padding:40px 0;color:var(--muted)}
.foot{padding:28px 0 48px;color:var(--muted);font-size:.95rem}
.legend{display:flex;flex-wrap:wrap;gap:6px 16px;font:500 .85rem var(--head)}
.legend span{display:inline-flex;align-items:center;gap:6px}
.legend i{width:12px;height:12px;border-radius:50%;background:var(--c)}

@media (max-width:560px){
  .story{grid-template-columns:1.6rem 1fr;gap:0 8px}
  #search input{width:38vw}
  .brand{font-size:1.45rem}
}
@media (prefers-reduced-motion:reduce){*{transition:none!important;scroll-behavior:auto!important}}
`,
  js: `'use strict';
const TOPICS = [['top', 'Top'], ['india', 'India'], ['business', 'Business'], ['local', 'Telangana & Andhra'], ['world', 'World'], ['tech', 'Tech'], ['sports', 'Sports'], ['entertainment', 'Entertainment']];
const $ = id => document.getElementById(id);
const state = { topic: 'top', q: '' };
let sources = {};

function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

function ago(ts) {
  const m = Math.max(1, Math.round((Date.now() - ts) / 60000));
  if (m < 60) return \`\${m} min ago\`;
  const h = Math.round(m / 60);
  return h < 24 ? \`\${h} hr ago\` : \`\${Math.round(h / 24)} d ago\`;
}

function dots(s, lg) {
  const all = Object.keys(sources);
  return \`<span class="dots\${lg ? ' lg' : ''}" role="img" aria-label="Covered by \${s.sources.map(k => sources[k].name).join(', ')}">\` +
    all.map(k => \`<span class="dot\${s.sources.includes(k) ? ' on' : ''}" style="--c:\${sources[k].color}"></span>\`).join('') + '</span>';
}

function meta(s, lg) {
  const n = s.sources.length;
  return \`<div class="meta">\${dots(s, lg)}<span>\${n === 1 ? sources[s.sources[0]].name : \`\${n} of \${Object.keys(sources).length} outlets\`}</span>
    <span>\${ago(s.publishedAt)}</span><span class="pill">\${esc((TOPICS.find(t => t[0] === s.topic) || [0, s.topic])[1])}</span>
    <span class="score">Score \${Math.round(s.score)}</span></div>\`;
}

function links(s) {
  return \`<div class="srcs">\${s.links.map(l => \`<a href="\${esc(l.url)}" target="_blank" rel="noopener" style="--c:\${sources[l.source].color}" title="\${esc(l.title)}">\${esc(sources[l.source].name)}</a>\`).join('')}</div>\`;
}

function why(s) {
  const row = (label, v) => \`<span>\${label}</span><span class="bar-track"><span class="bar-fill" style="display:block;width:\${v}%"></span></span><b>\${v}</b>\`;
  return \`<details><summary>How it was ranked</summary><div class="bars">
    \${row('Freshness', s.breakdown.freshness)}\${row('Coverage', s.breakdown.coverage)}\${row('Prominence', s.breakdown.prominence)}</div></details>\`;
}

function lead(s) {
  return \`<article class="lead">\${meta(s, true)}<h1><a href="\${esc(s.links[0].url)}" target="_blank" rel="noopener">\${esc(s.title)}</a></h1>
    \${s.summary ? \`<p class="sum">\${esc(s.summary)}</p>\` : ''}\${links(s)}\${why(s)}</article>\`;
}

function row(s, i) {
  return \`<article class="story"><div class="rank" aria-hidden="true">\${i}</div><div>
    <h2><a href="\${esc(s.links[0].url)}" target="_blank" rel="noopener">\${esc(s.title)}</a></h2>
    \${s.summary ? \`<p class="sum">\${esc(s.summary)}</p>\` : ''}\${meta(s)}\${links(s)}\${why(s)}</div></article>\`;
}

async function load() {
  $('status').textContent = 'Loading stories';
  try {
    const p = new URLSearchParams({ topic: state.topic, q: state.q });
    const res = await fetch('/api/news?' + p);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    sources = data.sources;
    $('demo').hidden = !data.demo;
    $('legend').innerHTML = Object.values(sources).map(s => \`<span><i style="--c:\${s.color}"></i>\${esc(s.name)}</span>\`).join('');
    const [first, ...rest] = data.stories;
    $('lead').innerHTML = first ? lead(first) : '';
    $('list').innerHTML = first ? rest.map((s, i) => row(s, i + 2)).join('') : '<p class="empty">No stories match. Try another topic or clear the search.</p>';
    $('status').textContent = data.updatedAt ? \`\${data.stories.length} stories, updated \${ago(data.updatedAt)}\` : '';
  } catch (e) {
    $('status').textContent = 'Could not load stories. Check your connection and reload the page.';
  }
}

function drawTopics() {
  $('topics').innerHTML = TOPICS.map(([k, n]) => \`<button type="button" data-t="\${k}" aria-pressed="\${k === state.topic}">\${esc(n)}</button>\`).join('');
}
$('topics').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  state.topic = b.dataset.t; drawTopics(); load();
});
let timer;
$('q').addEventListener('input', e => { clearTimeout(timer); timer = setTimeout(() => { state.q = e.target.value; load(); }, 250); });
$('search').addEventListener('submit', e => e.preventDefault());
drawTopics(); load();
setInterval(load, 5 * 60 * 1000);
`,
};

// ===== SERVER =====

const PORT = process.env.PORT || 3000;
const REFRESH_MS = (+process.env.REFRESH_MINUTES || 15) * 60 * 1000;
const FORCE_SAMPLE = process.env.SAMPLE === '1';
const MAX_AGE_MS = 48 * 36e5;
const UA = 'Mozilla/5.0 (compatible; SangamNews/1.0; +headline aggregator, links back to originals)';

let state = { stories: [], updatedAt: null, demo: false, feedStatus: [] };

async function fetchFeed(feed) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    const res = await fetch(feed.url, { headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/xml, text/xml, */*' }, signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();
    const parsed = feed.type === 'sitemap' ? parseNewsSitemap(xml) : parseFeed(xml);
    if (!parsed.length) throw new Error('no items found');
    // prominence: 1.0 for the first item in a feed, falling to ~0 at the end
    return parsed.map((it, i) => ({ ...it, source: feed.source, topic: feed.topic, prominence: 1 - i / parsed.length }));
  } finally { clearTimeout(timer); }
}

async function refresh() {
  const now = Date.now();
  let items = [], status = [];
  if (!FORCE_SAMPLE) {
    const results = await Promise.allSettled(config.feeds.map(fetchFeed));
    results.forEach((r, i) => {
      const f = config.feeds[i];
      if (r.status === 'fulfilled') { items.push(...r.value); status.push({ url: f.url, ok: true, count: r.value.length }); }
      else status.push({ url: f.url, ok: false, error: String(r.reason && r.reason.message || r.reason) });
    });
    items = items.filter(it => !it.publishedAt || now - it.publishedAt < MAX_AGE_MS);
    items.forEach(it => { if (!it.publishedAt) it.publishedAt = now - 6 * 36e5; });
  }
  const demo = items.length === 0;
  if (demo) items = sample(now);
  const stories = rank(items, Object.keys(config.sources).length, now);
  state = { stories, updatedAt: now, demo, feedStatus: status };
  const ok = status.filter(s => s.ok).length;
  console.log(`[${new Date(now).toISOString()}] ${demo ? 'DEMO DATA' : 'live'}: ${stories.length} stories, ${ok}/${status.length} feeds ok`);
  status.filter(s => !s.ok).forEach(s => console.log(`  failed: ${s.url} (${s.error})`));
}

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': type.startsWith('application/json') ? 'public, max-age=60' : 'public, max-age=300' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/news') {
    const topic = url.searchParams.get('topic');
    const q = (url.searchParams.get('q') || '').toLowerCase().trim();
    let stories = state.stories;
    if (topic && topic !== 'top') stories = stories.filter(s => s.topic === topic);
    if (q) stories = stories.filter(s => (s.title + ' ' + s.summary).toLowerCase().includes(q));
    return send(res, 200, { sources: config.sources, updatedAt: state.updatedAt, demo: state.demo, stories: stories.slice(0, 80) });
  }
  if (url.pathname === '/api/health') return send(res, 200, { ok: true, updatedAt: state.updatedAt, demo: state.demo, feeds: state.feedStatus });
  if (url.pathname === '/' || url.pathname === '/index.html') return send(res, 200, PAGES.html, 'text/html; charset=utf-8');
  if (url.pathname === '/style.css') return send(res, 200, PAGES.css, 'text/css');
  if (url.pathname === '/app.js') return send(res, 200, PAGES.js, 'text/javascript');
  return send(res, 404, 'Not found', 'text/plain');
});

refresh().catch(e => console.error(e)).finally(() => {
  setInterval(() => refresh().catch(e => console.error(e)), REFRESH_MS);
  server.listen(PORT, () => console.log(`Sangam running on port ${PORT}`));
});
