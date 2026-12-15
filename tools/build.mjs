// Builds the static site in site/ from content/ and inventory/snapshots/.
// Pages reuse their saved live HTML, cleaned of WordPress, plugin code and scripts.
// Posts and video FAQs use the saved sample of their template with their own content.
// Run: node tools/build.mjs

import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, rmSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { buildCss } from './lib/css.mjs';
import { writeRedirects, writeSitemaps, writeRobots, writeHeaders, writeLlms } from './lib/seo.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SNAP = join(ROOT, 'inventory', 'snapshots');
const CONTENT = join(ROOT, 'content');
const SITE = join(ROOT, 'site');
const ORIGIN = 'https://thedrakelawfirm.com';
const POST_SAMPLE = '3-myths-regarding-alimony-in-colorado.html';
const FAQ_SAMPLE = 'video-faqs/addressing-missing-child-support-payments.html';
const ONLY = process.argv.slice(2);
// Staging is the default: no analytics, and every page tells search engines not to index it.
// Only SITE_MODE=production builds the public site.
const PRODUCTION = process.env.SITE_MODE === 'production'; // optional list of paths to build, for quick checks

const read = (p) => readFileSync(p, 'utf8');
const json = (p) => JSON.parse(read(p));

function loadItems() {
  const items = [];
  for (const type of ['page', 'post', 'video-faqs']) {
    const dir = join(CONTENT, type);
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
      const d = json(join(dir, f));
      d.type = type;
      items.push(d);
    }
  }
  return items;
}

function snapshotFile(path) {
  if (path === '/') return join(SNAP, 'index.html');
  return join(SNAP, path.replace(/^\/|\/$/g, '') + '.html');
}

const localUrl = (u) => (u || '').replace(/^https?:\/\/(www\.)?thedrakelawfirm\.com/i, '') || '/';

// ---------- cleaning ----------

const DROP_ATTRS = /^(data-(eae|id$|e-type|elementor-(post-type|type|id)|form_instance|recptcha_key|form_id|name|type|swiper|ti-|wpel|lazy)|aria-invalid$)/;

