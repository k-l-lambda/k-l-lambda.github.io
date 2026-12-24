import {timeline} from './timeline.cjs';
import {scoreTiming} from './score-timing.cjs';
import {sharedEngine} from './shared-engine';

const scriptURL = document.currentScript.src;
const engineURL = new URL('engine.html', scriptURL).href;
const scoreAsset = name => new URL(`verovio/${name}`, scriptURL).href;
let runtime;
function loadRuntime() {
  return runtime ||= Promise.all([
    import(scoreAsset('verovio-module.mjs')),
    import(scoreAsset('verovio.mjs'))
  ]).then(async ([wasm, api]) => ({module: await wasm.default(), Toolkit: api.VerovioToolkit}))
    .catch(error => {runtime = null; throw error;});
}
// Verovio left-aligns a single system that does not fill the page and pads the
// right with blank space, so a short score clings to the left of the column. When
// the whole score is one such system, trim that space to a symmetric margin and give
// the SVG its natural width so `.lilylet-score > svg { margin-inline:auto }` centers
// it. With svgViewBox the outer <svg> carries a pixel viewBox and wraps an inner
// definition-scale <svg> in engraving units; both are cropped together and the outer
// is sized explicitly so it stops stretching to the column. Multi-system (and
// multi-page) scores already fill the width and are returned unchanged.
function centerShortScore(svg) {
  if ((svg.match(/class="system"/g) || []).length !== 1) return svg;
  const outer = svg.match(/<svg\b[^>]*\bviewBox="(-?[\d.]+) (-?[\d.]+) ([\d.]+) ([\d.]+)"/);
  const inner = svg.match(/<svg\b[^>]*class="definition-scale"[^>]*\bviewBox="(-?[\d.]+) (-?[\d.]+) ([\d.]+) ([\d.]+)"/);
  if (!outer || !inner) return svg;
  const outerW = parseFloat(outer[3]), innerW = parseFloat(inner[3]);
  const pm = svg.match(/<g class="page-margin" transform="translate\((-?[\d.]+),\s*-?[\d.]+\)"/);
  if (!pm) return svg;
  const leftMargin = parseFloat(pm[1]);
  // Staff lines are horizontal paths with stroke-width 13. Verovio draws them per
  // measure (M0→L{w1}, M{w1}→L{w2}, …), so the system ends at the furthest right end,
  // not at the end of the segment that starts at x=0 (that is only the first measure).
  const rights = [...svg.matchAll(/<path d="M-?[\d.]+ (-?[\d.]+) L([\d.]+) (-?[\d.]+)"[^>]*?\bstroke-width="13"/g)]
    .filter(m => m[1] === m[3]).map(m => parseFloat(m[2]));
  if (!rights.length) return svg;
  const systemWidth = Math.max(...rights);
  if (systemWidth >= innerW - leftMargin * 2 - 1) return svg; // already fills the line
  const cropInnerW = systemWidth + leftMargin * 2;
  const cropOuterW = +(cropInnerW * outerW / innerW).toFixed(2);
  const out = svg
    .replace(outer[0], outer[0].replace(/\bviewBox="[^"]*"/, `viewBox="0 ${outer[2]} ${cropOuterW} ${outer[4]}"`))
    .replace(inner[0], inner[0].replace(/\bviewBox="[^"]*"/, `viewBox="0 ${inner[2]} ${cropInnerW} ${inner[4]}"`));
  const outerTag = out.match(/<svg\b[^>]*>/)[0];
  return out.replace(outerTag, outerTag.replace(/<svg\b/, `<svg style="width:${cropOuterW}px"`));
}
async function mount(root) {
  root.setAttribute('aria-busy', 'true');
  const status = document.createElement('span'); status.textContent = 'Loading score…';
  const bar = document.createElement('div'); bar.className = 'lilylet-controls'; bar.append(status);
  root.prepend(bar);
  let engine, unsubscribe, timer, playing = false, started = false, tick = 0, disposed = false;
  let play, progress, time, data, notesAt, shownPlaying;
  const noteHeads = new Map();
  let highlighted = new Set();
  function highlight(milliseconds) {
    const next = new Set(playing && notesAt ? notesAt(milliseconds) : []);
    for (const id of highlighted) if (!next.has(id)) {
      for (const head of noteHeads.get(id) || []) head.classList.remove('lilylet-note-active');
    }
    for (const id of next) if (!highlighted.has(id)) {
      for (const head of noteHeads.get(id) || []) head.classList.add('lilylet-note-active');
    }
    highlighted = next;
  }
  const icon = path => `<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="${path}"/></svg>`;
  const formatTime = seconds => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
  function refresh() {
    if (!play) return;
    // Only touch the button's children when the state changes: update() calls
    // refresh() every 16 ms, and replacing the SVG under a pressed pointer
    // makes the browser drop the click.
    if (shownPlaying !== playing) {
      shownPlaying = playing;
      play.innerHTML = icon(playing ? 'M4 2h3v12H4zM9 2h3v12H9z' : 'M3 2v12l10-6z');
      play.title = playing ? 'Pause' : 'Play'; play.setAttribute('aria-label', play.title);
    }
    const seconds = Math.min(data.duration, data.tickToTime(tick));
    highlight(seconds * 1000);
    time.textContent = `${formatTime(seconds)} / ${formatTime(data.duration)}`;
    progress.value = seconds;
    progress.style.setProperty('--progress', `${data.duration ? seconds / data.duration * 100 : 0}%`);
    progress.setAttribute('aria-valuetext', `${formatTime(seconds)} of ${formatTime(data.duration)}`);
  }
  const client = {deactivate() {playing = false; started = false; clearTimeout(timer); refresh();}};
  try {
    const {module, Toolkit} = await loadRuntime();
    const mei = root.dataset.mei.replaceAll(' wordpos="u"', '');
    const score = document.createElement('div'); score.className = 'lilylet-score';
    // Verovio is run with header:'none' (its page header would also defeat the
    // short-score cropping), so show the Lilylet [title]/[subtitle]/[composer]/
    // [arranger]/[lyricist] headers, which the encoder writes as elements in the
    // MEI titleStmt, as an HTML caption.
    const titleStmt = mei.match(/<titleStmt>[\s\S]*?<\/titleStmt>/)?.[0];
    const stmt = titleStmt ? new DOMParser().parseFromString(titleStmt, 'application/xml') : null;
    const read = tag => stmt ? Array.from(stmt.getElementsByTagName(tag), node => node.textContent.trim()).filter(Boolean) : [];
    const titles = read('title'), composers = read('composer'),
      arrangers = read('arranger'), lyricists = read('lyricist');
    let caption;
    if (titles.length || composers.length || arrangers.length || lyricists.length) {
      caption = document.createElement('div'); caption.className = 'lilylet-title';
      titles.slice(0, 2).forEach((text, i) => {
        const line = document.createElement('div');
        line.className = i ? 'lilylet-subtitle' : 'lilylet-title-main'; line.textContent = text;
        caption.append(line);
      });
      for (const [tag, cls, texts] of [['composer', 'lilylet-composer', composers],
        ['arranger', 'lilylet-arranger', arrangers], ['lyricist', 'lilylet-lyricist', lyricists]]) {
        for (const text of texts.slice(0, 1)) {
          const line = document.createElement('div');
          line.className = cls; line.textContent = text;
          caption.append(line);
        }
      }
    }
    let midi, laidOut = -1;
    // Verovio draws a page at scale% of its pageWidth, so sizing the page to the
    // column keeps the staff size fixed and the score inside the container.
    function engrave() {
      const width = Math.max(240, Math.floor(root.clientWidth || 800));
      const toolkit = new Toolkit(module);
      try {
        toolkit.setOptions({pageWidth: Math.max(600, Math.round(width * 100 / 21)),
          pageHeight: 16000, scale: 21, adjustPageHeight: true, svgViewBox: true,
          pageMarginLeft: 100, pageMarginRight: 100, header: 'none', footer: 'none'});
        if (!toolkit.loadData(mei)) throw new Error('Could not engrave score');
        const pages = Array.from({length: toolkit.getPageCount()}, (_, i) => toolkit.renderToSVG(i + 1, {}));
        score.innerHTML = pages.length === 1 ? centerShortScore(pages[0]) : pages.join('');
        if (laidOut < 0) {
          midi = toolkit.renderToMIDI();
          if (root.hasAttribute('data-playable')) notesAt = scoreTiming(toolkit.renderToTimemap({}));
        }
      } finally {toolkit.destroy();}
      laidOut = width;
      // IDs are scoped to this score; separate blocks can contain identical MEI IDs.
      const active = new Set(highlighted);
      noteHeads.clear();
      for (const note of score.querySelectorAll('.note[id]')) {
        const heads = noteHeads.get(note.id) || [];
        heads.push(...note.querySelectorAll('.notehead'));
        noteHeads.set(note.id, heads);
      }
      for (const id of active) for (const head of noteHeads.get(id) || []) head.classList.add('lilylet-note-active');
    }
    root.querySelector('code')?.remove();
    // The whole score area — controls first, then the title caption, then the
    // engraved score — so the player bar heads the block.
    root.append(bar);
    if (caption) root.append(caption);
    root.append(score);
    engrave();
    root.removeAttribute('data-lilylet-pending'); root.setAttribute('data-lilylet', '');
    if (!root.hasAttribute('data-playable')) {bar.remove(); return;}
    // Re-engrave for the new width instead of letting the SVG shrink; a CSS
    // scale would leave the staves a different size than the column expects.
    let resizeTimer;
    const onResize = new ResizeObserver(() => {
      if (Math.abs(Math.floor(root.clientWidth || 800) - laidOut) < 16) return;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (!root.isConnected) return;
        try {engrave();} catch (error) {status.textContent = error.message;}
      }, 200);
    });
    onResize.observe(root);
    const bytes = Uint8Array.from(atob(midi), c => c.charCodeAt(0)).buffer;
    data = timeline(new Uint8Array(bytes));
    play = document.createElement('button'); play.type = 'button'; play.className = 'lilylet-play'; play.disabled = true;
    const restart = document.createElement('button'); restart.type = 'button'; restart.className = 'lilylet-restart';
    restart.innerHTML = icon('M2 2h2v12H2zM14 2v12L5 8z'); restart.title = 'Restart'; restart.setAttribute('aria-label', 'Restart'); restart.disabled = true;
    time = document.createElement('span'); time.className = 'lilylet-time';
    progress = document.createElement('input'); progress.type = 'range'; progress.className = 'lilylet-progress';
    progress.min = 0; progress.max = data.duration; progress.step = '0.01'; progress.disabled = true; progress.setAttribute('aria-label', 'Playback position');
    bar.prepend(play, restart, time, progress);
    status.setAttribute('role', 'status'); status.className = 'lilylet-status';
    refresh();
    engine = await sharedEngine(engineURL);
    unsubscribe = engine.subscribe(state => {
      status.textContent = state.phase === 'ready' ? '' : state.label;
      status.title = state.label;
    });
    await engine.prepare();
    if (disposed) return;
    play.disabled = false; restart.disabled = false; progress.disabled = false;
    async function update() {
      if (!playing) return;
      try {
        const position = await engine.tick(client);
        if (!playing || position === null) return;
        tick = position; refresh();
        if (tick >= data.ticks) {await engine.pause(client); tick = 0; client.deactivate(); return;}
        timer = setTimeout(update, 16);
      } catch (error) {client.deactivate(); status.textContent = error.message;}
    }
    play.addEventListener('click', async () => {
      play.disabled = true;
      try {
        if (playing) {await engine.pause(client); playing = false; clearTimeout(timer);}
        else {if (tick >= data.ticks) tick = 0; playing = await engine.play(client, bytes, tick, 1, !started); started = playing; if (playing) update();}
        refresh();
      } catch (error) {status.textContent = error.message;}
      finally {play.disabled = false;}
    });
    async function seek(seconds) {
      tick = Math.max(0, Math.min(data.ticks, data.timeToTick(seconds))); refresh();
      try {await engine.seek(client, tick);} catch (error) {status.textContent = error.message;}
    }
    progress.addEventListener('input', () => seek(Number(progress.value)));
    restart.addEventListener('click', () => seek(0));
  } catch (error) {
    status.textContent = `Score unavailable: ${error.message}`;
    const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = 'Retry';
    retry.onclick = () => {unsubscribe?.(); bar.remove(); root.querySelector('.lilylet-title')?.remove(); root.querySelector('.lilylet-score')?.remove(); mount(root);};
    bar.append(retry);
  } finally {root.removeAttribute('aria-busy');}
  const teardown = () => {disposed = true; client.deactivate(); unsubscribe?.(); engine?.release(client);};
  root.addEventListener('lilylet:dispose', teardown);
  window.addEventListener('pagehide', event => {
    if (event.persisted) {client.deactivate(); engine?.pause(client); return;}
    teardown();
  });
}
const observer = new IntersectionObserver(entries => {
  for (const entry of entries) if (entry.isIntersecting) {observer.unobserve(entry.target); mount(entry.target);}
}, {rootMargin:'200px'});
// The host page may swap its content in place (pjax/SPA navigation) instead of
// reloading, so this script runs once but new score blocks keep arriving. Observe
// every block once, and re-scan whenever navigation finishes or the DOM changes.
function scan() {
  for (const root of document.querySelectorAll('[data-lilylet][data-mei]')) {
    if (root.dataset.lilyletObserved) continue;
    root.dataset.lilyletObserved = '1';
    observer.observe(root);
  }
}
scan();
// Stop playback of the outgoing page before its blocks are replaced.
document.addEventListener('pjax:send', () => {
  for (const root of document.querySelectorAll('[data-lilylet][data-mei]'))
    root.dispatchEvent(new Event('lilylet:dispose'));
});
for (const type of ['pjax:complete', 'pjax:end', 'turbo:load', 'swup:content:replace'])
  document.addEventListener(type, scan);
let scanScheduled = false;
new MutationObserver(() => {
  if (scanScheduled) return;
  scanScheduled = true;
  queueMicrotask(() => {scanScheduled = false; scan();});
}).observe(document.documentElement, {childList: true, subtree: true});
