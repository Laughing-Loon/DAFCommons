// Ask Bill chat widget: opens the panel, streams answers from /api/bill, renders sources.
// Model text is never inserted as HTML; links render only if the server listed them as allowed.
(function () {
  var root = document.getElementById('askbill');
  if (!root) return;

  var $ = function (id) { return document.getElementById(id); };
  var panel = $('askbillPanel'), launch = $('askbillLaunch'), openBtn = $('askbillOpen');
  var thread = $('askbillThread'), form = $('askbillForm'), input = $('askbillInput');
  var starters = $('askbillStarters'), video = $('askbillVideo'), face = $('askbillFace');
  var teaser = $('askbillTeaser');

  var STORE = 'askbill_history_v1';
  var history = [];
  var busy = false;
  var LINKS = 'askbill_links_v1';
  var allowedLinks = {};

  try { history = JSON.parse(sessionStorage.getItem(STORE) || '[]'); } catch (e) { history = []; }
  try { allowedLinks = JSON.parse(sessionStorage.getItem(LINKS) || '{}'); } catch (e) { allowedLinks = {}; }
  function save() {
    try {
      sessionStorage.setItem(STORE, JSON.stringify(history.slice(-12)));
      sessionStorage.setItem(LINKS, JSON.stringify(allowedLinks));
    } catch (e) {}
  }

  // ---------- open / close ----------
  function open() {
    panel.hidden = false;
    launch.hidden = true;
    root.classList.add('askbill-is-open');
    openBtn.setAttribute('aria-expanded', 'true');
    dismissTeaser();
    setTimeout(function () { input.focus(); }, 50);
    scrollDown();
  }
  function close() {
    panel.hidden = true;
    launch.hidden = false;
    root.classList.remove('askbill-is-open');
    openBtn.setAttribute('aria-expanded', 'false');
    openBtn.focus();
  }
  openBtn.addEventListener('click', open);
  $('askbillClose').addEventListener('click', close);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !panel.hidden) close(); });

  $('askbillReset').addEventListener('click', function () {
    if (busy) return;
    history = [];
    save();
    Array.prototype.slice.call(thread.querySelectorAll('.askbill-turn')).forEach(function (n) { n.remove(); });
    starters.hidden = false;
    video.hidden = false;
    input.focus();
  });

  // ---------- teaser: once per visitor, after 8 seconds ----------
  function dismissTeaser() {
    teaser.hidden = true;
    try { localStorage.setItem('askbill_teaser_seen', '1'); } catch (e) {}
  }
  $('askbillTeaserClose').addEventListener('click', dismissTeaser);
  var seen = false;
  try { seen = localStorage.getItem('askbill_teaser_seen') === '1'; } catch (e) {}
  if (!seen) setTimeout(function () { if (panel.hidden) teaser.hidden = false; }, 8000);

  // ---------- rendering ----------
  function normalize(url) { return url.replace(/[).,;:!?]+$/, '').replace(/\/$/, ''); }
  function isAllowed(url) {
    if (/^mailto:dafcommons@gmail\.com$/i.test(url)) return true;
    return Object.prototype.hasOwnProperty.call(allowedLinks, normalize(url));
  }

  function link(href, text) {
    var a = document.createElement('a');
    a.href = href;
    a.textContent = text;
    if (!/^mailto:/.test(href) && !/^https:\/\/(www\.)?dafcommons\.com/.test(href)) {
      a.target = '_blank';
      a.rel = 'noopener';
    }
    return a;
  }

  // Inline: [text](url), **bold**, bare URLs, the team email.
  function inline(parent, text) {
    var re = /\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|(https?:\/\/[^\s<>()]+)|(dafcommons@gmail\.com)/gi;
    var last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (m[1]) {
        var url = m[2];
        if (/^mailto:/i.test(url) || isAllowed(url)) parent.appendChild(link(url, m[1]));
        else parent.appendChild(document.createTextNode(m[1]));
      } else if (m[3]) {
        var b = document.createElement('strong');
        b.textContent = m[3];
        parent.appendChild(b);
      } else if (m[4]) {
        var bare = m[4].replace(/[).,;:!?]+$/, '');
        var trail = m[4].slice(bare.length);
        if (isAllowed(bare)) parent.appendChild(link(bare, bare.replace(/^https?:\/\/(www\.)?/, '')));
        else parent.appendChild(document.createTextNode(bare));
        if (trail) parent.appendChild(document.createTextNode(trail));
      } else if (m[5]) {
        parent.appendChild(link('mailto:dafcommons@gmail.com', m[5]));
      }
      last = re.lastIndex;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  // Paragraphs, with runs of "- item" / "1. item" lines rendered as lists.
  function renderText(el, text) {
    el.textContent = '';
    var bullet = /^\s*([-*•]|\d+\.)\s+/;
    text.trim().split(/\n{2,}/).forEach(function (block) {
      var p = null, ul = null;
      block.split('\n').forEach(function (line) {
        if (!line.trim()) return;
        if (bullet.test(line)) {
          p = null;
          if (!ul) { ul = document.createElement('ul'); el.appendChild(ul); }
          var li = document.createElement('li');
          inline(li, line.replace(bullet, ''));
          ul.appendChild(li);
        } else {
          ul = null;
          if (p) p.appendChild(document.createElement('br'));
          else { p = document.createElement('p'); el.appendChild(p); }
          inline(p, line);
        }
      });
    });
  }

  function bubble(role) {
    var wrap = document.createElement('div');
    wrap.className = 'askbill-turn askbill-msg ' + (role === 'user' ? 'askbill-from-user' : 'askbill-from-bill');
    if (role !== 'user') {
      var who = document.createElement('div');
      who.className = 'askbill-who';
      who.textContent = 'Bill';
      wrap.appendChild(who);
    }
    var body = document.createElement('div');
    body.className = 'askbill-body-text';
    wrap.appendChild(body);
    thread.appendChild(wrap);
    return { wrap: wrap, body: body };
  }

  function renderSources(wrap, sources) {
    if (!sources || !sources.length) return;
    var box = document.createElement('div');
    box.className = 'askbill-sources';
    var label = document.createElement('div');
    label.className = 'askbill-label-sm';
    label.textContent = 'Sources';
    box.appendChild(label);
    sources.forEach(function (s, i) {
      var el = document.createElement(s.url ? 'a' : 'div');
      el.className = 'askbill-source';
      if (s.url) {
        el.href = s.url;
        if (!/^https:\/\/(www\.)?dafcommons\.com/.test(s.url)) { el.target = '_blank'; el.rel = 'noopener'; }
      }
      var n = document.createElement('span'); n.className = 'askbill-n'; n.textContent = String(i + 1);
      var t = document.createElement('span'); t.className = 'askbill-t'; t.textContent = s.title;
      el.appendChild(n); el.appendChild(t);
      if (s.url) { var go = document.createElement('span'); go.className = 'askbill-go'; go.textContent = 'Open →'; el.appendChild(go); }
      box.appendChild(el);
    });
    wrap.appendChild(box);
  }

  function scrollDown() { thread.scrollTop = thread.scrollHeight; }

  function replay() {
    history.forEach(function (turn) {
      var b = bubble(turn.role);
      if (turn.role === 'user') b.body.textContent = turn.content;
      else { renderText(b.body, turn.content); renderSources(b.wrap, turn.sources); }
    });
    if (history.length) { starters.hidden = true; video.hidden = true; }
  }

  // ---------- sending ----------
  function talking(on) { face.classList.toggle('askbill-talking', on); }

  function ask(question) {
    question = (question || '').trim();
    if (!question || busy) return;
    busy = true;
    starters.hidden = true;
    video.hidden = true;
    input.value = '';

    history.push({ role: 'user', content: question });
    bubble('user').body.textContent = question;

    var reply = bubble('assistant');
    reply.body.innerHTML = '<span class="askbill-typing"><i></i><i></i><i></i></span>';
    scrollDown();
    talking(true);

    var text = '';
    var sources = [];
    var payload = history.map(function (t) { return { role: t.role, content: t.content }; });

    fetch('/api/bill', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: payload.slice(-12) }),
    })
      .then(function (res) {
        if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buf = '';

        function handle(event, data) {
          if (event === 'links') {
            (data.links || []).forEach(function (u) { allowedLinks[normalize(u)] = true; });
          } else if (event === 'text') {
            text += data.text;
            renderText(reply.body, text);
            scrollDown();
          } else if (event === 'source') {
            sources.push({ title: data.title, url: data.url });
          }
        }

        function pump() {
          return reader.read().then(function (r) {
            if (r.done) return;
            buf += decoder.decode(r.value, { stream: true });
            var parts = buf.split('\n\n');
            buf = parts.pop();
            parts.forEach(function (chunk) {
              var ev = 'message', data = '';
              chunk.split('\n').forEach(function (line) {
                if (line.indexOf('event: ') === 0) ev = line.slice(7);
                else if (line.indexOf('data: ') === 0) data += line.slice(6);
              });
              try { handle(ev, JSON.parse(data)); } catch (e) {}
            });
            return pump();
          });
        }
        return pump();
      })
      .catch(function () {
        if (!text) {
          text = 'Something went wrong on my end. Try again in a moment, or email dafcommons@gmail.com.';
          renderText(reply.body, text);
        }
      })
      .then(function () {
        renderText(reply.body, text);
        renderSources(reply.wrap, sources);
        history.push({ role: 'assistant', content: text, sources: sources });
        save();
        talking(false);
        busy = false;
        scrollDown();
        input.focus();
      });
  }

  form.addEventListener('submit', function (e) { e.preventDefault(); ask(input.value); });
  Array.prototype.slice.call(root.querySelectorAll('.askbill-chip')).forEach(function (chip) {
    chip.addEventListener('click', function () { ask(chip.textContent); });
  });

  replay();
})();