function cleanDoc($, styles) {
  $('script').each((_, el) => {
    if ($(el).attr('type') !== 'application/ld+json') $(el).remove();
  });
  $('noscript, link, meta[name=generator]').remove();
  $('body style, #page style').each((_, el) => {
    styles.push($(el).html());
    $(el).remove();
  });
  $('.pojo-a11y-toolbar, #pojo-a11y-toolbar, .pojo-skip-link').remove();
  $('[class]').each((_, el) => {
    const c = $(el).attr('class').split(/\s+/).filter((x) => x && x !== 'has_eae_slider' && x !== 'ff-form-loading');
    $(el).attr('class', c.join(' '));
  });
  $('*').each((_, el) => {
    for (const a of Object.keys(el.attribs || {})) {
      if (DROP_ATTRS.test(a)) $(el).removeAttr(a);
    }
  });
  // video widgets: keep the YouTube address the plugin kept in data-settings
  $('[data-settings]').each((_, el) => {
    const s = $(el).attr('data-settings');
    const m = s && s.match(/youtube_url&quot;:&quot;([^&]+)|"youtube_url":"([^"]+)"/);
    if (m) $(el).attr('data-video', (m[1] || m[2]).replace(/\\\//g, '/'));
    $(el).removeAttr('data-settings');
  });
  // links and media on our own domain become root-relative
  for (const a of ['href', 'src', 'srcset', 'action', 'poster']) {
    $(`[${a}]`).each((_, el) => {
      $(el).attr(a, $(el).attr(a).replace(/https?:\/\/(www\.)?thedrakelawfirm\.com(?=\/|$)/gi, ''));
    });
  }
  $('[style*="thedrakelawfirm.com"]').each((_, el) => {
    $(el).attr('style', $(el).attr('style').replace(/https?:\/\/(www\.)?thedrakelawfirm\.com/gi, ''));
  });
  convertForms($);
  polishPage($);
}

const SOURCE_FIELDS = ['campaign_url', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'gclid', 'msclkid'];
const DISCLAIMER = '<p class="form-disclaimer">Submitting this form does not create an attorney-client relationship. Please do not include confidential information.</p>';
const LOGO_ALT = 'Divorce and Family Law Attorney in Golden & Lakewood, CO';

// Fluent Forms become Netlify forms with the same fields and look.
function convertForms($) {
  $('form.frm-fluent-form').each((_, el) => {
    const f = $(el);
    const id = (f.attr('id') || '').replace('fluentform_', '') || 'x';
    const name = `contact-form-${id}`;
    const action = name === 'contact-form-5' ? '/no-drama-divorce-guide/thank-you/' : '/thank-you/';
    f.attr({ name, method: 'POST', action, 'data-netlify': 'true', 'netlify-honeypot': 'company' });
    f.find('input[name^="_"], input[name="__fluent_form_embded_post_id"], input[name="submission_date"], input[name="submission_page"], input[name="user_ip"], input[name="user_browser"], input[name="user_device"]').remove();
    f.prepend(`<input type="hidden" name="form-name" value="${name}"><p hidden><label>Leave empty <input name="company"></label></p><input type="hidden" name="page" value="">`);
    // Snapshots that already carry the source fields keep them. The rest get the same empty set.
    if (!f.find('input[name="utm_source"]').length) {
      const fields = SOURCE_FIELDS.map((n) => `<input type="hidden" name="${n}" value="">`).join('');
      const inline = f.find('.ff-form-inline-style').first();
      if (inline.length) inline.after(fields);
      else f.find('.ff_submit_btn_wrapper').first().before(fields);
    }
    const submit = f.find('.ff_submit_btn_wrapper').first();
    if (submit.length && !f.find('.form-disclaimer').length) submit.prepend(DISCLAIMER);
    f.find('[aria-required]').attr('required', '');
  });
}

// The saved pages still have the WordPress logo alt with a blank city, and a few headings have an empty span.
function polishPage($) {
  $('img.custom-logo, img.wp-image-17').attr('alt', LOGO_ALT);
  $('h1 span').each((_, el) => {
    const s = $(el);
    if (!s.text().trim() && s.children().length === 0) s.remove();
  });
}

// Pool numbers and the blank second city in body copy. The logo alt is set in polishPage.
// Golden's published office line stays: (720) 679-8813, +1-720-679-8813, and +17206798813.
// A 720 inside a longer digit run (image names) stays too. Plain 720-679-8813 in articles does not.
const POOL = String.raw`(?<![0-9])(?:\+?1[\s\-.]?)?(?:\(720\)|720)(?:%20|[\s\-.])?\d{3}(?:%20|[\s\-.])?\d{4}(?![0-9])`;
const GOLDEN_LINES = ['(720) 679-8813', '+1-720-679-8813', '+17206798813'];
function fixCopy(html) {
  html = html.replaceAll('Golden and ,', 'Golden and Lakewood,');
  GOLDEN_LINES.forEach((line, i) => { html = html.replaceAll(line, `%%GOLDEN${i}%%`); });
  html = html.replace(new RegExp('tel:' + POOL, 'gi'), 'tel:+13032618111');
  html = html.replace(/tel:\(303\)(?:%20|\s)261-8111/g, 'tel:+13032618111');
  html = html.replace(/tel:3032618111/g, 'tel:+13032618111');
  html = html.replace(/tel:303\.261\.8111/g, 'tel:+13032618111');
  html = html.replaceAll('tel:303-261-8111&quot;', 'tel:+13032618111');
  html = html.replace(new RegExp(POOL, 'g'), '303-261-8111');
  GOLDEN_LINES.forEach((line, i) => { html = html.replaceAll(`%%GOLDEN${i}%%`, line); });
  return html;
}

// ---------- head ----------

function headFrom($, item) {
  const keep = [];
  const title = $('head title').first().text();
  for (const sel of ['meta[name=description]', 'meta[name=robots]', 'link[rel=canonical]', 'meta[property^="og:"]', 'meta[name^="twitter:"]', 'meta[property^="article:"]', 'meta[name^="geo."]', 'meta[name=ICBM]', 'meta[name^="DC."]']) {
    $(`head ${sel}`).each((_, el) => keep.push($.html(el)));
  }
  $('head script[type="application/ld+json"]').each((_, el) => keep.push($.html(el)));
  return { title, meta: keep.map((h) => h.replace(/https?:\/\/(www\.)?thedrakelawfirm\.com/gi, ORIGIN)).join('\n') };
}

// ---------- templates for posts and video FAQs ----------

function fillSingle($, item, sample) {
  const title = cheerio.load(item.title || '').text();
  $('.elementor-widget-theme-post-title .elementor-heading-title, .elementor-location-single h1.elementor-heading-title').first().text(title);
  const body = $('.elementor-widget-theme-post-content .elementor-widget-container').first();
  body.html(item.content.rendered);
  // hero background is the featured image
  $('style').each((_, el) => {
    const css = $(el).html();
    if (css && /background-image:url\(/.test(css) && css.includes('.elementor-' + sample)) {
      $(el).html(css.replace(/background-image:url\("[^"]*"\)/, item.featured_image_url ? `background-image:url("${item.featured_image_url}")` : 'background-image:none'));
    }
  });
  // head comes from the item's own Yoast data, not the sample
  $('head title, head meta, head link[rel=canonical], head script[type="application/ld+json"]').remove();
  const y = item.yoast_head_json || {};
  const head = [];
  head.push(`<title>${y.title || title}</title>`);
  if (y.description) head.push(`<meta name="description" content="${attr(y.description)}">`);
  if (y.robots) head.push(`<meta name="robots" content="${Object.values(y.robots).join(', ')}">`);
  head.push(`<link rel="canonical" href="${y.canonical || ORIGIN + item.path}">`);
  for (const [k, v] of Object.entries({ 'og:locale': y.og_locale, 'og:type': y.og_type, 'og:title': y.og_title, 'og:description': y.og_description, 'og:url': y.og_url, 'og:site_name': y.og_site_name, 'article:published_time': y.article_published_time, 'article:modified_time': y.article_modified_time })) {
    if (v) head.push(`<meta property="${k}" content="${attr(v)}">`);
  }
  if (y.og_image?.[0]?.url) head.push(`<meta property="og:image" content="${y.og_image[0].url}">`);
  if (y.twitter_card) head.push(`<meta name="twitter:card" content="${y.twitter_card}">`);
  if (y.schema) head.push(`<script type="application/ld+json">${JSON.stringify(y.schema)}</script>`);
  $('head').append(head.join('\n'));
}

const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

// Previous and next post links, by date, like the live template.
function fillNav($, item, siblings) {
  const i = siblings.findIndex((s) => s.id === item.id);
  const prev = siblings[i + 1];
  const next = siblings[i - 1];
  const nav = $('.elementor-widget-post-navigation');
  if (!nav.length) return;
  const set = (cls, it) => {
    const a = nav.find(`.elementor-post-navigation__${cls} a`);
    if (!it) { nav.find(`.elementor-post-navigation__${cls}`).empty(); return; }
    a.attr('href', it.path);
    a.find('.elementor-post-navigation__link__' + cls + '--title, .post-navigation__' + cls + '--title').text(cheerio.load(it.title).text());
  };
  set('prev', prev);
  set('next', next);
}

// Blog and News list pages: WordPress served /blog/page/2/ and so on from the same
// page. The saved page 1 is the template; later pages get their own cards and links.
const LISTINGS = { '/blog/': 'blog', '/news/': 'news' };

function excerptText(item) {
  const t = cheerio.load(item.excerpt?.rendered || '').text().replace(/\[(&hellip;|…)\]|\s+/g, ' ').trim();
  const words = t.split(' ').slice(0, 25).join(' ');
  return ' ' + words + ' ...';
}

function pageLinks(base, cur, total) {
  const url = (n) => (n === 1 ? base : `${base}page/${n}/`);
  const out = [];
  if (cur > 1) out.push(`<a class="prev page-numbers" href="${url(cur - 1)}">&laquo; Previous</a>`);
  let dots = false;
  for (let n = 1; n <= total; n++) {
    if (n === cur) { out.push(`<span aria-current="page" class="page-numbers current">${n}</span>`); dots = false; }
    else if (n <= 1 || n > total - 1 || Math.abs(n - cur) <= 2) { out.push(`<a class="page-numbers" href="${url(n)}">${n}</a>`); dots = false; }
    else if (!dots) { out.push('<span class="page-numbers dots">&hellip;</span>'); dots = true; }
  }
  if (cur < total) out.push(`<a class="next page-numbers" href="${url(cur + 1)}">Next &raquo;</a>`);
  return out.join(' ');
}

function fillListing($, base, cur, total, posts) {
  const w = $('.elementor-widget-uael-posts').filter((_, el) => $(el).find('.uael-grid-pagination').length).first();
  const cards = w.find('.uael-post-wrapper');
  const withImg = cards.filter((_, c) => $(c).find('.uael-post__thumbnail').length).first();
  const tpl = $.html(withImg.length ? withImg : cards.first());
  const inner = cards.first().parent();
  cards.remove();
  for (const p of posts) {
    const c = $(tpl);
    const title = cheerio.load(p.title).text();
    c.find('a').attr('href', ORIGIN + p.path);
    c.find('.uael-post__thumbnail a').attr('title', title);
    c.find('.uael-post__title a').text(' ' + title + ' ');
    c.find('.uael-post__excerpt').text(excerptText(p));
    const d = new Date(p.date).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
    c.find('.uael-post__date').html(`<i aria-hidden="true" class="fa fa-calendar"></i> ${d} `);
    c.find('.uael-post__read-more').attr('aria-labelledby', 'uael-post-' + p.id);
    c.find('.uael-post__read-more .elementor-button-text').attr('id', 'uael-post-' + p.id);
    if (p.featured_image_url) c.find('.uael-post__thumbnail img').attr({ src: p.featured_image_url, width: null, height: null, srcset: null, sizes: null, fetchpriority: null });
    else c.find('.uael-post__thumbnail').remove();
    inner.append(c);
  }
  w.find('.uael-grid-pagination').html(' ' + pageLinks(ORIGIN + base, cur, total)).attr({ 'data-total': total, 'data-next-page': cur + 1 });
}

// Background slideshows. The old addon plugin ran a script that faded between photos
// behind a section. Same photos, timing and overlay, done with CSS only.
const SLIDE_SECONDS = 5;
const FADE_SECONDS = 1;
function addBgSliders($, item) {
  const src = item.content?.rendered || '';
  const re = /elementSelector\s*=\s*"\.elementor-element-([0-9a-f]+)[^"]*"[\s\S]*?\.vegas\(\{([\s\S]*?)\}\);/g;
  let m;
  while ((m = re.exec(src))) {
    const id = m[1];
    const slides = [...m[2].matchAll(/"src":"([^"]+)"/g)].map((x) => localUrl(x[1].replace(/\\\//g, '/')));
    const el = $(`.elementor-element-${id}`).first();
    if (!el.length || !slides.length) continue;
    const n = slides.length;
    const total = n * SLIDE_SECONDS;
    const items = slides.map((u, k) => `<div class="vegas-slide drake-bs-slide" style="animation-duration:${total}s;animation-delay:${k * SLIDE_SECONDS - FADE_SECONDS}s${k ? '' : ';opacity:1'}"><div class="vegas-slide-inner" style="background-image:url('${u}')"></div></div>`).join('');
    el.prepend(`<div class="eae-section-bs"><div class="eae-section-bs-inner drake-bs drake-bs-${n}">${items}<div class="vegas-overlay"></div><div class="vegas-timer"><div class="vegas-timer-progress" style="animation-duration:${SLIDE_SECONDS}s"></div></div></div></div>`);
  }
}

function sliderCss(counts) {
  const fade = (n) => (FADE_SECONDS / (n * SLIDE_SECONDS)) * 100;
  return [...counts].map((n) => {
    const a = fade(n).toFixed(2);
    const b = (100 / n).toFixed(2);
    const c = (100 / n + fade(n)).toFixed(2);
    return `@keyframes drake-bs-${n}{0%{opacity:0}${a}%{opacity:1}${b}%{opacity:1}${c}%{opacity:0}100%{opacity:0}}.drake-bs-${n} .drake-bs-slide{animation-name:drake-bs-${n}}`;
  }).join('');
}

// Video FAQ grid. The old grid plugin filtered and loaded more cards over AJAX.
// The same data now ships inside the page and site.js does the filtering.
function faqIndex(faqs) {
  // The grid used the 768 px wide size. Use it when that file exists, else the
  // nearest 768 px size WordPress made, else the full image.
  const thumb = (u) => {
    if (!u) return '';
    const full = localUrl(u);
    const want = full.replace(/(\.[a-z]+)$/i, '-768x432$1');
    if (existsSync(join(SITE, want))) return want;
    const dir = dirname(full);
    const base = full.slice(dir.length + 1).replace(/(-scaled)?\.[a-z]+$/i, '');
    const ext = full.match(/\.[a-z]+$/i)[0];
    const alt = existsSync(join(SITE, dir)) ? readdirSync(join(SITE, dir)).find((f) => f.startsWith(base + '-768x') && f.endsWith(ext)) : null;
    return alt ? `${dir}/${alt}` : full;
  };
  return faqs.map((f) => {
    const words = cheerio.load(f.content?.rendered || '').text().replace(/\s+/g, ' ').trim().split(' ');
    return {
      t: cheerio.load(f.title).text(),
      u: f.path,
      d: (f.date || '').slice(0, 10),
      g: (f.tags || []).map((x) => x.slug),
      e: words.slice(0, 35).join(' ') + (words.length > 35 ? '...' : ''),
      i: thumb(f.featured_image_url),
      f: localUrl(f.featured_image_url || ''),
    };
  });
}

// Structured data. Two blocks on the live site are broken JSON (an unescaped quote,
// a line break inside a string), so Google ignores them. Repair them in place.
function repairJsonLd(text) {
  let t = text.replace(/"((?:[^"\\]|\\.)*)"/g, (m) => m.replace(/[\r\n\t]+/g, ' '));
  for (let i = 0; i < 50; i++) {
    try { JSON.parse(t); return t; } catch (e) {
      const pos = Number((e.message.match(/position (\d+)/) || [])[1]);
      if (!pos) return text;
      const q = t.lastIndexOf('"', pos - 1);
      if (q <= 0) return text;
      t = t.slice(0, q) + '\\"' + t.slice(q + 1);
    }
  }
  return text;
}

// The firm's own details, taken from the site's footer and office pages.
const FIRM_SCHEMA = {
  '@context': 'https://schema.org',
  '@type': 'LegalService',
  '@id': 'https://thedrakelawfirm.com/#legalservice',
  name: 'The Drake Law Firm, P.C.',
  url: 'https://thedrakelawfirm.com/',
  logo: 'https://thedrakelawfirm.com/wp-content/uploads/2021/10/logo_drake_law.png',
  image: 'https://thedrakelawfirm.com/wp-content/uploads/2021/10/logo_drake_law.png',
  telephone: '+1-303-261-8111',
  areaServed: { '@type': 'State', name: 'Colorado' },
  knowsAbout: ['Divorce', 'Child custody', 'Child support', 'Alimony', 'Property division', 'Paternity', 'Adoption', 'Marital agreements'],
  openingHoursSpecification: [{ '@type': 'OpeningHoursSpecification', dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], opens: '08:00', closes: '17:00' }],
  sameAs: ['https://www.facebook.com/The-Drake-Law-Firm-PC-220726871300038', 'https://www.instagram.com/thedrakelawfirm/', 'https://www.youtube.com/channel/UChdpHnVHLZer15ioD6jqs9Q', 'https://twitter.com/MarieDrakeLaw', 'https://tiktok.com/@drakelawgoldenco'],
  department: [
    { '@type': 'LegalService', name: 'The Drake Law Firm, P.C. Lakewood', url: 'https://thedrakelawfirm.com/colorado/locations/lakewood/', telephone: '+1-303-261-8111', address: { '@type': 'PostalAddress', streetAddress: '12600 W Colfax Ave, Suite B-400', addressLocality: 'Lakewood', addressRegion: 'CO', postalCode: '80215', addressCountry: 'US' } },
    { '@type': 'LegalService', name: 'The Drake Law Firm, P.C. Golden', url: 'https://thedrakelawfirm.com/colorado/locations/golden/', telephone: '+1-303-261-8111', address: { '@type': 'PostalAddress', streetAddress: '2117 Ford St', addressLocality: 'Golden', addressRegion: 'CO', postalCode: '80401', addressCountry: 'US' } },
  ],
};

