// Reports tab — fixed report cards removed, Custom Report Builder promoted to the tab's main content,
// Quick Template dropdown added (2026-12). Real DOM check against the actual, unmodified
// views/administrator/reports.ejs — no server, no real network (window.fetch is stubbed so selecting a
// template's internal previewCustomReport() call never hits a real endpoint). Backend equivalence (a
// Quick Template's filters produce the SAME PDF/Excel data the removed card used to) is covered server-side
// by test/reports.test.js, which calls /api/reports/partnerships/{pdf,excel} directly with both the old
// card's exact params and the new reportType-based params and compares record counts — this spec is the
// client-side half: does the dropdown actually fill in the right fields, and does the page load/interact
// with zero console or page errors.
const { test, expect } = require('@playwright/test');
const ejs = require('ejs');
const fs = require('fs');
const path = require('path');

const TEMPLATE_PATH = path.join(__dirname, '..', '..', 'views', 'administrator', 'reports.ejs');
const BOOTSTRAP_PATH = path.join(__dirname, '..', '..', 'assets', 'libs', 'bootstrap', 'js', 'bootstrap.bundle.min.js');
const BOOTSTRAP_CSS_PATH = path.join(__dirname, '..', '..', 'assets', 'css', 'bootstrap.min.css');
const ICONS_CSS_PATH = path.join(__dirname, '..', '..', 'assets', 'css', 'icons.min.css');

function renderPage(role) {
  const base = {
    user: { role, name: `${role} User`, email: `${role.toLowerCase()}@cspc.edu.ph`, id: 1 },
    activePage: 'reports',
    sidebarPartial: role === 'Staff' ? 'sidebar_staff' : 'sidebar'
  };
  const locals = new Proxy(base, {
    get: (t, k) => (k in t ? t[k] : (typeof k === 'string' && !k.startsWith('_') && k !== 'constructor' ? '' : undefined))
  });
  const html = ejs.render(fs.readFileSync(TEMPLATE_PATH, 'utf8'), locals, { filename: TEMPLATE_PATH });
  // assets/js/shared/responsible-units.js (not loaded offline) normally provides both of these; reports.ejs
  // calls loadResponsibleUnits() unconditionally on DOMContentLoaded, then reads UNIT_OPTIONS synchronously
  // inside renderUnitSelect() right after — without stubbing both, that's an uncaught ReferenceError.
  // COUNTRY_OPTIONS/CIPRMS_STATUS_COLORS are both already read defensively elsewhere (`typeof X ===
  // 'undefined'` / only reached with a non-empty records array, which this spec's stubbed preview response
  // never has) so they need no stub to avoid a pageerror.
  const unitOptionsStub = '<script>window.UNIT_OPTIONS = ["CCS","CILS","CETE","CNAS","CAMS","CIRL"];' +
    'window.loadResponsibleUnits = function () { return Promise.resolve(window.UNIT_OPTIONS); };</script>';
  return html.replace('<head>', '<head>' + unitOptionsStub);
}

async function setup(page, role) {
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

  await page.setContent(renderPage(role || 'Administrator'));
  await page.addStyleTag({ path: BOOTSTRAP_CSS_PATH });
  await page.addStyleTag({ path: ICONS_CSS_PATH });
  await page.addScriptTag({ path: BOOTSTRAP_PATH });
  // Stub fetch so applyQuickTemplate()'s internal previewCustomReport() call resolves instead of hitting a
  // real (nonexistent, offline) server — matching the real /api/reports/custom/preview response shape
  // closely enough for renderReportPreview() to run without throwing. The real shape/values are proven
  // against the actual endpoint in test/reports.test.js; this only has to not crash the client code.
  await page.evaluate(() => {
    window.__fetchCalls = [];
    window.fetch = (url) => {
      window.__fetchCalls.push(String(url));
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({
          title: 'Stub Report', generatedDate: 'Dec 9, 2026', generatedBy: 'Test User',
          totalRecords: 0, filters: {}, summary: {}, records: [], isComparison: false
        })
      });
    };
  });
  return { pageErrors, consoleErrors };
}

