/*
 * Background extractions tray (2026-11-30) — loaded on every Administrator/Staff page by views/partials/header.ejs.
 *
 * Document Library uploads are read in the background (services/ocrService.js, meta.background): the user can close
 * the upload window and keep working. This small tray (bottom-left) lists their unsaved extractions — still reading
 * (with progress), ready to review, or failed — and announces when one finishes (live event "ocr.jobDone", plus a
 * light poll while something is still reading). "Review" opens the result in the Document Library, where it is saved
 * or discarded exactly like a normal upload.
 *
 * Data: GET /api/ocr/jobs (own jobs only — the server scopes by the signed-in account).
 */
(function () {
  'use strict';
  var user = window.CIPRMS_USER || {};
  if (['Administrator', 'Staff'].indexOf(user.role) === -1) return;

  var DOCS_URL = user.role === 'Staff' ? '/staff/documents' : '/documents';
  var jobs = [];
  var open = false;
  var pollTimer = null;
  var known = {};          // jobId -> last status, to announce only real changes
  var firstLoad = true;
  var root;

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function injectStyle() {
    if (document.getElementById('bgx-style')) return;
    var st = document.createElement('style');
    st.id = 'bgx-style';
    st.textContent =
      '#bgx{position:fixed;left:calc(var(--vz-vertical-menu-width,250px) + 1rem);bottom:1rem;z-index:1040;font-size:.8125rem;max-width:340px;width:calc(100vw - 2rem)}' +
      '@media (max-width:991.98px){#bgx{left:1rem}}' +
      '#bgx .bgx-pill{display:inline-flex;align-items:center;gap:.45rem;border:0;border-radius:999px;padding:.45rem .9rem;background:var(--vz-primary,#405189);color:#fff;font-weight:600;box-shadow:0 6px 18px rgba(0,0,0,.18);cursor:pointer}' +
      '#bgx .bgx-pill .badge{background:#fff;color:var(--vz-primary,#405189)}' +
      '#bgx .bgx-panel{margin-bottom:.5rem;background:var(--vz-card-bg,#fff);border:1px solid var(--vz-border-color,#e9ebec);border-radius:.6rem;box-shadow:0 10px 28px rgba(0,0,0,.16);overflow:hidden}' +
      '#bgx .bgx-head{display:flex;align-items:center;justify-content:space-between;padding:.6rem .8rem;border-bottom:1px solid var(--vz-border-color,#e9ebec);font-weight:600}' +
      '#bgx .bgx-list{max-height:300px;overflow-y:auto}' +
      '#bgx .bgx-item{padding:.55rem .8rem;border-bottom:1px solid var(--vz-border-color,#e9ebec)}' +
      '#bgx .bgx-item:last-child{border-bottom:0}' +
      '#bgx .bgx-name{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '#bgx .bgx-sub{font-size:.75rem;color:var(--vz-secondary-color,#878a99)}' +
      '#bgx .progress{height:5px;margin-top:.3rem}' +
      '#bgx .bgx-foot{padding:.45rem .8rem;font-size:.72rem;color:var(--vz-secondary-color,#878a99);background:var(--vz-light,#f8f9fa)}';
    document.head.appendChild(st);
  }

  function ensureRoot() {
    if (root) return root;
    injectStyle();
    root = document.createElement('div');
    root.id = 'bgx';
    root.setAttribute('aria-live', 'polite');
    document.body.appendChild(root);
    root.addEventListener('click', onClick);
    return root;
  }

  function statusLine(j) {
    if (j.status === 'processing') return '<span class="text-primary"><span class="spinner-border spinner-border-sm me-1" style="width:.7rem;height:.7rem"></span>Reading… ' + (j.progress || 0) + '%</span>';
    if (j.status === 'done') return '<span class="text-success"><i class="ri-checkbox-circle-fill me-1"></i>Ready to review' + (j.engine === 'ai' ? ' · read by AI (Gemini)' : '') + '</span>';
    return '<span class="text-danger"><i class="ri-error-warning-fill me-1"></i>' + esc(j.error || 'Could not be read') + '</span>';
  }

  function render() {
    if (!jobs.length) { if (root) root.innerHTML = ''; return; }
    ensureRoot();
    var reading = jobs.filter(function (j) { return j.status === 'processing'; }).length;
    var ready = jobs.filter(function (j) { return j.status === 'done'; }).length;
    var label = reading ? 'Reading ' + reading + ' file' + (reading === 1 ? '' : 's') + '…' : (ready ? ready + ' ready to review' : 'Background extractions');
    var html = '';
    if (open) {
      html += '<div class="bgx-panel"><div class="bgx-head"><span><i class="ri-stack-line me-1"></i>Background extractions</span>' +
        '<button type="button" class="btn-close" data-bgx="close" aria-label="Close"></button></div><div class="bgx-list">';
      jobs.forEach(function (j) {
        var actions = j.status === 'done'
          ? '<button type="button" class="btn btn-sm btn-primary py-0 px-2" data-bgx="review" data-id="' + esc(j.jobId) + '">Review</button>'
          : j.status === 'error'
            ? '<button type="button" class="btn btn-sm btn-soft-danger py-0 px-2" data-bgx="dismiss" data-id="' + esc(j.jobId) + '">Dismiss</button>'
            : '';
        html += '<div class="bgx-item"><div class="d-flex align-items-center gap-2"><div class="flex-grow-1" style="min-width:0">' +
          '<div class="bgx-name" title="' + esc(j.fileName) + '"><i class="ri-file-text-line me-1"></i>' + esc(j.fileName) + '</div>' +
          '<div class="bgx-sub">' + statusLine(j) + '</div></div>' + actions + '</div>' +
          (j.status === 'processing' ? '<div class="progress"><div class="progress-bar progress-bar-striped progress-bar-animated" style="width:' + (j.progress || 0) + '%"></div></div>' : '') +
          '</div>';
      });
      html += '</div><div class="bgx-foot">Unsaved results are kept for 7 days. Review to save them to the Document Library.</div></div>';
    }
    html += '<button type="button" class="bgx-pill" data-bgx="toggle">' +
      (reading ? '<span class="spinner-border spinner-border-sm" style="width:.85rem;height:.85rem"></span>' : '<i class="ri-file-search-line"></i>') +
      '<span>' + esc(label) + '</span><span class="badge rounded-pill">' + jobs.length + '</span></button>';
    root.innerHTML = html;
  }

  function onClick(e) {
    var t = e.target.closest('[data-bgx]');
    if (!t) return;
    var act = t.getAttribute('data-bgx'), id = t.getAttribute('data-id');
    if (act === 'toggle') { open = !open; render(); }
    else if (act === 'close') { open = false; render(); }
    else if (act === 'review') {
      open = false; render();
      if (typeof window.docOpenBackgroundJob === 'function') window.docOpenBackgroundJob(id);   // already on the Document Library
      else window.location.href = DOCS_URL + '?review=' + encodeURIComponent(id);
    } else if (act === 'dismiss') {
      fetch('/api/ocr/discard', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'ciprms' }, body: JSON.stringify({ jobId: id }) })
        .catch(function () {}).then(refresh);
    }
  }

  function toast(msg, kind) {
    if (window.CIPRMS && typeof CIPRMS.toast === 'function') CIPRMS.toast(msg, kind || 'success');
  }

  function refresh() {
    return fetch('/api/ocr/jobs', { headers: { 'X-Requested-With': 'ciprms' }, cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : { jobs: [] }; })
      .then(function (data) {
        var list = (data && data.jobs) || [];
        // Announce finishes that happened since the last look (not on the first load of a page).
        if (!firstLoad) {
          list.forEach(function (j) {
            if (known[j.jobId] === 'processing' && j.status === 'done') toast('Extraction ready: ' + j.fileName + ' — open Background extractions to review.');
            if (known[j.jobId] === 'processing' && j.status === 'error') toast('Could not read ' + j.fileName + '.', 'error');
          });
        }
        firstLoad = false;
        known = {};
        list.forEach(function (j) { known[j.jobId] = j.status; });
        jobs = list;
        render();
        schedule();
      })
      .catch(function () { schedule(); });
  }

  // Poll only while something is still being read (live events cover the rest).
  function schedule() {
    clearTimeout(pollTimer);
    if (jobs.some(function (j) { return j.status === 'processing'; })) pollTimer = setTimeout(refresh, 2500);
  }

  window.CIPRMSBgExtract = { refresh: function () { setTimeout(refresh, 400); } };

  function start() {
    refresh();
    if (window.CIPRMS && typeof CIPRMS.on === 'function') CIPRMS.on('ocr.jobDone', function () { refresh(); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