// ---------- page assembly ----------

const GUIDE_PATH = '/no-drama-divorce-guide/thank-you/';
const GUIDE_HEADING = 'Your No Drama Divorce guide is ready';
const GUIDE_TEXT = 'Thank you for requesting "Five Things To Consider For A No Drama Divorce." Download it below. If you would like to talk with us about your situation, call (303) 261-8111.';

// Same shell as /thank-you/. Only the message and the download button change.
function applyGuideThanks($) {
  $('head title').text(`${GUIDE_HEADING} - The Drake Law Firm, PC`);
  $('link[rel=canonical]').attr('href', ORIGIN + GUIDE_PATH);
  $('meta[property="og:url"]').attr('content', ORIGIN + GUIDE_PATH);
  $('meta[property="og:title"]').attr('content', `${GUIDE_HEADING} - The Drake Law Firm, PC`);
  $('meta[property="og:description"]').attr('content', GUIDE_TEXT);
  $('meta[name=description]').attr('content', GUIDE_TEXT);
  const robots = $('meta[name=robots]');
  if (robots.length) robots.attr('content', 'noindex, nofollow');
  else $('head').append('<meta name="robots" content="noindex, nofollow">');
  $('h1.entry-title, h1.elementor-heading-title').text(GUIDE_HEADING);
  $('.elementor-widget-text-editor .elementor-widget-container').first().html(`<p>${GUIDE_TEXT}</p>`);
  const btn = $('.elementor-widget-button a.elementor-button').first();
  btn.attr({ href: '/files/No-Drama-Divorce-Guide.pdf', target: '_blank', rel: 'noopener' });
  btn.find('.elementor-button-text').text('Download the guide');
}

