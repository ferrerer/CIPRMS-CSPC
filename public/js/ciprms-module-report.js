/* Generate Report preview (2026-11-30) for the Document Library and each Requests tab — same flow as Monitoring's
 * Generate Report: open a preview of the report built from the page's current filters, then Export PDF / Excel
 * (CIPRMS.downloadReport, public/js/ciprms-rt.js). Markup: views/partials/module_report_modal.ejs. */
(function () {
  'use strict';
  var CIPRMS = window.CIPRMS = window.CIPRMS || {};
  var state = { kind: null, params: null, seq: 0 };

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  function el(id) { return document.getElementById(id); }
  function show(which) {
    el('mrp-loading').style.display = which === 'loading' ? '' : 'none';
    el('mrp-error').style.display = which === 'error' ? '' : 'none';
    el('mrp-body').style.display = which === 'body' ? '' : 'none';
    el('mrp-pdf').disabled = el('mrp-excel').disabled = which !== 'body';
  }
  // Same status colours as the Requests page.
  var STATUS_CLS = {
    'Pending': 'bg-warning-subtle text-warning', 'Under Review': 'bg-info-subtle text-info', 'Approved': 'bg-success-subtle text-success',
    'Rejected': 'bg-danger-subtle text-danger', 'Withdrawn': 'bg-secondary-subtle text-secondary', 'Received': 'bg-warning-subtle text-warning',
    'Preparing': 'bg-info-subtle text-info', 'Awaiting for Approval': 'bg-primary-subtle text-primary', 'Release': 'bg-release-subtle text-release',
    'Completed': 'bg-completed-subtle text-completed', 'Submitted': 'bg-info-subtle text-info', 'Returned for Revision': 'bg-danger-subtle text-danger',
    'Active': 'bg-success-subtle text-success', 'Needs Review': 'bg-warning-subtle text-warning', 'Archived': 'bg-secondary-subtle text-secondary',
    // Accreditation + College Activities (2026-12-02)
    'Granted / Active': 'bg-success-subtle text-success', 'Accredited': 'bg-success-subtle text-success', 'Expiring Soon': 'bg-expiring-solid', 'Expired': 'bg-danger text-white',
    'Planned': 'bg-light text-muted border', 'Applied': 'bg-info-subtle text-info', 'Under Assessment': 'bg-primary-subtle text-primary',
    'Not Granted': 'bg-danger-subtle text-danger', 'Returned': 'bg-danger-subtle text-danger'
  };

  function render(data) {
    el('mrp-title').textContent = data.title;
    el('mrp-meta').textContent = 'Generated ' + data.generatedDate + ' by ' + data.generatedBy + ' • Total Records: ' + data.totalRecords;
    el('mrp-filters').innerHTML = (data.filters || []).map(function (f) {
      return '<span class="badge bg-light text-body border me-1 mb-1"><strong>' + esc(f.label) + ':</strong> ' + esc(f.value || 'All') + '</span>';
    }).join('');
    el('mrp-cards').innerHTML = (data.cards || []).map(function (c) {
      return '<div class="col-md-3"><div class="card card-animate mb-0 bg-' + c.color + '-subtle border-0"><div class="card-body p-3">' +
        '<h6 class="fs-12 text-uppercase text-' + c.color + ' fw-semibold mb-1">' + esc(c.label) + '</h6>' +
        '<h3 class="mb-0 text-' + c.color + ' fw-bold">' + (c.value || 0) + '</h3></div></div></div>';
    }).join('');
    var cols = data.columns || [];
    // Short columns (#, dates, status, ID, form — the centred ones) never wrap, so a date reads "Nov 26, 2026" on one
    // line; the long text columns take the rest of the width.
    var LONG = { docs: 'min-width:220px', title: 'min-width:200px;max-width:280px', notes: 'min-width:180px', inst: 'min-width:150px', partner: 'min-width:150px' };
    var cellAttr = function (c) {
      var cls = c.align === 'center' ? 'text-center text-nowrap' : (c.key === 'status' ? 'text-nowrap' : '');
      return (cls ? ' class="' + cls + '"' : '') + (LONG[c.key] ? ' style="' + LONG[c.key] + '"' : '');
    };
    // Headers never wrap ("Uploaded By", "Date Uploaded" on one line); short people/type columns don't either.
    var NOWRAP = { type: 1, uploadedBy: 1, by: 1, country: 1, form: 1 };
    var baseAttr = cellAttr;
    cellAttr = function (c) {
      var a = baseAttr(c);
      return NOWRAP[c.key] && a.indexOf('text-nowrap') === -1 ? (a.indexOf('class="') !== -1 ? a.replace('class="', 'class="text-nowrap ') : ' class="text-nowrap"' + a) : a;
    };
    el('mrp-thead').innerHTML = cols.map(function (c) {
      var a = cellAttr(c);
      a = a.indexOf('class="') !== -1 ? (a.indexOf('text-nowrap') !== -1 ? a : a.replace('class="', 'class="text-nowrap ')) : ' class="text-nowrap"' + a;
      return '<th' + a + '>' + esc(c.label) + '</th>';
    }).join('');
    el('mrp-count').textContent = (data.rows || []).length;
    el('mrp-tbody').innerHTML = (data.rows || []).length ? data.rows.map(function (r) {
      return '<tr>' + cols.map(function (c) {
        var v = r[c.key];
        var cell = (v == null || v === '') ? '<span class="text-muted">—</span>'
          : c.key === 'status' ? '<span class="badge ' + (STATUS_CLS[v] || 'bg-light text-body border') + '">' + esc(v) + '</span>'
          // Document(s) Requested: the first one, then "+1" / "+2" … for the rest (hover shows them) — like Nature on Monitoring.
          : c.key === 'docs' ? (function (list) {
              list = String(v).split('; ').filter(Boolean);
              return '<span title="' + esc(list.join(', ')) + '">' + esc(list[0]) + '</span>' +
                (list.length > 1 ? ' <span class="badge bg-light text-muted border mrp-more" tabindex="0" data-bs-toggle="tooltip" data-bs-html="true" data-bs-placement="top" data-bs-title="' +
                  esc(list.slice(1).map(esc).join(';<br>')) + '">+' + (list.length - 1) + '</span>' : '');
            })()
          // Validity: start date over end date, each kept whole ("Mar 20, 2023 –" / "Dec 23, 2024").
          : c.key === 'validity' ? String(v).split(' – ').map(function (p, i, a) { return '<span class="text-nowrap d-block">' + esc(p) + (i < a.length - 1 ? ' –' : '') + '</span>'; }).join('')
          // Long file names (no spaces) break inside the cell instead of stretching it.
          : (c.key === 'title' || c.key === 'inst') ? '<span class="fw-semibold" style="word-break:break-word">' + esc(v) + '</span>' : esc(v);
        return '<td' + cellAttr(c) + '>' + cell + '</td>';
      }).join('') + '</tr>';
    }).join('') : '<tr><td colspan="' + cols.length + '" class="text-center text-muted py-3">No records match the selected filters.</td></tr>';
    // Hover/focus on "+N" lists the other requested documents.
    if (window.bootstrap && bootstrap.Tooltip) {
      el('mrp-tbody').querySelectorAll('.mrp-more').forEach(function (b) { bootstrap.Tooltip.getOrCreateInstance(b); });
    }
    show('body');
  }

  function load() {
    var mySeq = ++state.seq;
    show('loading');
    var q = new URLSearchParams();
    Object.keys(state.params || {}).forEach(function (k) { var v = state.params[k]; if (v != null && v !== '' && v !== 'All') q.set(k, v); });
    fetch('/api/reports/module/' + encodeURIComponent(state.kind) + '/preview?' + q.toString(), { headers: { 'X-Requested-With': 'ciprms', Accept: 'application/json' }, credentials: 'same-origin' })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (b) { if (!r.ok || b.error) throw new Error(b.error || 'Server error while generating the preview.'); return b; }); })
      .then(function (data) { if (mySeq === state.seq) render(data); })
      .catch(function (e) {
        if (mySeq !== state.seq) return;
        el('mrp-error-text').textContent = 'Failed to generate report preview: ' + e.message;
        show('error');
      });
  }

  CIPRMS.moduleReport = {
    open: function (kind, params) {
      state.kind = kind; state.params = params || {};
      var modalEl = el('moduleReportModal');
      if (!modalEl) return;
      // Lock the page behind the report while it is open (the report itself still scrolls), like Monitoring.
      if (!modalEl.dataset.scrollLock) {
        modalEl.dataset.scrollLock = '1';
        modalEl.addEventListener('show.bs.modal', function () { document.documentElement.style.overflow = 'hidden'; document.body.style.overflow = 'hidden'; });
        modalEl.addEventListener('hidden.bs.modal', function () { document.documentElement.style.overflow = ''; document.body.style.overflow = ''; });
      }
      el('mrp-title').textContent = 'Report Preview'; el('mrp-meta').textContent = '';
      bootstrap.Modal.getOrCreateInstance(modalEl).show();
      load();
    },
    retry: load,
    // Exports exactly the report shown in the preview (same filters).
    export: function (format, btn) {
      if (state.kind) CIPRMS.downloadReport(state.kind, format, state.params, btn);
    }
  };
})();