test.describe('Reports tab (reports.ejs) — fixed cards removed, Quick Template dropdown', () => {
  test('the 8 removed fixed report cards and their onclick handlers are gone; the Custom Report Builder is the tab\'s first/only child', async ({ page }) => {
    const { pageErrors, consoleErrors } = await setup(page);
    const rep = page.locator('#content-rep');
    await expect(rep).toBeVisible();

    await expect(page.locator('.report-cards')).toHaveCount(0);
    for (const title of [
      'Partnership Summary Report', 'Expiring Agreements Report', 'Active Partnerships List',
      'Expired Partnerships List', 'Expiring Soon List', 'Mid-Year Output Report',
      'Yearly Output Report', 'Partnership by Country'
    ]) {
      await expect(rep.locator('h6', { hasText: title })).toHaveCount(0);
    }
    await expect(page.locator('button[onclick^="exportReport"]')).toHaveCount(0);
    await expect(page.locator('button[onclick^="exportMidYearReport"]')).toHaveCount(0);
    await expect(page.locator('button[onclick^="exportYearlyReport"]')).toHaveCount(0);

    // The Custom Report Builder card is the Reports tab's first element — no empty gap left above it.
    const firstCardTitle = rep.locator('> .row').first().locator('.card-title').first();
    await expect(firstCardTitle).toContainText('Custom Report Builder');

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('Quick Template dropdown lists all 8 templates and is positioned at the top of the builder, above Report Configuration & Filters', async ({ page }) => {
    const { pageErrors, consoleErrors } = await setup(page);
    const dropdown = page.locator('#cr-quick-template');
    await expect(dropdown).toBeVisible();
    const optionValues = await dropdown.locator('option').evaluateAll((opts) => opts.map((o) => o.value));
    expect(optionValues).toEqual([
      '', 'partnership-summary', 'expiring-agreements', 'active-partnerships', 'expired-partnerships',
      'expiring-soon-list', 'mid-year-output', 'yearly-output', 'partnership-by-country'
    ]);

    // Quick Template sits before the Report Configuration & Filters heading in the DOM, i.e. above it.
    const order = await page.locator('#cr-quick-template, h6:has-text("Report Configuration")').evaluateAll(
      (els) => els.map((e) => e.id || e.textContent.trim())
    );
    expect(order[0]).toBe('cr-quick-template');

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  const CASES = [
    { value: 'partnership-summary', type: 'Summary', title: 'Partnership Summary Report', groupBy: '' },
    { value: 'expiring-agreements', type: 'Expiring Soon', title: 'Expiring Agreements Report', groupBy: '' },
    { value: 'active-partnerships', type: 'Active Partnerships', title: 'Active Partnerships List', groupBy: '' },
    { value: 'expired-partnerships', type: 'Expired Partnerships', title: 'Expired Partnerships List', groupBy: '' },
    { value: 'expiring-soon-list', type: 'Expiring Soon', title: 'Expiring Soon List', groupBy: '' },
    { value: 'mid-year-output', type: 'Mid-Year', title: 'Mid-Year Output Report', groupBy: '' },
    { value: 'yearly-output', type: 'Yearly', title: 'Yearly Output Report', groupBy: '' },
    { value: 'partnership-by-country', type: 'Summary', title: 'Partnership by Country Report', groupBy: 'country' }
  ];

  for (const c of CASES) {
    test(`Quick Template "${c.value}" fills Report Type/Title/Group By to reproduce its removed card, then can still be previewed`, async ({ page }) => {
      const { pageErrors, consoleErrors } = await setup(page);
      await page.selectOption('#cr-quick-template', c.value);

      await expect(page.locator('#cr-type')).toHaveValue(c.type);
      await expect(page.locator('#cr-title')).toHaveValue(c.title);
      await expect(page.locator('#cr-groupby')).toHaveValue(c.groupBy);

      // Report-type-implied-status types disable/clear the Status field (same rule the removed cards'
      // equivalent status param relied on implicitly) — confirms the template reproduces the old card's
      // filter, not just its label.
      const statusTypedTypes = ['Active Partnerships', 'Expired Partnerships', 'Expiring Soon'];
      if (statusTypedTypes.includes(c.type)) {
        await expect(page.locator('#cr-status')).toBeDisabled();
      }

      // Still fully adjustable afterward: the user can change the title and it sticks.
      await page.fill('#cr-title', c.title + ' (adjusted)');
      await expect(page.locator('#cr-title')).toHaveValue(c.title + ' (adjusted)');

      // The preview request fired with reportType reflecting this template (proves generateCustomReport()
      // would submit the same value real PDF/Excel generation depends on).
      await page.waitForFunction(() => window.__fetchCalls && window.__fetchCalls.length > 0);
      const calls = await page.evaluate(() => window.__fetchCalls);
      const sawExpectedReportType = calls.some((u) => {
        const qs = u.split('?')[1] || '';
        return new URLSearchParams(qs).get('reportType') === c.type;
      });
      expect(sawExpectedReportType).toBe(true);
      await expect(page.locator('#report-preview-modal')).toBeVisible();

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    });
  }

  test('works identically on the Staff sidebar variant (same shared template)', async ({ page }) => {
    const { pageErrors, consoleErrors } = await setup(page, 'Staff');
    await page.selectOption('#cr-quick-template', 'active-partnerships');
    await expect(page.locator('#cr-type')).toHaveValue('Active Partnerships');
    await expect(page.locator('#cr-title')).toHaveValue('Active Partnerships List');
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