function fixHeadings($, item) {
  if (item.path === '/careers/') {
    $('h2.elementor-heading-title').each((_, el) => {
      if ($(el).text().replace(/\s+/g, ' ').trim() === 'Join Our Team') el.name = 'h1';
    });
  }
  // The theme title is a second visible h1 on these pages. The Elementor heading stays the h1.
  if (['/all-forms/', '/thank-you/', '/thank-you-zip/', '/no-drama-divorce-guide/thank-you/'].includes(item.path)) {
    $('h1.entry-title').each((_, el) => { el.name = 'h2'; });
  }
  // This pasted heading repeats the page title and it is visible in the article, so it is an h2.
  if (item.path === '/do-you-need-a-prenup/') {
    $('h1.PDq2pG_selectionAnchorContainer').each((_, el) => { el.name = 'h2'; });
  }
  if (item.path === '/marie-drake-goes-on-community-chats-with-kaitlin-nares/') {
    $('h1.elementor-heading-title').each((_, el) => {
      if (/our founder/i.test($(el).text())) el.name = 'h2';
    });
  }
}

// The reviews widget is saved at height 0 for a script that is no longer on the page.
function showSavedReviews($) {
  $('.ti-widget').each((_, el) => {
    const widget = $(el);
    if (/height:\s*0/.test(widget.attr('style') || '')) widget.removeAttr('style');
    widget.find('.ti-date').each((__, date) => {
      if (!$(date).text().replace(/\s+/g, '')) $(date).remove();
    });
  });
}

