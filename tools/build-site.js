const fs = require('fs');
const path = require('path');
const { marked } = require('marked');

marked.setOptions({ gfm: true, breaks: false });

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'site');
const DOCS = path.join(ROOT, 'docs');
const SITE_NAME = 'Serverless Agent Harness';

const chapters = [
  { file: '01-the-loop.md', title: '1. The loop, distilled', short: 'The loop, distilled' },
  { file: '02-aws-mapping.md', title: '2. Mapping to AWS', short: 'Mapping to AWS' },
  { file: '03-durable-state.md', title: '3. The durable state plane', short: 'Durable state' },
  { file: '04-the-driver.md', title: '4. The driver, without a VM', short: 'The driver' },
  { file: '05-tools-and-sandbox.md', title: '5. Tools and the sandbox boundary', short: 'Tools & sandbox' },
  { file: '06-tradeoffs.md', title: '6. Where serverless strains', short: 'Where it strains' },
];

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// docs/01-the-loop.md -> 01-the-loop.html ; 05-tools-and-sandbox.md -> 05-tools-and-sandbox.html
function rewriteLinks(md) {
  return md
    .replace(/\]\(docs\/([^)\s]+)\.md(#[\w-]*)?\)/g, ']($1.html$2)')
    .replace(/\]\(([^)\s]+)\.md(#[\w-]*)?\)/g, ']($1.html$2)');
}

const steppers = {
  overview: {
    title: 'The loop, in seven steps',
    steps: [
      ['Input arrives', 'A message is queued in the inbox. Nothing is running yet.'],
      ['Claim', 'The driver claims the next input with a conditional write.'],
      ['Assemble', 'Prompt sections + tool schemas + history, derived from the log.'],
      ['Pre-step', 'Hooks may rewrite or reject; a rejection is still logged.'],
      ['Model call', 'The request is written to the log, then the model streams chunks.'],
      ['Tools', 'Ordered pre → concurrent execute → ordered post; results appended.'],
      ['Next', 'Tools owe another request, or the next input wakes the loop again.'],
    ],
  },
  reentrant: {
    title: 'Advanced by events, not a thread',
    steps: [
      ['Wake', 'SQS delivers "something to do"; the driver Lambda starts cold.'],
      ['Read', 'The driver reads the log and the inbox: next_step(log, inbox).'],
      ['Transition', 'One action: claim the input, call the model, or dispatch tools.'],
      ['Write', 'The outcome is appended to the log (a conditional write).'],
      ['Exit', 'The Lambda returns. No RAM, no thread, no socket survives.'],
      ['Re-enter', 'The next completion enqueues the next wake-up. Repeat.'],
    ],
  },
};

function renderStepper(name) {
  const s = steppers[name];
  if (!s) return '';
  const stepEls = s.steps.map(([label, desc], i) =>
    `<div class="step${i === 0 ? ' active' : ''}" data-title="${escapeHtml(label)}" data-desc="${escapeHtml(desc)}"><span class="step-num">${i + 1}</span><span class="step-label">${escapeHtml(label)}</span></div>`
  ).join('<div class="step-arrow">→</div>');
  const first = s.steps[0];
  return `
<div class="stepper" aria-label="${escapeHtml(s.title)}">
  <div class="stepper-track">${stepEls}</div>
  <p class="stepper-caption"><b>1 — ${escapeHtml(first[0])}.</b> ${escapeHtml(first[1])}</p>
  <div class="stepper-controls">
    <button type="button" class="stepper-play">▶ play</button>
    <button type="button" class="stepper-prev" aria-label="Previous step">←</button>
    <button type="button" class="stepper-next" aria-label="Next step">→</button>
    <span class="stepper-progress">1 / ${s.steps.length}</span>
  </div>
</div>`;
}

function renderMarkdown(md) {
  const blocks = [];
  md = md.replace(/```mermaid\s*\n([\s\S]*?)\n```/g, (_, code) => {
    const id = `MERMAIDBLOCK${blocks.length}`;
    blocks.push(code);
    return `\n\n${id}\n\n`;
  });
  let html = marked.parse(md);
  blocks.forEach((code, i) => {
    const pre = `<pre class="mermaid">${escapeHtml(code)}</pre>`;
    const wrapped = new RegExp(`<p>MERMAIDBLOCK${i}</p>`, 'g');
    html = html.replace(wrapped, pre);
    html = html.replace(`MERMAIDBLOCK${i}`, pre);
  });
  html = html.replace(/<p>\s*<!--\s*stepper:(\w+)\s*-->\s*<\/p>/g, (_, n) => renderStepper(n));
  html = html.replace(/<!--\s*stepper:(\w+)\s*-->/g, (_, n) => renderStepper(n));
  return html;
}

function pager(prev, next) {
  return `
  <nav class="pager" aria-label="chapter navigation">
    <span>${prev ? `<a href="${prev.href}">← ${escapeHtml(prev.label)}</a>` : ''}</span>
    <span class="next">${next ? `<a href="${next.href}">${escapeHtml(next.label)} →</a>` : ''}</span>
  </nav>`;
}

function page({ title, span, body, prev, next, count }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · ${SITE_NAME}</title>
<link rel="stylesheet" href="style.css">
</head>
<body>
<header class="topbar">
  <a class="nav-link" href="index.html">← Contents</a>
  <div class="brand">
    <span>${escapeHtml(span || SITE_NAME)}</span>
    <h1>${escapeHtml(title)}</h1>
  </div>
  <div class="topright">
    <a class="play-link" href="tour.html">▶ play</a>
    <span class="count">${count || ''}</span>
  </div>
</header>
<main>
${body}
${pager(prev, next)}
</main>
<script type="module">
  import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.esm.min.mjs';
  mermaid.initialize({
    startOnLoad: false,
    theme: 'neutral',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
  });
  mermaid.run({ querySelector: 'pre.mermaid' });
</script>
<script src="site.js"></script>
</body>
</html>`;
}

function build() {
  fs.mkdirSync(SITE, { recursive: true });

  // index (from README.md)
  let idx = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  idx = rewriteLinks(idx);
  idx = idx.replace(/^#\s+Serverless Agent Harness\s*\n+/, '');
  fs.writeFileSync(path.join(SITE, 'index.html'), page({
    title: SITE_NAME,
    span: 'A visual guide for AWS-first developers',
    body: renderMarkdown(idx),
    next: { href: '01-the-loop.html', label: 'Start reading' },
    count: '',
  }));

  // chapters
  chapters.forEach((ch, i) => {
    let md = fs.readFileSync(path.join(DOCS, ch.file), 'utf8');
    md = rewriteLinks(md);
    md = md.replace(/^#\s+.+\n+/, '');
    const out = ch.file.replace('.md', '.html');
    const prev = i === 0
      ? { href: 'index.html', label: 'Contents' }
      : { href: chapters[i - 1].file.replace('.md', '.html'), label: chapters[i - 1].short };
    const next = i < chapters.length - 1
      ? { href: chapters[i + 1].file.replace('.md', '.html'), label: chapters[i + 1].short }
      : null;
    fs.writeFileSync(path.join(SITE, out), page({
      title: ch.title,
      body: renderMarkdown(md),
      prev, next, count: `${i + 1}/${chapters.length}`,
    }));
  });

  console.log(`Built ${chapters.length + 1} pages in ${SITE}`);
}

build();