// A wide table scrolls inside this box. The page itself stays within the screen.
function wrapContentTables($) {
  $('table').each((_, el) => {
    const table = $(el);
    if (table.parent().is('.drake-table-scroll')) return;
    table.wrap('<div class="drake-table-scroll"></div>');
  });
}

// FAQ page: the saved widget left an empty grid and a script. Cards are static,
// and the existing lightbox opens them.
function fillFaqVideos($) {
  const box = $('#yt-videos');
  if (!box.length) return;
  const file = join(ROOT, 'content', 'faq-videos.json');
  if (!existsSync(file)) return;
  const videos = JSON.parse(read(file));
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const cards = videos.map((v) => {
    const url = `https://www.youtube.com/watch?v=${v.id}`;
    const title = esc(v.title || '');
    return `<a class="video-card" href="${url}" data-elementor-lightbox-video="${url}"><img class="video-thumb" alt="${title}" src="https://i.ytimg.com/vi/${v.id}/mqdefault.jpg"><span class="video-title">${title}</span></a>`;
  }).join('\n');
  box.html(cards);
  $('#yt-lightbox').remove();
}

function render(item, ctx, listing) {
  let file = item.guideDownload ? join(SNAP, 'thank-you.html') : snapshotFile(listing ? listing.base : item.path);
  let sample = null;
  if (item.type !== 'page') {
    file = join(SNAP, item.type === 'post' ? POST_SAMPLE : FAQ_SAMPLE);
    sample = item.type === 'post' ? '932' : '6209';
  }
  if (!existsSync(file)) return { error: `no snapshot for ${item.path}` };
  const $ = cheerio.load(read(file));
  if (sample) {
    fillSingle($, item, sample);
    fillNav($, item, item.type === 'post' ? ctx.posts : ctx.faqs);
  }
  if (listing) fillListing($, listing.base, listing.n, listing.total, listing.posts);
  if (!sample) addBgSliders($, item);
  const cssUrls = $('link[rel=stylesheet]').map((_, el) => $(el).attr('href')).get();
  $('script[type="application/ld+json"]').each((_, el) => { $(el).text(repairJsonLd($(el).html())); });
  // FAQ sections without FAQ markup get it, built from the questions and answers on the page.
  if (!/"FAQPage"/.test($.html()) && $('.elementor-accordion-item').length) {
    const qa = $('.elementor-accordion-item').map((_, it) => {
      const q = $(it).find('.elementor-accordion-title').first().text().trim();
      const a = $(it).find('.elementor-tab-content').first().text().replace(/\s+/g, ' ').trim();
      return q && a ? { '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } } : null;
    }).get().filter(Boolean);
    if (qa.length) $('head').append(`<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: qa }).replace(/</g, '\\u003c')}</script>`);
  }
  if (item.path === '/') $('head').append(`<script type="application/ld+json">${JSON.stringify(FIRM_SCHEMA)}</script>`);
  if (item.guideDownload) applyGuideThanks($);
  const head = headFrom($, item);
  if (listing) {
    const suffix = ` - Page ${listing.n} of ${listing.total}`;
    head.title = head.title.replace(/^(.*?)( [-|] [^-|]*)?$/, (all, a, b) => a + suffix + (b || ''));
    head.meta = head.meta
      .replace(/(<link rel="canonical" href=")[^"]*/, `$1${ORIGIN}${item.path}`)
      .replace(/(<meta property="og:url" content=")[^"]*/, `$1${ORIGIN}${item.path}`)
      .replace(/(<meta property="og:title" content=")([^"]*)/, (all, a, b) => a + b + suffix);
  }
  const styles = [];
  $('head style').each((_, el) => styles.push($(el).html()));
  const bodyClass = ($('body').attr('class') || '').split(/\s+/).filter((c) => /^(ast-|elementor-|page|single|wp-child|wp-theme|home|blog|post|archive|ehf)/.test(c)).join(' ');
  cleanDoc($, styles);
  if (item.path === '/faqs/') fillFaqVideos($);
  wrapContentTables($);
  showSavedReviews($);
  fixHeadings($, item);
  const body = $('#page').length ? $.html($('#page')) : $('body').html();
  const html = `<!doctype html>
<html lang="en-US">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${head.title.replace(/&(?!amp;|#|[a-z]+;)/g, '&amp;')}</title>
${head.meta}
<link rel="icon" href="/wp-content/uploads/2021/12/Group-2316.png">
<link rel="stylesheet" href="/assets/site.css">
<!--PAGE-CSS-->
<!--ANALYTICS-HEAD-->
</head>
<body class="${bodyClass}">
<!--ANALYTICS-BODY-->
<a class="skip-link screen-reader-text" href="#content">Skip to content</a>
${body}
<!--A11Y-->
<script src="/assets/site.js" defer></script>
<!--CALLRAIL--></body>
</html>
`;
  return { html: fixCopy(html), styles, cssUrls, elementorId: item.id };
}

// ---------- main ----------

// /lp/ is a leftover noindex page of dead archive links. The redirect sends it home.
const items = loadItems().filter((item) => item.path !== '/lp/');
const byDate = (a, b) => (a.date < b.date ? 1 : -1);
const ctx = {
  posts: items.filter((i) => i.type === 'post').sort(byDate),
  faqs: items.filter((i) => i.type === 'video-faqs').sort(byDate),
};
// Archive pages WordPress generated with no page of their own in the export.
// They are built from their saved copies: /video-faqs/ and /video-faqs/page/2/ on.
for (const [path, file] of [['/video-faqs/', 'video-faqs.html'], ...(existsSync(join(SNAP, 'video-faqs', 'page')) ? readdirSync(join(SNAP, 'video-faqs', 'page')).filter((f) => /^\d+\.html$/.test(f)).map((f) => [`/video-faqs/page/${f.replace('.html', '')}/`, `video-faqs/page/${f}`]) : [])]) {
  if (existsSync(join(SNAP, file))) items.push({ id: 0, type: 'page', sitemap: 'video-faqs', path, title: 'Video FAQs', content: { rendered: '' }, yoast_head_json: {} });
}
const thanks = items.find((i) => i.path === '/thank-you/');
if (thanks) {
  items.push({
    ...thanks,
    path: GUIDE_PATH,
    title: GUIDE_HEADING,
    guideDownload: true,
    yoast_head_json: { ...(thanks.yoast_head_json || {}), robots: { index: 'noindex', follow: 'nofollow' } },
  });
}
const todo = ONLY.length ? items.filter((i) => ONLY.includes(i.path)) : items;

if (!ONLY.length && existsSync(SITE)) {
  for (const f of readdirSync(SITE)) if (f !== 'wp-content') rmSync(join(SITE, f), { recursive: true, force: true });
}

const pages = [];
const errors = [];
for (const item of todo) {
  const out = render(item, ctx);
  if (out.error) { errors.push(out.error); continue; }
  pages.push({ item, ...out });
  const cat = LISTINGS[item.path];
  if (!cat) continue;
  const $p = cheerio.load(read(snapshotFile(item.path)));
  const per = $p('.elementor-widget-uael-posts').filter((_, el) => $p(el).find('.uael-grid-pagination').length).first().find('.uael-post-wrapper').length;
  const list = ctx.posts.filter((p) => (p.categories || []).some((c) => c.slug === cat));
  const total = Math.ceil(list.length / per);
  for (let n = 2; n <= total; n++) {
    const virtual = { ...item, path: `${item.path}page/${n}/` };
    const o = render(virtual, ctx, { base: item.path, n, total, posts: list.slice((n - 1) * per, n * per) });
    pages.push({ item: virtual, ...o });
  }
}

const { sharedCss, pageCss, report } = await buildCss(ROOT, pages);
mkdirSync(join(SITE, 'assets'), { recursive: true });
const sliderCounts = new Set(pages.flatMap((p) => [...p.html.matchAll(/drake-bs-(\d+)"/g)].map((x) => Number(x[1]))));
const extra = read(join(ROOT, 'tools', 'assets', 'extra.css'));
const discAt = extra.lastIndexOf('.form-disclaimer');
const extraMain = discAt === -1 ? extra : extra.slice(0, discAt);
const extraDisc = discAt === -1 ? '' : extra.slice(discAt);
writeFileSync(join(SITE, 'assets', 'site.css'), sharedCss + extraMain + sliderCss(sliderCounts) + (extraDisc ? `\n${extraDisc}` : ''));
cpSync(join(ROOT, 'tools', 'assets', 'vegas-overlay-01.png'), join(SITE, 'assets', 'vegas-overlay-01.png'));
cpSync(join(ROOT, 'tools', 'assets', 'site.js'), join(SITE, 'assets', 'site.js'));
cpSync(join(ROOT, 'tools', 'assets', 'files'), join(SITE, 'files'), { recursive: true });
const partial = (n) => read(join(ROOT, 'tools', 'partials', n));

for (const p of pages) {
  const css = pageCss.get(p.item.path);
  let html = p.html
    .replace('<!--PAGE-CSS-->', css ? `<style>${css}</style>` : '')
    .replace('<!--ANALYTICS-HEAD-->', PRODUCTION ? partial('analytics-head.html') : '<meta name="robots" content="noindex, nofollow">')
    .replace('<!--ANALYTICS-BODY-->', PRODUCTION ? partial('analytics-body.html') : '')
    .replace('<!--A11Y-->', partial('a11y.html') + (p.html.includes('wpgb-facet') ? `<script type="application/json" id="drake-faq-index">${JSON.stringify(faqIndex(ctx.faqs)).replace(/</g, '\\u003c')}</script>` : ''))
    .replace('<!--CALLRAIL-->', partial('callrail.html'));
  html = fixCopy(html);
  if (!PRODUCTION) html = html.replace(/<meta name="robots" content="(?!noindex, nofollow)[^"]*">\n?/g, '');
  const out = p.item.path === '/' ? join(SITE, 'index.html') : join(SITE, p.item.path, 'index.html');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, html);
}

let seo = '';
if (!ONLY.length) {
  const red = writeRedirects(ROOT, SITE);
  const maps = writeSitemaps(SITE, pages, red.sources);
  writeRobots(SITE, PRODUCTION);
  writeHeaders(SITE, PRODUCTION);
  writeLlms(SITE, pages);
  seo = ` Redirects ${red.count}. Sitemaps: ${maps.map((m) => `${m.name} ${m.count}`).join(', ')}.`;
}
console.log(`${PRODUCTION ? 'PRODUCTION' : 'STAGING'} build: ${pages.length} pages. Shared CSS ${(sharedCss.length / 1024).toFixed(1)} KB. ${report}${seo}`);
if (errors.length) console.log('Errors:\n' + errors.join('\n'));
