require('dotenv').config();

const express = require('express');
const compression = require('compression');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const net = require('net');
const session = require('express-session');
// connect-mongo@6 is ESM-authored; its CJS build puts the store class on `.default`
// (require() alone returns the whole module namespace, not the class) — confirmed via a
// standalone compatibility smoke test against this project's actual mongodb/express-session
// versions before this was wired in here.
const MongoStore = require('connect-mongo').default;
const passport = require('passport');
const bcrypt = require('bcrypt');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
// Loaded before any route module so its multer patch applies to every upload route (see the file header).
const auditContext = require('./services/auditContext');
const { Binary, ObjectId } = require('mongodb');
const PDFDocument = require('pdfkit');
const ExcelJS = require('exceljs');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const { connectDB, getDb, insertWithNextId, insertManyWithNextId, isConnected: isDbConnected, getClientPromise } = require('./db');
const ocrRoutes = require('./routes/ocrRoutes');
const { saveDbCopy, openDbCopy, updateDocument, archiveToDocumentLibrary, archiveRequestRecordToLibrary, supersedePreviousRequestDocuments, findPossibleDuplicates, scopeDuplicateMatchesForViewer, EXT_MIME_TYPES } = require('./services/documentLibraryService');
const pendingUploadService = require('./services/pendingUploadService');
const signatureService = require('./services/signatureService');
const documentStorageService = require('./services/documentStorageService');
const driveSyncService = require('./services/driveSyncService');
const downloadTokenService = require('./services/downloadTokenService');
const pdfTableHelper = require('./services/pdfTableHelper');
const excelFormatHelper = require('./services/excelFormatHelper');
const statusColors = require('./assets/js/shared/status-colors.js');
const googleCalendarService = require('./services/googleCalendarService');
const googleDocsService = require('./services/googleDocsService');
const emailService = require('./services/emailService');
const systemStatusService = require('./services/systemStatusService');
const loginLockoutService = require('./services/loginLockoutService');
const notificationService = require('./services/notificationService');
const realtime = require('./services/realtime');
const searchService = require('./services/searchService');
const geocoding = require('./services/geocodingService');
const { computeStatusFromEnd, LIFECYCLE_EXPIRING_WINDOW_DAYS } = require('./services/partnershipStatus');
const strategicAnalyticsService = require('./services/strategicAnalyticsService');
const aiInsightService = require('./services/aiInsightService');
const analyticsIntentService = require('./services/analyticsIntentService');
const uploadAvatar = require('./middleware/avatarUploadMiddleware');
const uploadDoc = require('./middleware/uploadMiddleware');
const uploadSignature = require('./middleware/signatureUploadMiddleware');
const verifyMagicBytes = require('./middleware/verifyMagicBytes');
const helmet = require('helmet');

const app = express();
const PORT = process.env.PORT || 3000;

let appStartupReady = require.main !== module;

const BOOTSTRAP_ADMINS = [
  { name: 'Raven Ferrer', email: 'ravenferrer0328@gmail.com' },
  { name: 'Joshua Baliber', email: 'josbaliber@my.cspc.edu.ph' },
  { name: 'Lui Brinas', email: 'lubrinas@my.cspc.edu.ph' },
  { name: 'Begie Golpe', email: 'begolpe@my.cspc.edu.ph' },
  { name: 'Zyra Malto', email: 'zymalto@my.cspc.edu.ph' }
];

async function ensureBootstrapAdmins() {
  const usersCollection = getDb().collection('users');
  const existingUserCount = await usersCollection.countDocuments();

  // Seeder para lang sa fresh database. Huwag baguhin ang roles o
  // magdagdag ng bootstrap users sa database na ginagamit na.
  if (existingUserCount > 0) {
    console.log(
      `✓ Users collection already has ${existingUserCount} account(s); skipping bootstrap seeding.`
    );
    return;
  }

  if (BOOTSTRAP_ADMINS.length !== 5) {
    throw new Error('BOOTSTRAP_ADMINS must contain exactly five users.');
  }

  const users = BOOTSTRAP_ADMINS.map(person => ({
    name: String(person.name || '').trim(),
    email: String(person.email || '').trim().toLowerCase()
  }));

  if (users.some(person =>
    !person.name ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(person.email)
  )) {
    throw new Error('Check the five bootstrap names and email addresses.');
  }

  if (new Set(users.map(person => person.email)).size !== 5) {
    throw new Error('Bootstrap email addresses must be unique.');
  }

  for (const person of users) {
    await insertWithNextId(usersCollection, id => ({
      id,
      name: person.name,
      email: person.email,
      role: 'Administrator',
      status: 'Active',
      unit: '',
      institution: '',
      position: '',
      contactNumber: '',
      createdAt: new Date().toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
      })
    }));

    console.log(`✓ Created bootstrap Administrator: ${person.email}`);
  }
}


// ── DB READINESS GATE ────────────────────────────────────────────────────────
// Two constraints that pull in opposite directions: (1) the port must open immediately on process start —
// Render (and similar platforms) scan for an open port within a short window after boot and CANCEL THE
// DEPLOY if none is found ("Port scan timeout reached, no open ports detected"), even though the app would
// have become healthy moments later — confirmed live: app.listen() briefly ran only after `await
// connectDB()`, and that alone was enough to miss Render's scan window on a normal deploy. (2) a real
// request must never reach a route before MongoDB is ready — also confirmed live, as "Error: Database not
// initialized. Call connectDB first." This gate satisfies both: it is the very first middleware in the
// entire stack (before helmet, sessions, everything), and app.listen() below is no longer delayed by
// connectDB() at all — only REQUESTS are held off, never the port itself. Reads db.js's own isConnected()
// rather than a separately-tracked flag, so this is automatically satisfied under Jest too (supertest drives
// `app` directly, never through the require.main===module startup block below — a flag only that block set
// would stay false for every single test) the moment any test file's own connectDB() call resolves.
app.use((req, res, next) => {
  if (isDbConnected() && appStartupReady) return next();
  res.set('Retry-After', '2').status(503).send('CIPRMS is starting up. Please retry in a few seconds.');
});

// ── SECURITY HEADERS (F-01, F-02) ────────────────────────────────────────────
// helmet sets CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy,
// Permissions-Policy and others. x-powered-by is explicitly disabled so the
// framework identity is never disclosed even if helmet is later overridden.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "cdn.jsdelivr.net", "cdnjs.cloudflare.com", "accounts.google.com", "unpkg.com"],
      // helmet's own CSP defaults (applied underneath whatever this object overrides — see
      // https://github.com/helmetjs/helmet#content-security-policy) set script-src-attr to 'none'
      // regardless of scriptSrc above, which disables every inline onclick="..." attribute in the
      // app (almost every button site-wide uses that pattern) even though inline <script> tags
      // (governed by scriptSrc, 'unsafe-inline' already allowed there) kept working. Confirmed live
      // in a real browser: "Executing inline event handler violates ... 'script-src-attr 'none''"
      // on every onclick click. Explicitly matching scriptSrc's existing 'unsafe-inline' here closes
      // that gap without loosening anything the directive above didn't already allow.
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "fonts.googleapis.com", "cdn.jsdelivr.net", "cdnjs.cloudflare.com", "unpkg.com"],
      // data:: FullCalendar's bundled "fcicons" icon font (assets/libs/fullcalendar/index.global.min.js)
      // injects its own @font-face with a base64 data: URI rather than a separate font file. Without
      // data: here, the browser blocks that font load, so the Prev/Next buttons' chevron glyphs (private-use
      // Unicode codepoints with no fallback) rendered as empty-glyph boxes on every role's calendar page.
      fontSrc: ["'self'", "data:", "fonts.gstatic.com", "cdn.jsdelivr.net", "cdnjs.cloudflare.com"],
      // tile.openstreetmap.org: the dashboard map's OSM raster-tile fallback loads actual <img> tiles
      // (Leaflet's L.tileLayer), governed by img-src, not connect-src. flagcdn.com: the Top Partner
      // Countries flag icons (admin_dashboard.ejs) — a plain <img src>, also img-src.
      imgSrc: ["'self'", "data:", "lh3.googleusercontent.com", "blob:", "tile.openstreetmap.org", "flagcdn.com"],
      // tiles.openfreemap.org: the dashboard map's normal vector basemap (MapLibre GL) fetches its style
      // JSON, vector tiles (.pbf) and font glyphs via fetch()/XHR, governed by connect-src.
      connectSrc: ["'self'", "unpkg.com", "tiles.openfreemap.org"],
      // MapLibre GL runs its own tile/style processing on a Worker it spins up from a blob: URL — with no
      // worker-src directive this falls back to script-src, which doesn't allow blob:, so every worker
      // creation was silently rejected (confirmed live: "Creating a worker from 'blob:...' violates ...
      // script-src") and the map never finished loading. A dedicated worker-src covers exactly that case.
      workerSrc: ["'self'", "blob:"],
      // 'self' (not 'none'): the Document Library's in-page preview modal (views/partials/document_viewer.ejs)
      // embeds an uploaded file's own same-origin URL (/uploads/documents/...) in an <iframe> so PDFs render
      // with the browser's built-in viewer — 'none' blocked that iframe outright (confirmed live: the preview
      // modal showed a blank/blocked frame while "Open in New Tab" and "Download", plain navigation rather
      // than framing, worked fine). 'self' still refuses to frame any other origin.
      frameSrc: ["'self'"],
      objectSrc: ["'none'"]
    }
  },
  hsts: { maxAge: 31536000, includeSubDomains: true, preload: false },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
}));
app.disable('x-powered-by');

// ── PASSWORD SECURITY HELPERS ─────────────────────────────────────────────────
const BCRYPT_SALT_ROUNDS = 12;
// 10 minutes without a request ends the session (server-side backstop, e.g. a closed tab). The page itself signs
// the user out after 10 minutes without mouse/keyboard/scroll/touch (public/js/ciprms-idle-logout.js) and, while they
// ARE active, pings GET /api/session/ping so the session never expires mid-work.
const SESSION_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

function hashPassword(plain) {
  return bcrypt.hash(plain, BCRYPT_SALT_ROUNDS);
}

/**
 * A hash always starts with $2a$/$2b$/$2y$ — used to tell a bcrypt hash
 * apart from a legacy plain-text password still sitting in the DB.
 */
function isBcryptHash(value) {
  return typeof value === 'string' && /^\$2[aby]\$\d{2}\$/.test(value);
}

async function verifyPassword(plain, stored) {
  if (!stored) return false;
  if (!isBcryptHash(stored)) return false; // legacy plain-text accounts must be migrated, not compared directly
  return bcrypt.compare(plain, stored);
}

function isStrongPassword(pw) {
  return typeof pw === 'string'
    && pw.length >= 8
    && /[a-z]/.test(pw)
    && /[A-Z]/.test(pw)
    && /[0-9]/.test(pw);
}

const PASSWORD_POLICY_MESSAGE =
  'Password must be at least 8 characters and include an uppercase letter, a lowercase letter, and a number.';

function generateTempPassword() {
  // Guaranteed to satisfy isStrongPassword(): fixed upper/lower/digit anchors + random body.
  const body = crypto.randomBytes(9).toString('base64').replace(/[+/=]/g, 'x');
  return `Tp${body}9`;
}

// Bypassed only under the automated test suite (NODE_ENV=test) — the suite's
// many independent logins would otherwise trip this shared, IP-keyed, in-memory
// limiter and spuriously fail unrelated tests. Never bypassed in production.
//
// Each named limiter below is its OWN rateLimit() instance (own counter per
// IP), not one shared object reused across routes — express-rate-limit keys
// solely by IP by default, so reusing a single instance across multiple
// routes means they'd all draw down the same shared counter, letting heavy
// legitimate traffic on one route (e.g. the institutions-search proxy) starve
// out an unrelated route (e.g. a password change) from the same IP. Caught
// live during Roadmap v2 Phase G2 verification: probing /api/institutions to
// confirm its limiter worked left zero budget for a same-IP admin password
// change moments later, using an earlier draft that shared one instance.
// `extraOptions` (2026-10-28 brute-force-protection investigation) merges straight into the rateLimit()
// config — no limiter built by this factory currently passes it (the two login limiters that originally
// motivated it, loginLimiter/loginIdentifierLimiter, were replaced 2026-11 by the MongoDB-backed
// progressive lockout in services/loginLockoutService.js, which this factory has no part in). Kept as a
// supported parameter for whichever limiter needs it next: an omitted 3rd argument spreads as {}.
function makeRateLimiter(jsonMessage, htmlHandler, extraOptions) {
  if (process.env.NODE_ENV === 'test') return (req, res, next) => next();
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: jsonMessage },
    ...(htmlHandler ? { handler: htmlHandler } : {}),
    ...(extraOptions || {})
  });
}

// ── Progressive sign-in lockout (2026-11 Google-only sign-in / progressive rate limiting) ───────────────
// Replaces the pair of flat, in-memory, 10-attempts/15-minute limiters that used to live here
// (loginLimiter/loginIdentifierLimiter) — those only ever guarded POST /login, could not escalate across
// repeat offenses, and reset on every process restart (express-rate-limit's default MemoryStore). See
// services/loginLockoutService.js for the full escalation policy (5 attempts → 1/5/15/30/60-minute
// lockouts, MongoDB-persisted so it survives a restart and is correct across multiple app instances) and
// the reasoning behind its IP-scope vs account-scope split. Shared by POST /login AND the Google OAuth
// routes below (GET /auth/google, GET /auth/google/callback) — one unified mechanism so an attacker cannot
// reset or dodge a lockout by switching sign-in method, restarting the OAuth flow, or refreshing the page.
//
// Bypassed under NODE_ENV=test for the same reason the old limiters were (the Jest suite's own many
// independent logins, all sharing one supertest "IP", would otherwise trip a real, persisted lockout mid
// suite and spuriously fail unrelated tests): the underlying service itself is unit-tested directly,
// without this bypass, in test/login-lockout.test.js, since that is the only way to exercise its actual
// trip/escalate/expire/decay behavior deterministically and quickly.
//
// `recordSignInFailure`/`recordSignInSuccess` must each be called EXACTLY ONCE per real outcome, from the
// single place in the route that already decides success/failure (the existing audit() closures' own call
// sites) — never inferred from the HTTP status code, and never called from more than one middleware layer,
// so one authentication event is never double-counted.
// POST /login has no UI entry point at all (views/index.ejs is Google-only sign-in) — a real user never
// reaches it, so any traffic there is either a direct API probe or an attacker. Before this (2026-10
// authentication hardening), its account-scope key was the SAME 'account' scope the Google callback uses,
// specifically so switching sign-in methods couldn't dodge a lockout — but that also meant anyone who knew a
// victim's e-mail could grief their Google sign-in for free, with zero credentials, by sending 5 POST /login
// requests for that address through a form nobody legitimately uses. A separate scope closes that griefing
// vector; the shared 'ip' scope (unchanged, used by both routes) still caps how much budget one attacker's
// own traffic gets regardless of which route they hit.
const PASSWORD_ACCOUNT_SCOPE = 'account-password';

async function checkSignInLockout(req, res, scope, key, identifierForAudit, method) {
  if (process.env.NODE_ENV === 'test') return false;
  const status = await loginLockoutService.getLockoutStatus(getDb(), scope, key);
  if (!status.locked) return false;
  const attemptedId = safeLoginIdentifier(identifierForAudit);
  await logActivity(getDb(), null, 'LOGIN_BLOCKED', `Sign-in rate-limited${attemptedId ? ' for ' + attemptedId : ''}`,
    { category: 'Authentication', status: 'blocked', targetType: 'login_attempt', targetId: attemptedId, ip: getClientIp(req), userAgent: getClientUserAgent(req), requestId: req.sessionID || null, details: { reason: 'rate_limited', scope, method: method || 'password' } });
  // attemptedIdentifier (2026-11, account-scope countdown fix): GET /api/login-lockout-status only ever
  // checked the 'ip' scope, because the live-countdown script that polls it never had any identifier to
  // also check an 'account'/'account-password' scope against — a gap that mattered because THIS block may
  // itself have come from the account scope rather than 'ip' (e.g. a heavily-retried e-mail whose own
  // escalation tier has climbed past the IP's). The result: a poll mid-countdown would report "unlocked"
  // from 'ip' alone and the client would remove the countdown and re-enable the button while the real
  // (account-scoped) lock was still active — reported directly in production. Embedding the identifier that
  // WAS just checked (whichever scope this call is for) lets the client ask the status endpoint the right
  // question going forward. Safe to always include, not just for account-scope blocks: the identifier is
  // either null (no identity known yet, e.g. the Google-flow's pre-OAuth 'ip' check) or something the person
  // looking at THIS page just typed/selected themselves — never another user's data, and the status endpoint
  // below still only ever answers with {locked, lockedUntil}, never whether the account itself exists.
  res.status(429).render('index', { activePage: '', error: loginLockoutService.lockoutMessage(status.retryAfterSeconds), lockedUntil: status.lockedUntil.toISOString(), attemptedIdentifier: attemptedId });
  return true;
}
async function recordSignInFailure(scope, key) {
  if (process.env.NODE_ENV === 'test') return;
  await loginLockoutService.recordFailure(getDb(), scope, key);
}
async function recordSignInSuccess(scope, key) {
  if (process.env.NODE_ENV === 'test') return;
  await loginLockoutService.recordSuccess(getDb(), scope, key);
}

// Closes S11 (Roadmap v2 Phase G2, docs/SYSTEM_AUDIT_2026-07-16.md) — the three
// password-change routes and the public /api/institutions proxy previously had
// no rate limiting at all. (A signupLimiter used to be declared here too; it
// was removed along with the entire public signup flow — see cirl.js's git
// history for that route if it's ever needed again.)
const institutionsLimiter = makeRateLimiter('Too many requests. Please wait 15 minutes and try again.');
// Map-location preview (Add/Edit Partnership form). Its own instance, and a
// per-minute window rather than makeRateLimiter's 10-per-15-minutes: one
// person adding a few partnerships legitimately triggers several previews,
// while the geocoding service itself already caps outbound provider traffic
// at 1 request/second and caches repeats.
const geocodePreviewLimiter = process.env.NODE_ENV === 'test'
  ? (req, res, next) => next()
  : rateLimit({
    windowMs: 60 * 1000,
    limit: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many location lookups. Please wait a minute and try again.' }
  });
// Global header search (Administrator/CIRL Staff). Per-minute like geocodePreviewLimiter above, not the 10-per-15-min
// makeRateLimiter shape — this is typed-search-with-debounce traffic from one person actively using the feature, not
// an occasional form action.
const searchLimiter = process.env.NODE_ENV === 'test'
  ? (req, res, next) => next()
  : rateLimit({
    windowMs: 60 * 1000,
    limit: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many searches. Please wait a moment and try again.' }
  });
// Live lockout-countdown polling (2026-10) — read-only, never an attempt, but still a public, unauthenticated
// endpoint an abusive client could otherwise hammer; per-minute like searchLimiter above, not the 10-per-15-
// min makeRateLimiter shape, since one real locked-out browser polls this every few seconds while counting
// down.
const lockoutStatusLimiter = process.env.NODE_ENV === 'test'
  ? (req, res, next) => next()
  : rateLimit({
    windowMs: 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please wait a moment and try again.' }
  });
const adminPasswordLimiter = makeRateLimiter('Too many requests. Please wait 15 minutes and try again.');
const personnelPasswordLimiter = makeRateLimiter('Too many requests. Please wait 15 minutes and try again.');
const partnerPasswordLimiter = makeRateLimiter('Too many requests. Please wait 15 minutes and try again.');
const staffPasswordLimiter = makeRateLimiter('Too many requests. Please wait 15 minutes and try again.');

// ── VIEW ENGINE ──────────────────────────────────────────────────────────────
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// ── MIDDLEWARE ────────────────────────────────────────────────────────────────
// Render (and most PaaS hosts) terminate TLS at a proxy in front of the app, so
// Express needs to trust its X-Forwarded-Proto header — otherwise req.protocol
// always reads "http" and secure (HTTPS-only) session cookies never get set,
// breaking login in production.
app.set('trust proxy', 1);
// 2026-09-22 perf fix: gzip every response (HTML pages, CSS/JS/JSON) — none of it was
// compressed before. GET /api/realtime/stream (the EventSource below) is explicitly
// excluded: it's a long-lived SSE connection that pushes events one at a time with no
// res.flush() after each write, so anything compression buffered would just sit there
// undelivered until the connection eventually closes instead of arriving live.
app.use(compression({
  filter: (req, res) => req.path === '/api/realtime/stream' ? false : compression.filter(req, res)
}));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
// 2026-09-22 perf fix: neither of these set a Cache-Control header before now, so a
// browser revalidated EVERY css/js/font/image on EVERY full-page navigation (this app
// has no client-side router — every sidebar click is a fresh page load) — dozens of
// round-trips per click on top of the page's own request, compounding the session-
// revalidation lag fixed above. /velzon/assets is the Velzon theme's vendor libraries,
// which never change day to day in this project, so it can cache long; /public is this
// app's own CSS/JS, touched far more often, so it gets a short cache just long enough to
// eliminate repeat round-trips within one browsing session without risking a stale asset
// surviving past the next deploy for very long.
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '10m' }));
app.use('/velzon/assets', express.static(path.join(__dirname, 'assets'), { maxAge: '1d' }));
if (!process.env.SESSION_SECRET) {
  console.warn('⚠️  SESSION_SECRET is not set in .env — using an insecure generated fallback for this run only.');
}
const sessionStore = process.env.NODE_ENV === 'test'
  ? new session.MemoryStore()
  : MongoStore.create({
      clientPromise: getClientPromise(),
      collectionName: 'sessions',
      autoRemove: 'native'
    });
app.use(session({
  store: sessionStore,
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: true,
  saveUninitialized: false,
  rolling: true,   // reset expiry on each request
  cookie: {
    maxAge: SESSION_IDLE_TIMEOUT_MS,
    httpOnly: true,
    sameSite: 'lax',
    // 2026-09-06 security hardening (Finding #8): was opt-in to secure
    // (only true on an exact NODE_ENV==='production' match) — a
    // misconfigured deploy where NODE_ENV is unset or misspelled would
    // silently send the session cookie over plain HTTP. A NODE_ENV-based
    // boolean here turned out to be the wrong tool regardless of which way
    // it defaulted — `npm start` (package.json) never sets NODE_ENV at all,
    // so a plain `secure: true`-by-default broke local HTTP development
    // outright (a real browser silently refuses to store a Secure cookie
    // over http://, confirmed live: login appeared to succeed server-side
    // but every following request had no session at all). 'auto' is
    // express-session's own built-in answer to exactly this: it sets
    // Secure per-request from the connection's actual security (req.secure,
    // which already respects `trust proxy`/X-Forwarded-Proto, set above) —
    // secure automatically once Render's real HTTPS termination is in
    // front of it, plain over any non-TLS connection (local dev, and
    // supertest's in-process test requests) with no environment-variable
    // guessing involved at all.
    secure: 'auto'
  }
}));
app.use(passport.initialize());
app.use(passport.session());
// Audit Trail request context: lets logActivity() record the client IP / User-Agent for EVERY action,
// not only the login/logout call sites that pass them explicitly (services/auditContext.js).
app.use(auditContext.middleware(getClientIp, getClientUserAgent));

// ── SESSION LIVE-REVALIDATION ─────────────────────────────────────────────────
// req.session.user is a snapshot taken at login. Without this, deactivating,
// deleting, or demoting a user in User Management has no effect on a session
// that's already logged in — the old snapshot keeps granting access until it
// happens to expire or the user manually logs out. Re-check against the real
// users record so a revoked/changed account takes effect quickly, not up to
// 2 hours later.
//
// 2026-09-22 perf fix: this used to re-run on EVERY request, adding a full
// MongoDB round-trip (often the dominant cost of a page load on Atlas's
// network latency) to every single page navigation, noticeably laggy when
// clicking between pages. Throttled to once per REVALIDATE_INTERVAL_MS per
// session instead — still catches a revoked/edited account within a few
// seconds (nowhere near the old 2-hour session-expiry fallback), just not on
// literally every click.
// 0 under NODE_ENV=test (same precedent as the rate limiters above) — a real Jest run needs the
// session-version revocation check (2026-10 authentication hardening, added below) to be observable on the
// very next request, not after a real 15-second wait; production behavior (the throttle itself) is
// untouched.
const REVALIDATE_INTERVAL_MS = process.env.NODE_ENV === 'test' ? 0 : 15000;
app.use(async (req, res, next) => {
  if (!req.session || !req.session.user) return next();
  const now = Date.now();
  if (req.session.revalidatedAt && now - req.session.revalidatedAt < REVALIDATE_INTERVAL_MS) return next();
  try {
    const db = getDb();
    const dbUser = await db.collection('users').findOne(
      { id: req.session.user.id },
      { projection: { password: 0 } }
    );
    if (!dbUser || dbUser.status === 'Inactive') {
      return req.session.destroy(() => {
        res.clearCookie('connect.sid');
        res.redirect('/');
      });
    }
    // Session-version revocation (2026-10 authentication hardening): a password change / admin password
    // reset / admin email change bumps the user document's sessionVersion, but has no way to reach any
    // OTHER already-open session for that account directly (express-session's MemoryStore has no index by
    // user id to look sessions up by). This revalidation cycle — which already re-fetches the real user
    // document on a short interval for the role/status checks below — is reused as that reach: a session
    // whose own stored version no longer matches the account's current one is stale and gets the same
    // destroy-and-redirect treatment as a deactivated account. Both sides default to 0 when absent, so a
    // session/account created before this field existed is never spuriously treated as revoked.
    const currentSessionVersion = dbUser.sessionVersion || 0;
    if ((req.session.user.sessionVersion || 0) !== currentSessionVersion) {
      return req.session.destroy(() => {
        res.clearCookie('connect.sid');
        res.redirect('/');
      });
    }
    // Keep the session in sync with any admin-side edits (role, name, unit)
    // instead of only refreshing them at the next login.
    req.session.user.role = dbUser.role;
    req.session.user.name = dbUser.name;
    req.session.user.unit = dbUser.unit || '';
    req.session.user.activated = isActivated(dbUser);
    req.session.user.avatarUrl = avatarUrlFor(dbUser);
    req.session.revalidatedAt = now;
    next();
  } catch (err) {
    next(err);
  }
});

// ── ACCOUNT ACTIVATION GATE ───────────────────────────────────────────────────
// An account created through User Management starts with activated: false. Until its owner fills in the
// activation form (Department/College, Institution, Designation, Contact Number) the session can reach only the
// activation page and the few routes it needs — every other page redirects there and every other API call is
// refused, so nothing in the system is visible yet. Accounts created before this gate existed have no
// `activated` field at all and are treated as already activated.
const ACTIVATION_OPEN_PATHS = new Set(['/activate', '/api/activate', '/logout', '/api/me']);
app.use((req, res, next) => {
  const user = req.session && req.session.user;
  if (!user || user.activated !== false || ACTIVATION_OPEN_PATHS.has(req.path)) return next();
  if (req.path.startsWith('/api/') || req.get('X-Requested-With') === 'ciprms') {
    return res.status(403).json({ error: 'Please activate your account first.', code: 'ACTIVATION_REQUIRED' });
  }
  return res.redirect('/activate');
});

// Where the "CIPRMS" breadcrumb (and any other "home" link) of the signed-in user goes: Administrator → /dashboard,
// CIRL Staff → /staff/dashboard, College Dean and Partner → their Monitoring page. Several page templates are shared
// between roles (the Administrator's own views also render for Staff and College Dean), so a link written into the
// template can only be right for one of them — the page reads this instead.
app.use((req, res, next) => {
  res.locals.homeHref = req.session && req.session.user ? homeForRole(req.session.user.role) : '/';
  // The signed-in user's profile picture for the header / sidebar user box (the default picture until they upload one).
  res.locals.userAvatarUrl = avatarUrlFor(req.session && req.session.user);
  next();
});

// ── PASSPORT CONFIG ───────────────────────────────────────────────────────────
// `state: true` (2026-11 Google OAuth audit trail / cross-account rate-limiting investigation) — real,
// significant finding: this was NOT previously set, anywhere. passport-oauth2 decides its state-store
// ONCE, here at strategy construction, regardless of anything passed to passport.authenticate() later per
// route — with no `state` option here, it silently used NullStore, whose verify() unconditionally calls
// back `(null, true)` for ANY state value or none at all (confirmed by reading
// node_modules/passport-oauth2/lib/state/null.js). In practice this meant the Google sign-in flow had NO
// real CSRF/state protection: nothing tied a callback's `code` to the specific browser session that
// started that specific OAuth flow, leaving the door open to a login-CSRF attack (tricking a victim's
// browser into completing an attacker-initiated OAuth flow, binding the victim's session to the attacker's
// own Google identity). `state: true` switches this to passport-oauth2's own session-backed NonceStore: a
// random value is generated and stored in `req.session` when /auth/google redirects to Google, and the
// callback's own `state` query param must match it exactly — already express-session-backed, since this
// app already requires a session for everything else.
passport.use(new GoogleStrategy({
  clientID: process.env.GOOGLE_CLIENT_ID,
  clientSecret: process.env.GOOGLE_CLIENT_SECRET,
  state: true
},
  function (accessToken, refreshToken, profile, done) {
    return done(null, profile);
  }
));

passport.serializeUser(function (user, done) {
  done(null, user);
});

passport.deserializeUser(function (user, done) {
  done(null, user);
});

// ── RBAC MIDDLEWARE ───────────────────────────────────────────────────────────

/**
 * A guard that turns a request away normally redirects (to the login page, or to the caller's own home). A page script
 * that called the API with fetch() would then be handed that HTML page and fail to parse it, so scripts identify
 * themselves with X-Requested-With: ciprms (views' CIPRMS.api helper) and get a JSON 401/403 they can show instead.
 * Every other caller — page navigation, tests, anything else — keeps the redirect exactly as before.
 */
function denyAccess(req, res, status, redirectTo) {
  // Audit only the 403 (logged in, but this role is not allowed to do this) case, not every plain 401 — a 401
  // fires on ANY visit to a protected URL before signing in at all (a bookmark, a stale tab, a session that
  // expired during normal use), which is routine and would flood the Audit Trail with noise rather than
  // security-relevant signal (see the 2026-10-21 audit-logging investigation: "do not audit every harmless
  // request"). A 403 is a signed-in account actually attempting something its role forbids — the genuinely
  // actionable "forbidden RBAC action" case the Audit Trail should surface. Fire-and-forget: this guard runs
  // on the hot path of nearly every request, and must never add a database round-trip to an already-denied
  // request's latency or make the deny itself depend on the audit write succeeding.
  if (status === 403 && req.session && req.session.user) {
    // Extra try/catch beyond logActivity's own (rather than relying on it alone): denyAccess is a hot path hit
    // by nearly every forbidden request app-wide, and getDb() itself — called here, not inside logActivity —
    // throws synchronously if the DB handle somehow isn't ready; that must never propagate out of a guard
    // whose only job is to finish denying the request.
    try {
      const user = req.session.user;
      logActivity(getDb(), user, 'FORBIDDEN', `Forbidden: ${user.email} (${user.role}) attempted ${req.method} ${req.originalUrl}`,
        { category: 'Security', status: 'blocked', targetType: 'route', targetId: req.originalUrl, ip: getClientIp(req), userAgent: getClientUserAgent(req), requestId: req.sessionID || null, details: { method: req.method } });
    } catch (e) { console.error('denyAccess audit error:', e.message); }
  }
  if (req.get('X-Requested-With') === 'ciprms') {
    return res.status(status).json(status === 401
      ? { error: 'Your session has expired. Please sign in again.', code: 'UNAUTHENTICATED' }
      : { error: 'You do not have permission to do this.', code: 'FORBIDDEN' });
  }
  return res.redirect(redirectTo);
}

/**
 * Requires ANY authenticated user (any role).
 */
function requireAuth(req, res, next) {
  if (req.session && req.session.user) return next();
  return denyAccess(req, res, 401, '/');
}

/**
 * Requires Administrator OR Auth. Personnel role.
 */
function requirePersonnel(req, res, next) {
  const user = req.session && req.session.user;
  if (!user) return denyAccess(req, res, 401, '/');
  if (user.role === 'Administrator' || user.role === 'Auth. Personnel') return next();
  return denyAccess(req, res, 403, homeForRole(user.role));
}

/**
 * College Dean (backend role "Auth. Personnel") has a deliberately
 * reduced UI: Monitoring, Requests (Document Requests only) and Calendar.
 * This guard sits behind requirePersonnel on the pages that role does not
 * get — the Document Library (the Notifications page was reopened 2026-09-26) — and bounces ONLY an
 * Auth. Personnel session to its Monitoring home. (Settings/Profile and the
 * header Notifications bell ARE available to this role; there is no Dashboard
 * page at all — /personnel/dashboard is a plain redirect.)
 * Administrator still passes (requirePersonnel admits both roles) and every
 * shared API those pages call (notifications, profile, documents) is left
 * untouched, since Administrator/Staff/potential_partner use them too.
 */
function denyDepartmentPage(req, res, next) {
  const user = req.session && req.session.user;
  if (user && user.role === 'Auth. Personnel') return denyAccess(req, res, 403, homeForRole(user.role));
  return next();
}

/**
 * Requires Administrator, Auth. Personnel, or potential_partner — the roles
 * allowed to submit/edit/withdraw their own Partnership or Document
 * Requests. Staff is intentionally excluded: as of 2026-08-27 Staff no
 * longer submits requests at all (matching Administrator, who also only
 * reviews) — Staff's request authority is entirely on the reviewer side
 * (REQUEST_REVIEWER_ROLES / requireStaffAccess on the Approve/Reject/
 * Fulfill routes below), not the submitter side gated here.
 */
function requireRequester(req, res, next) {
  const user = req.session && req.session.user;
  if (!user) return denyAccess(req, res, 401, '/');
  if (['Administrator', 'Auth. Personnel', 'potential_partner'].includes(user.role)) return next();
  return denyAccess(req, res, 403, homeForRole(user.role));
}

/**
 * POST /api/requests ONLY (2026-11 institution-initiated flow): everything requireRequester allows,
 * PLUS Staff — but ONLY for an actual institution-initiated submission (initiatedBy: 'institution' in the
 * body), so Staff's general "no longer submits Partnership Requests" restriction (2026-08-27) stays intact
 * for a normal self-submission; only this one new addressed-to-a-partner shape is let through. Administrator
 * already had POST /api/requests access via requireRequester, regardless of shape — unaffected either way.
 * Deliberately NOT used on /edit, /submit, /withdraw, delete, or document-requests — Admin/Staff's
 * authority here is "start it only"; review/approval already runs through requireStaffAccess elsewhere,
 * and the partner never approves anything.
 */
function requireRequesterOrInstitutionInitiator(req, res, next) {
  const user = req.session && req.session.user;
  if (!user) return denyAccess(req, res, 401, '/');
  if (['Administrator', 'Auth. Personnel', 'potential_partner'].includes(user.role)) return next();
  if (user.role === 'Staff' && req.body && req.body.initiatedBy === 'institution') return next();
  return denyAccess(req, res, 403, homeForRole(user.role));
}

/**
 * Chained AFTER requireRequester on the Partnership Request routes (/api/requests: create, edit a draft,
 * submit a draft, delete a draft, withdraw). requireRequester also admits College Dean (backend role
 * "Auth. Personnel") because the Document Request routes share it — but College Dean no longer has a
 * Partnership Request workflow (its page and form were removed; Document Requests are all it submits), so
 * the API is closed to it here on the server rather than left to a hidden button. A JSON 403, not a
 * redirect: this is an API refusal. Administrator and Partner pass unchanged; Staff never reaches this
 * (requireRequester already redirects it).
 *
 * One exception (2026-09-26): a College Dean may CREATE a College Partnership Report — a copy of an MOA/MOU its
 * college already signed with another institution without going through CIRL (POST /api/requests with
 * isCollegeReport: true). Every other Partnership Request route stays closed to it.
 */
function denyCollegeStaffPartnershipRequests(req, res, next) {
  const user = req.session && req.session.user;
  if (user && user.role === 'Auth. Personnel') {
    if (req.method === 'POST' && req.path === '/api/requests' && req.body && req.body.isCollegeReport === true) return next();
    return res.status(403).json({ error: 'College Dean cannot submit Partnership Requests. Use a Document Request instead.' });
  }
  return next();
}

/**
 * Requires Administrator role only.
 */
function requireAdmin(req, res, next) {
  const user = req.session && req.session.user;
  if (!user) return denyAccess(req, res, 401, '/');
  if (user.role === 'Administrator') return next();
  // Non-admin users get redirected to their own dashboard
  return denyAccess(req, res, 403, homeForRole(user.role));
}

/**
 * Requires the potential_partner role only (external orgs applying for partnership).
 */
function requirePartner(req, res, next) {
  const user = req.session && req.session.user;
  if (!user) return denyAccess(req, res, 401, '/');
  if (user.role === 'potential_partner') return next();
  return denyAccess(req, res, 403, homeForRole(user.role));
}

/**
 * Requires Administrator, Auth. Personnel, potential_partner, OR Staff — i.e.
 * anyone allowed to upload/OCR a document, each scoped to their own uploads
 * (see OWN_SCOPE_ROLES/SELF_UPLOAD_ONLY_ROLES below).
 */
function requireUploader(req, res, next) {
  const user = req.session && req.session.user;
  if (!user) return denyAccess(req, res, 401, '/');
  if (['Administrator', 'Auth. Personnel', 'potential_partner', 'Staff'].includes(user.role)) return next();
  return denyAccess(req, res, 403, homeForRole(user.role));
}

/**
 * Requires Administrator OR Staff role. Mirrors requirePersonnel's
 * dual-role convention: Staff gets its own full `/staff/*` page namespace
 * reusing the same shared Administrator templates (dashboard/registry/
 * reports/calendar/lifecycle/documents/notifications/users/requests) via
 * the sidebarPartial override, the same pattern already used for Auth.
 * Personnel. As of the 2026-08-27 full-parity revision this gates most
 * mutation routes too (Partnerships, Requests, Users) — Administrator and
 * Staff are equals everywhere except: Calendar create/edit/delete (stays
 * requireAdmin — Staff is explicitly view-only there, unchanged by this
 * revision), plus, as of the 2026-09-14 Staff-Calendar-parity change, Staff
 * now shares full Calendar create/edit/delete with Administrator too (see
 * POST/PATCH/DELETE /api/calendarevents below) — the org-wide Google
 * Calendar integration config (requireAdmin — connecting/disconnecting the
 * shared account) remains Administrator-only, and any operation targeting
 * an Administrator account or granting the Administrator role (explicit
 * in-handler checks in the Users routes — a privilege-escalation guard,
 * not a gap) is unaffected.
 */
function requireStaffAccess(req, res, next) {
  const user = req.session && req.session.user;
  if (!user) return denyAccess(req, res, 401, '/');
  if (user.role === 'Administrator' || user.role === 'Staff') return next();
  return denyAccess(req, res, 403, homeForRole(user.role));
}

/**
 * Requires Administrator OR LAU role (2026-10) — LAU is a read-only Partnership Request monitoring role.
 * Mirrors requirePersonnel/requireStaffAccess's dual-role convention: Administrator can always reach a
 * role-specific page too. LAU has no write authority over the Partnership Request workflow itself — it is
 * deliberately never added to REQUEST_REVIEWER_ROLES, requireStaffAccess, requireRequester, or
 * requireUploader (which also gate Document Request review, draft/request creation, and document-
 * library/OCR writes respectively). The two narrow, read-only exceptions that admit it are
 * REQUEST_VIEW_ALL_ROLES (full Partnership Request visibility, see GET /api/requests below) and
 * requireFileAccess (its own supporting-document attachments, see GET /uploads/documents/:filename below)
 * — both additive and read-only, not broadening either shared gate itself.
 *
 * LAU Internal Review Uploads (2026-11) is the one deliberate exception to "no write authority": LAU may
 * submit its own internal review (a revised document / notes / status, never the requester's own request
 * fields) via requireLauOnly below — a separate, narrower guard, not a relaxation of requireLau itself.
 */
function requireLau(req, res, next) {
  const user = req.session && req.session.user;
  if (!user) return denyAccess(req, res, 401, '/');
  if (user.role === 'Administrator' || user.role === 'LAU') return next();
  return denyAccess(req, res, 403, homeForRole(user.role));
}

/**
 * Requires LAU specifically (NOT Administrator — unlike every other requireX guard's dual-role
 * convention). LAU Internal Review Uploads (2026-11) is scoped to the LAU role alone per the feature
 * request: Administrator/Staff review what LAU submits, they do not submit it themselves through this
 * route. Administrator already has every other avenue to act on a Partnership Request (PATCH
 * /api/requests/:id, POST /api/requests/:id/documents) — this route is deliberately not a third one.
 */
function requireLauOnly(req, res, next) {
  const user = req.session && req.session.user;
  if (!user) return denyAccess(req, res, 401, '/');
  if (user.role === 'LAU') return next();
  return denyAccess(req, res, 403, homeForRole(user.role));
}

/**
 * Partnership Request Communication Channels (2026-11): the "Internal (LAU)" section is now a two-way
 * conversation between LAU and Administrator/Staff, not LAU submitting one-sided reviews for reviewers to
 * read — so POST /api/requests/:id/lau-review itself is now open to either side. Still never the
 * request's own submitter (Partner/College Dean): REQUEST_REVIEWER_ROLES is Administrator+Staff, deliberately
 * NOT REQUEST_VIEW_ALL_ROLES (which would also admit... nothing else here, but keeps this guard scoped to
 * exactly the two roles meant to post internal entries, independent of any future addition to the view-all set).
 */
function requireLauOrReviewer(req, res, next) {
  const user = req.session && req.session.user;
  if (!user) return denyAccess(req, res, 401, '/');
  if (user.role === 'LAU' || REQUEST_REVIEWER_ROLES.includes(user.role)) return next();
  return denyAccess(req, res, 403, homeForRole(user.role));
}

// ── HELPER: role → home URL ───────────────────────────────────────────────────
function homeForRole(role) {
  if (role === 'Administrator') return '/dashboard';
  if (role === 'Auth. Personnel') return '/personnel/monitoring';
  if (role === 'potential_partner') return '/partner/monitoring'; // Partner has no Dashboard — Monitoring is its home
  if (role === 'LAU') return '/lau/monitoring'; // LAU (2026-10, read-only monitoring role) has no Dashboard either — same pattern as Partner above. Without this explicit branch LAU would silently fall into the `/staff/dashboard` default below, which it has no permission to reach.
  return '/staff/dashboard';
}

// ── HELPER: account activation ────────────────────────────────────────────────
// Only an explicit `activated: false` (set by POST /api/users) means "not yet activated" — older accounts
// never had the field and keep full access.
function isActivated(userDoc) {
  return !!userDoc && userDoc.activated !== false;
}
// ── HELPER: profile picture ───────────────────────────────────────────────────
// Which picture an account shows, in order: the photo its owner uploaded here (Settings → click the photo), else the
// profile photo of their Google account (googleAvatarUrl — saved at every "Continue with Google" sign-in, so it also
// shows after later email/password logins), else the default avatar from /images/default-avatar.jpg.
const DEFAULT_AVATAR_URL = '/images/default-avatar.jpg';
function avatarUrlFor(userDoc) {
  if (!userDoc) return DEFAULT_AVATAR_URL;
  if (userDoc.avatarUrl) return userDoc.avatarUrl;
  if (userDoc.googleAvatarUrl) return userDoc.googleAvatarUrl;
  return DEFAULT_AVATAR_URL;
}
// The profile photo URL from a Google sign-in, or null when the account has none. Only an https URL on Google's own
// photo host is accepted, since it is written into <img src> on every page. Google hands out a 96px thumbnail
// ("…=s96-c"); a 256px one is requested instead so it stays sharp on the Settings page.
function googlePhotoUrlFrom(googleProfile) {
  if (!googleProfile) return null;
  const raw = (Array.isArray(googleProfile.photos) && googleProfile.photos[0] && googleProfile.photos[0].value)
    || (googleProfile._json && googleProfile._json.picture)
    || (googleProfile._json && googleProfile._json.avatar_url)
    || (typeof googleProfile.picture === 'string' ? googleProfile.picture : null);
  if (typeof raw !== 'string') return null;
  let url;
  try { url = new URL(raw); } catch (e) { return null; }
  if (url.protocol !== 'https:') return null;
  if (!/(^|\.)(googleusercontent\.com|ggpht\.com|google\.com|gravatar\.com)$/i.test(url.hostname)) return null;

  let str = url.toString();
  if (/=s\d+(-c)?$/i.test(url.pathname)) {
    return url.origin + url.pathname.replace(/=s\d+(-c)?$/i, '=s256-c') + url.search;
  }
  if (/=s\d+(-c)?$/i.test(str)) {
    return str.replace(/=s\d+(-c)?$/i, '=s256-c');
  }
  if (url.searchParams.has('sz')) {
    url.searchParams.set('sz', '256');
    return url.toString();
  }
  return str;
}
// Where a freshly signed-in user lands: the activation form until the account is activated, their home after.
function landingFor(userDoc) {
  return isActivated(userDoc) ? homeForRole(userDoc.role) : '/activate';
}

// ── HELPER: role → user-visible label ──────────────────────────────────────────
// The stored / RBAC role VALUES never change — sessions, the users collection, every
// permission check, API payloads, <option value="…"> and role filters keep "Staff",
// "Auth. Personnel" and "potential_partner". Only what people SEE is renamed:
//   Staff             → "CIRL Staff"
//   Auth. Personnel   → "College Dean"   (shown earlier as "Department/Colleges")
//   potential_partner → "Partner"
const ROLE_LABELS = { 'Staff': 'CIRL Staff', 'Auth. Personnel': 'College Dean', 'potential_partner': 'Partner' };
const PREVIOUS_COLLEGE_STAFF_LABEL = 'Department/Colleges'; // stored in some audit text written between the two renames
const EARLIER_COLLEGE_LABEL = 'College Staff';               // what the role was called before "College Dean" — may be in older stored text
function displayRoleName(role) {
  return Object.prototype.hasOwnProperty.call(ROLE_LABELS, role) ? ROLE_LABELS[role] : role;
}
// Free text that already embeds a role name — e.g. an audit-trail entry such as
// "User created: X (Auth. Personnel)" or "User updated: X — role: Staff, status: …".
// Display-time only: the stored text is never rewritten. Idempotent.
function displayRoleText(text) {
  if (typeof text !== 'string') return text;
  return text
    .split('Auth. Personnel').join(ROLE_LABELS['Auth. Personnel'])
    .split(PREVIOUS_COLLEGE_STAFF_LABEL).join(ROLE_LABELS['Auth. Personnel'])
    .split(EARLIER_COLLEGE_LABEL).join(ROLE_LABELS['Auth. Personnel'])
    .replace(/\(Staff\)/g, '(' + ROLE_LABELS['Staff'] + ')')
    .replace(/\brole: Staff\b/g, 'role: ' + ROLE_LABELS['Staff']);
}
function formatRole(role) {
  return displayRoleName(role) || '';
}

// ── PUBLIC ROUTES ─────────────────────────────────────────────────────────────
app.get('/', async (req, res) => {
  // Already logged in → bounce to appropriate dashboard
  if (req.session && req.session.user) {
    return res.redirect(homeForRole(req.session.user.role));
  }
  // Passive IP-lockout check (2026-10 live countdown) — a plain page view is never an attempt, so this reads
  // status only (getLockoutStatus, never checkSignInLockout's audit log / recordFailure side effects). Keeps
  // the live countdown visible across a refresh or a new tab: without this, only the render that FIRST
  // tripped the lockout ever carried lockedUntil, and a refreshed bare login page would look fully normal
  // even while still locked, inviting another attempt that would just 429 again. Bypassed under
  // NODE_ENV=test for the same reason every other lockout check already is.
  let lockedUntil;
  if (process.env.NODE_ENV !== 'test') {
    const ip = getClientIp(req);
    const status = await loginLockoutService.getLockoutStatus(getDb(), 'ip', ip);
    if (status.locked) lockedUntil = status.lockedUntil.toISOString();
  }
  res.render('index', {
    activePage: '',
    error: lockedUntil ? loginLockoutService.lockoutMessage(Math.ceil((new Date(lockedUntil).getTime() - Date.now()) / 1000)) : undefined,
    lockedUntil,
    // set by the Settings pages after a password change, which ends the session
    notice: req.query.passwordChanged === '1' ? 'Your password was changed. Please log in again with your new password.' : undefined,
    // set by public/js/ciprms-idle-logout.js after an automatic sign-out
    timedOut: req.query.timeout === '1'
  });
});

// ── GOOGLE AUTH ROUTES ────────────────────────────────────────────────────────

// Builds this route's own public callback URL. 2026-10 authentication hardening: previously derived entirely
// from the incoming request's own Host header (and X-Forwarded-Proto) — a value a direct, un-proxied client
// can set to anything, including when trust-proxy's one trusted hop isn't actually what's in front of this
// process in some future deployment topology. APP_BASE_URL (already defined in render.yaml and already used
// by services/emailService.js for the exact same "the one trustworthy public address of this deployment"
// purpose) is the only source trusted for it.
//
// Corrected 2026-10 Phase 1.1: the original version fell back to Host-derived logic whenever APP_BASE_URL
// was simply unset, with no check on WHERE that was happening — a misconfigured production deploy that
// forgot to set it would silently keep accepting attacker-controlled Host/X-Forwarded-Proto headers to build
// a real OAuth callback URL. In production (NODE_ENV=production), a missing or invalid APP_BASE_URL now
// fails the request instead of falling back to those headers; local development may still use the existing
// Host-derived fallback (see the NODE_ENV check further below for exactly which value gates this, and why).
// Never logs the actual header/URL values — only that configuration is missing or malformed.
function publicBaseUrl(req) {
  const configured = process.env.APP_BASE_URL;
  if (configured) {
    const trimmed = configured.replace(/\/+$/, '');
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return trimmed;
    } catch (e) { /* falls through to the invalid-configuration error below */ }
    console.error('❌ APP_BASE_URL is set but is not a valid absolute http(s) URL — refusing to fall back to request headers.');
    throw new Error('Public base URL is misconfigured.');
  }
  // Deny-lists 'production' rather than allow-listing 'development'/'test' (the pattern db.js's own
  // MONGO_URI fallback uses) — confirmed directly that this project's actual local `node cirl.js` runs have
  // NODE_ENV UNSET (not 'development'): render.yaml is the only place NODE_ENV=production is ever set, so
  // an allow-list would misidentify a normal local run as "production" and break local OAuth testing
  // whenever APP_BASE_URL happens to be unset, the exact opposite of this requirement. db.js's allow-list
  // gets away with the stricter shape only because its fallback is rarely exercised in practice (this
  // project's .env always carries a real MONGO_URI); this one is hit on every single OAuth attempt, so
  // getting the local-dev case wrong here is immediately disruptive, not a rare edge case.
  if (process.env.NODE_ENV === 'production') {
    console.error('❌ APP_BASE_URL is not set and NODE_ENV is production — refusing to derive a public URL from request headers in production.');
    throw new Error('Public base URL is not configured.');
  }
  // Local dev/test fallback only — unreachable once APP_BASE_URL is correctly set, and never reached at all
  // when NODE_ENV=production regardless of APP_BASE_URL's state.
  const host = req.get('host') || 'localhost:3000';
  if (host.includes('localhost') || host.includes('127.0.0.1')) return `http://${host}`;
  const protocol = req.headers['x-forwarded-proto'] || req.protocol;
  return `${protocol}://${host}`;
}

// GOOGLE_CALLBACK_URL (2026-12, system-administrator recommendation): an explicit, full override for the
// OAuth callback specifically — takes precedence over everything below when set, so the callback can be
// pointed at a different address than APP_BASE_URL's own (e.g. during a domain migration) without any
// source change, just an env var. When unset (the default — nothing about this is required), behavior is
// IDENTICAL to before this existed: derived from APP_BASE_URL (already shared with services/emailService.js
// for the exact same "public address of this deployment" purpose), with the same local-dev Host-derived
// fallback. `CALLBACK_URL` (an older .env entry) was never actually read anywhere in this codebase — verified
// by a full-repo search — and has been removed from .env.example as stale/misleading; GOOGLE_CALLBACK_URL is
// the real, working mechanism now.
function getCallbackUrl(req) {
  const explicit = process.env.GOOGLE_CALLBACK_URL;
  if (explicit) {
    const trimmed = explicit.trim().replace(/\/+$/, '');
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return trimmed;
    } catch (e) { /* falls through to the error below */ }
    console.error('❌ GOOGLE_CALLBACK_URL is set but is not a valid absolute http(s) URL — refusing to fall back silently.');
    throw new Error('Google OAuth callback URL is misconfigured.');
  }
  return `${publicBaseUrl(req)}/auth/google/callback`;
}

// Startup-time check (2026-12, requirement: "validate the callback URL during application initialization
// where appropriate") — GOOGLE_CALLBACK_URL is optional, so an unset value is never an error; a SET-but-
// invalid value is caught here too, immediately and visibly at boot, rather than only the first time someone
// actually clicks "Sign in with Google" (getCallbackUrl()'s own per-request check above still applies
// regardless — this is a non-fatal, early warning, not a replacement for it, consistent with every other
// Google integration in this app being optional/degrading gracefully rather than blocking startup).
function validateGoogleCallbackUrlAtStartup() {
  const explicit = process.env.GOOGLE_CALLBACK_URL;
  if (!explicit) return;
  const trimmed = explicit.trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('not http(s)');
    console.log(`✓ GOOGLE_CALLBACK_URL is set and valid: ${trimmed}`);
  } catch (e) {
    console.error(`⚠️  GOOGLE_CALLBACK_URL is set but is not a valid absolute http(s) URL — Google sign-in will fail until this is corrected (current value is not logged).`);
  }
}
// Exported for focused unit tests (same pattern as app.calculateDaysRemaining etc. below) — these take a
// plain {headers, get, protocol} req-like object, no real HTTP request needed.
app.getCallbackUrl = getCallbackUrl;
app.publicBaseUrl = publicBaseUrl;

// Shares the exact same progressive lockout as POST /login (checkSignInLockout/recordSignInFailure/
// recordSignInSuccess, services/loginLockoutService.js) — 2026-11 Google-only sign-in / progressive rate
// limiting. The IP scope is checked before Google is ever contacted (restarting the OAuth flow, or
// repeatedly invoking the callback, cannot bypass a lockout already in effect for that IP); the account
// scope — keyed by the Google profile's own e-mail, the SAME normalized key /login's account scope uses —
// is checked as soon as the callback has an e-mail to check, before the allowlist DB lookup even runs.
// Full Audit Trail coverage for Google sign-in (2026-11 Google OAuth audit trail / cross-account rate
// limiting fix) — this route previously called logActivity() nowhere at all: neither a successful nor a
// failed Google sign-in, nor a Google-triggered lockout, ever reached the Audit Trail, only
// console.log/warn/error. Every branch below now writes exactly one row, reusing the SAME action types
// (LOGIN_SUCCESS/LOGIN_FAILED/LOGIN_BLOCKED) the password flow already uses — so an Administrator reviewing
// "all failed logins" sees both methods together — distinguished by a new `details.method: 'google'` field,
// plus two new, purely informational action types (GOOGLE_AUTH_INITIATED/GOOGLE_AUTH_CALLBACK) for the two
// non-outcome events the brief also asks for. Never logs an authorization code, access/refresh token, or
// any other credential — only the already-public-to-the-attempt e-mail, IP, and user-agent, matching every
// other Authentication-category row in this file.
app.get('/auth/google', async (req, res, next) => {
  const ip = getClientIp(req);
  const userAgent = getClientUserAgent(req);
  const requestId = req.sessionID || null;
  if (await checkSignInLockout(req, res, 'ip', ip, null, 'google')) return;
  let callbackUrl;
  try {
    callbackUrl = getCallbackUrl(req);
  } catch (configErr) {
    // publicBaseUrl()'s own console.error already logged the sanitized specifics — this is the safe,
    // generic response for the person who clicked "Sign in with Google", never the config detail itself.
    return res.status(500).render('index', { activePage: '', error: 'Sign-in is temporarily unavailable. Please try again shortly or contact the CIRL Administrator.' });
  }
  console.log(`[AUTH] Redirecting to Google with callback URL: ${callbackUrl}`);
  await logActivity(getDb(), null, 'GOOGLE_AUTH_INITIATED', 'Google sign-in initiated',
    { category: 'Authentication', targetType: 'login_attempt', ip, userAgent, requestId, details: { method: 'google' } });
  passport.authenticate('google', {
    scope: ['profile', 'email'],
    callbackURL: callbackUrl
  })(req, res, next);
});

app.get('/auth/google/callback', async (req, res, next) => {
  const ip = getClientIp(req);
  const userAgent = getClientUserAgent(req);
  const requestId = req.sessionID || null;
  const db = getDb();
  if (await checkSignInLockout(req, res, 'ip', ip, null, 'google')) return;
  let callbackUrl;
  try {
    callbackUrl = getCallbackUrl(req);
  } catch (configErr) {
    return res.status(500).render('index', { activePage: '', error: 'Sign-in is temporarily unavailable. Please try again shortly or contact the CIRL Administrator.' });
  }
  await logActivity(db, null, 'GOOGLE_AUTH_CALLBACK', 'Google OAuth callback received',
    { category: 'Authentication', targetType: 'login_attempt', ip, userAgent, requestId, details: { method: 'google' } });

  passport.authenticate('google', {
    failureRedirect: '/',
    callbackURL: callbackUrl
  }, async function (err, googleUser, info) {
    // Invalid/expired OAuth state, a denied/failed token exchange, or any other passport-level failure —
    // counted the same as a failed password attempt (brief: "invalid OAuth state and failed callbacks").
    // No CIPRMS account is identified yet at this point, so only the IP scope can be charged, and the
    // audit row's targetId stays null — there is no attempted identifier to record, unlike every branch
    // below this one that at least has a submitted e-mail.
    if (err) {
      console.error('❌ OAuth Error:', err.message);
      await Promise.all([
        recordSignInFailure('ip', ip),
        logActivity(db, null, 'LOGIN_FAILED', 'Failed Google sign-in (invalid OAuth state or callback error)',
          { category: 'Authentication', status: 'failure', targetType: 'login_attempt', ip, userAgent, requestId, details: { method: 'google', reason: 'oauth_error' } })
      ]);
      return next(err);
    }
    if (!googleUser) {
      console.warn('⚠️  No user returned from OAuth');
      await Promise.all([
        recordSignInFailure('ip', ip),
        logActivity(db, null, 'LOGIN_FAILED', 'Failed Google sign-in (denied consent or no profile returned)',
          { category: 'Authentication', status: 'failure', targetType: 'login_attempt', ip, userAgent, requestId, details: { method: 'google', reason: 'oauth_denied_or_failed' } })
      ]);
      return res.redirect('/');
    }

    try {
      const googleEmail = (googleUser.emails && googleUser.emails[0])
        ? googleUser.emails[0].value.trim().toLowerCase()
        : null;

      if (!googleEmail) {
        await Promise.all([
          recordSignInFailure('ip', ip),
          logActivity(db, null, 'LOGIN_FAILED', 'Failed Google sign-in (Google profile has no e-mail)',
            { category: 'Authentication', status: 'failure', targetType: 'login_attempt', ip, userAgent, requestId, details: { method: 'google', reason: 'no_google_email' } })
        ]);
        return res.render('index', { activePage: '', error: 'Google account has no email. Please use a different login method.' });
      }

      const accountKey = loginLockoutService.normalizeAccountKey(googleEmail);
      if (await checkSignInLockout(req, res, 'account', accountKey, googleEmail, 'google')) return;

      // Google's own email_verified claim (2026-10 authentication hardening) — Google allows signing in
      // with an email address it has NOT itself confirmed belongs to this account (e.g. a freshly-added,
      // not-yet-confirmed secondary address). Trusting an unverified claim here would let someone assert an
      // email they don't actually control, including a real CIPRMS user's address, to try sliding through
      // the allowlist lookup below as that person. Counted the same as any other pre-allowlist Google
      // failure (ip AND account scope — this is a real, specific targeted email, not an anonymous probe).
      if (googleUser.emails[0].verified !== true) {
        await Promise.all([
          recordSignInFailure('ip', ip), recordSignInFailure('account', accountKey),
          logActivity(db, null, 'LOGIN_FAILED', `Failed Google sign-in for ${googleEmail} (email_not_verified)`,
            { category: 'Authentication', status: 'failure', targetType: 'login_attempt', targetId: googleEmail, ip, userAgent, requestId, details: { method: 'google', reason: 'email_not_verified' } })
        ]);
        return res.render('index', { activePage: '', error: 'Your Google account email could not be verified. Please use a verified Google account or contact the CIRL Administrator.' });
      }

      // Strict allowlist (2026-09-05): Google/CSPC authentication only proves
      // WHO the person is. It never determines WHETHER they may access
      // CIPRMS or WHAT role they hold — that authorization lives solely in
      // the CIPRMS `users` collection, created explicitly by an
      // Administrator/Staff via User Management. An authenticated identity
      // with no matching record here must be rejected outright: no account
      // is auto-created, no default role is assigned, and no session is
      // established.
      const dbUser = await db.collection('users').findOne({ email: googleEmail });

      if (!dbUser) {
        console.warn(`⚠️  Google login rejected — no authorized CIPRMS account for: ${googleEmail}`);
        await Promise.all([
          recordSignInFailure('ip', ip), recordSignInFailure('account', accountKey),
          logActivity(db, null, 'LOGIN_FAILED', `Failed Google sign-in for ${googleEmail} (account_not_found)`,
            { category: 'Authentication', status: 'failure', targetType: 'login_attempt', targetId: googleEmail, ip, userAgent, requestId, details: { method: 'google', reason: 'account_not_found' } })
        ]);
        return res.render('index', {
          activePage: '',
          error: 'Your account is not authorized to access CIPRMS. Please contact the CIRL Administrator to request an account.'
        });
      }

      if (dbUser.status === 'Inactive') {
        await Promise.all([
          recordSignInFailure('ip', ip), recordSignInFailure('account', accountKey),
          logActivity(db, dbUser, 'LOGIN_FAILED', `Failed Google sign-in for ${googleEmail} (account_disabled)`,
            { category: 'Authentication', status: 'failure', targetType: 'login_attempt', targetId: dbUser.email, ip, userAgent, requestId, details: { method: 'google', reason: 'account_disabled' } })
        ]);
        return res.render('index', { activePage: '', error: 'Your CIPRMS account is inactive. Please contact the CIRL Administrator.' });
      }

      // Update last login, and keep the Google profile photo current: saved when the Google account has one,
      // removed when it no longer does (so the account falls back to the default picture).
      const today = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      const googleAvatarUrl = googlePhotoUrlFrom(googleUser);
      await db.collection('users').updateOne({ email: googleEmail }, googleAvatarUrl
        ? { $set: { login: today, googleAvatarUrl } }
        : { $set: { login: today }, $unset: { googleAvatarUrl: '' } });
      if (googleAvatarUrl) dbUser.googleAvatarUrl = googleAvatarUrl; else delete dbUser.googleAvatarUrl;
      console.log(`✓ Google login: ${dbUser.name} (${dbUser.role})`);

      // Regenerate session to prevent fixation, then store user data
      req.session.regenerate((regenErr) => {
        if (regenErr) return next(regenErr);
        req.session.user = {
          id: dbUser.id,
          name: dbUser.name,
          email: dbUser.email,
          role: dbUser.role,
          unit: dbUser.unit || '',
          activated: isActivated(dbUser),
          avatarUrl: avatarUrlFor(dbUser),
          sessionVersion: dbUser.sessionVersion || 0 // see the revalidation middleware's own comment
        };
        req.session.save(async (saveErr) => {
          if (saveErr) return next(saveErr);
          await Promise.all([
            // Account scope only — NOT 'ip'. A shared/NAT IP (plausible on a campus network) is used by many
            // people; clearing the IP's own failure count on anyone's successful sign-in would let an
            // attacker credential-stuff a run of DIFFERENT accounts from that IP for free every time an
            // unrelated, legitimate colleague on the same IP happens to sign in. Proving control of ONE
            // account only ever vouches for that account, never for the IP itself.
            recordSignInSuccess('account', accountKey),
            logActivity(db, dbUser, 'LOGIN_SUCCESS', `Successful Google sign-in: ${dbUser.email}`,
              { category: 'Authentication', status: 'success', targetType: 'login_attempt', targetId: dbUser.email, ip, userAgent, requestId, details: { method: 'google' } })
          ]);
          console.log(`✓ Google login: ${dbUser.name} (${dbUser.role})`);
          return res.redirect(landingFor(dbUser));
        });
      });

    } catch (dbErr) {
      console.error('❌ DB error during Google login:', dbErr);
      return next(dbErr);
    }
  })(req, res, next);
});

// ── FORM LOGIN ────────────────────────────────────────────────────────────────
// Login-attempt audit logging (2026-10-21 investigation): every branch below now writes exactly one
// LOGIN_SUCCESS/LOGIN_FAILED entry, server-side only — nothing client-side reports a login outcome, closing
// the actual root cause this was investigated for: this route previously called logActivity() precisely
// nowhere, so neither a successful nor a failed sign-in ever reached the Audit Trail at all. Three attempts
// (fail, fail, succeed) write three real rows — none of the branches below share state or short-circuit a
// later one, so there is nothing here that could coalesce or suppress a legitimate attempt. The category is
// always 'Authentication'; the `reason` in `details` uses the safe, non-enumerating categories this
// investigation's brief asked for — never a message that would tell an attacker whether a given email is
// actually registered (the *response* text already didn't; the audit `reason` below is for the Administrator
// reviewing the trail, not shown to the person attempting to log in).
app.post('/login', async (req, res) => {
  const { username, password } = req.body;
  const db = getDb();
  const ip = getClientIp(req);
  const userAgent = getClientUserAgent(req);
  const requestId = req.sessionID || null;
  const attemptedId = safeLoginIdentifier(username);
  const accountKey = loginLockoutService.normalizeAccountKey(username);
  const audit = (status, reason, user, extraDetails) => logActivity(db, user || null, status === 'success' ? 'LOGIN_SUCCESS' : 'LOGIN_FAILED',
    status === 'success' ? `Successful login: ${user.email}` : `Failed login attempt${attemptedId ? ' for ' + attemptedId : ''} (${reason})`,
    { category: 'Authentication', status, targetType: 'login_attempt', targetId: user ? user.email : attemptedId, ip, userAgent, requestId, details: { reason, ...extraDetails } });
  // Counts a failure toward BOTH the IP and (when a usable identifier was submitted) this route's OWN
  // account scope — except google_account_only, which must never count here (see PASSWORD_ACCOUNT_SCOPE's
  // own comment above), and system_error, which is the server's own fault, not a signal about the attempt.
  const countableReasons = new Set(['validation_error', 'account_not_found', 'account_disabled', 'legacy_account_needs_reset', 'invalid_credentials']);
  const recordOutcome = (reason) => {
    if (reason && !countableReasons.has(reason)) return Promise.resolve();
    const scopes = [recordSignInFailure('ip', ip)];
    if (accountKey) scopes.push(recordSignInFailure(PASSWORD_ACCOUNT_SCOPE, accountKey));
    return Promise.all(scopes);
  };

  if (await checkSignInLockout(req, res, 'ip', ip, username)) return;
  if (accountKey && await checkSignInLockout(req, res, PASSWORD_ACCOUNT_SCOPE, accountKey, username)) return;

  // F-04: reject non-string values (e.g. JSON objects with MongoDB operators)
  // before any string method (.trim, .toLowerCase) is called, preventing a
  // 500 crash and closing the NoSQL injection entry point simultaneously.
  // Real, non-200 status codes on every failure branch below (2026-10-28 brute-force-protection
  // investigation) — previously EVERY outcome of this route, success or failure, answered 200 (only a
  // successful login's res.redirect was ever <400, via its 302). That accidentally neutered
  // skipSuccessfulRequests on the limiters above: express-rate-limit decides "successful" purely by
  // response.statusCode < 400, so against an all-200 route it would have skipped counting FAILED attempts
  // too, not just real successes — the exact opposite of what brute-force protection needs. 400 for a
  // malformed request (not even a real attempt against any account), 401 for every "this did not
  // authenticate" outcome (never more specific than that to the client — see each branch's own audit `reason`
  // for the detail an Administrator can see), 500 for a genuine server-side failure after the password had
  // already verified correct.
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    await Promise.all([audit('failure', 'validation_error', null), recordOutcome('validation_error')]);
    return res.status(400).render('index', { activePage: '', error: 'Please enter your email and password.' });
  }

  try {
    // Look up user by email (the "username" field on the login form is the email)
    const user = await db.collection('users').findOne({
      email: username.trim().toLowerCase()
    });

    if (!user) {
      await Promise.all([audit('failure', 'account_not_found', null), recordOutcome('account_not_found')]);
      return res.status(401).render('index', { activePage: '', error: 'Invalid email or password.' });
    }

    if (user.status === 'Inactive') {
      await Promise.all([audit('failure', 'account_disabled', user), recordOutcome('account_disabled')]);
      return res.status(401).render('index', { activePage: '', error: 'Your CIPRMS account is inactive. Please contact the CIRL Administrator.' });
    }

    if (!user.password) {
      // Google-only account (no local password set) — must sign in via "Continue with Google".
      await Promise.all([audit('failure', 'google_account_only', user), recordOutcome('google_account_only')]);
      return res.status(401).render('index', { activePage: '', error: 'This account signs in with Google. Please use "Continue with Google".' });
    }

    if (!isBcryptHash(user.password)) {
      // Legacy plain-text account that predates the password migration.
      await Promise.all([audit('failure', 'legacy_account_needs_reset', user), recordOutcome('legacy_account_needs_reset')]);
      return res.status(401).render('index', { activePage: '', error: 'Your account needs a password reset. Please contact the Administrator.' });
    }

    const passwordMatches = await verifyPassword(password, user.password);
    if (!passwordMatches) {
      await Promise.all([audit('failure', 'invalid_credentials', user), recordOutcome('invalid_credentials')]);
      return res.status(401).render('index', { activePage: '', error: 'Invalid email or password.' });
    }

    // Regenerate session to prevent fixation, then store user data. Both callbacks below are async (and
    // awaited by nothing — express-session itself just invokes them) specifically so the audit write for
    // this attempt's final outcome can be awaited BEFORE the response is sent: login is exactly the one place
    // in this file where "the row must already be visible to anyone reading the Audit Trail immediately
    // after" matters more than saving a few milliseconds (see logActivity()'s own comment on this tradeoff).
    req.session.regenerate(async (regenErr) => {
      if (regenErr) {
        console.error('❌ Session regenerate error:', regenErr);
        await audit('failure', 'system_error', user, { stage: 'session_regenerate' });
        return res.status(500).render('index', { activePage: '', error: 'Session error. Please try again.' });
      }
      req.session.user = {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        unit: user.unit || '',
        activated: isActivated(user),
        avatarUrl: avatarUrlFor(user),
        sessionVersion: user.sessionVersion || 0 // see the revalidation middleware's own comment
      };

      req.session.save(async (saveErr) => {
        if (saveErr) {
          console.error('❌ Session save error:', saveErr);
          await audit('failure', 'system_error', user, { stage: 'session_save' });
          return res.status(500).render('index', { activePage: '', error: 'Session error. Please try again.' });
        }

        // Update last login timestamp (fire-and-forget — unaffected by this change: this is a convenience
        // field, not a security/accountability record, so it keeps its original non-blocking semantics).
        const loginDate = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        getDb().collection('users').updateOne({ email: user.email }, { $set: { login: loginDate } }).catch(() => { });

        await audit('success', null, user);
        // Account scope only — NOT 'ip'; see the matching comment on the Google callback's own success
        // handler for why a shared/NAT IP's failure count must never be cleared by one account's success.
        await recordSignInSuccess(PASSWORD_ACCOUNT_SCOPE, accountKey);
        console.log(`✓ Login: ${user.name} (${user.role})`);
        res.redirect(landingFor(user));
      });
    });

  } catch (err) {
    console.error('❌ Login error:', err);
    await audit('failure', 'system_error', null);
    res.status(500).render('index', { activePage: '', error: 'A server error occurred. Please try again.' });
  }
});

// Live lockout countdown (2026-10): lets the login page's own JS (public/js/ciprms-login-lockout.js) confirm
// server-side whether a lockout has genuinely expired, instead of trusting its own 1-second display timer —
// the display timer is purely cosmetic (seeded from, and only ever a visual tick-down of, the authoritative
// lockedUntil this endpoint reports), never itself the thing that decides whether a retry is allowed. Never
// counts as an attempt (read-only getLockoutStatus, no recordFailure); never reveals which scope is active,
// the attempt threshold, or whether `email` belongs to a real account — returns only {locked, lockedUntil}
// for whichever of IP, the Google account scope, or the password account scope (when an email was supplied)
// is more restrictive.
//
// Checks BOTH account scopes, not just Google's (2026-11 fix): this endpoint used to check only 'account'
// (Google), while checkSignInLockout() itself can also block on 'account-password' (POST /login's own
// per-email scope — PASSWORD_ACCOUNT_SCOPE). A block render now embeds whichever identifier it just checked
// as data-attempted-identifier (see views/index.ejs), and the client includes it here as `email` — but
// since that identifier doesn't say which flow produced it, checking both account scopes (rather than
// guessing) is what actually matches checkSignInLockout()'s own two checks for a real sign-in attempt.
// Before this, a request with no `email` at all (the client's prior behavior) meant an account-scoped lock
// whose own escalation tier outlived the IP's could be reported here as unlocked while still genuinely
// active server-side — reported directly in production. Does not affect enforcement itself: a real sign-in
// attempt against a still-locked account is blocked by checkSignInLockout()'s own direct check regardless
// of what this read-only status endpoint ever reports.
app.get('/api/login-lockout-status', lockoutStatusLimiter, async (req, res) => {
  try {
    const ip = getClientIp(req);
    const ipStatus = await loginLockoutService.getLockoutStatus(getDb(), 'ip', ip);
    let googleAccountStatus = { locked: false };
    let passwordAccountStatus = { locked: false };
    if (typeof req.query.email === 'string' && req.query.email) {
      const accountKey = loginLockoutService.normalizeAccountKey(req.query.email);
      if (accountKey) {
        [googleAccountStatus, passwordAccountStatus] = await Promise.all([
          loginLockoutService.getLockoutStatus(getDb(), 'account', accountKey),
          loginLockoutService.getLockoutStatus(getDb(), PASSWORD_ACCOUNT_SCOPE, accountKey)
        ]);
      }
    }
    // Whichever expires LATER is the one actually still blocking a retry.
    const mostRestrictive = [ipStatus, googleAccountStatus, passwordAccountStatus]
      .filter((s) => s.locked)
      .sort((a, b) => new Date(b.lockedUntil).getTime() - new Date(a.lockedUntil).getTime())[0];
    if (!mostRestrictive) return res.json({ locked: false, lockedUntil: null });
    res.json({ locked: true, lockedUntil: mostRestrictive.lockedUntil.toISOString() });
  } catch (err) {
    console.error('❌ /api/login-lockout-status error:', err);
    res.json({ locked: false, lockedUntil: null }); // fails open, same spirit as the lockout service itself
  }
});

// Public self-registration is removed entirely (2026-10): authenticating as
// *someone* (even with a real email/password of their own choosing) must
// never be enough to grant a CIPRMS account or session. The only path to an
// authorized account is an Administrator/Staff explicitly creating one via
// User Management → Add User (POST /api/users). GET/POST /signup, the
// signup.ejs view, and signupLimiter were previously kept as a disabled stub
// so the URL resolved to a clear rejection instead of a 404; that stub is now
// removed too — the route simply 404s via Express's own fallthrough, which is
// an equally clear "nothing here" response and one less page to maintain.

// ── LOGOUT —————————————————————————————————————————————————
// POST-only (2026-09-06 security hardening, Finding #7): a GET route that
// destroys the session is reachable via top-level navigation even under
// sameSite=lax (e.g. an <img>/<a> on another site pointing here), a minor
// "logout CSRF" nuisance. Every logout link in the app now fires a real
// POST via fetch() (see views/partials/header.ejs and the sidebar_*
// partials) instead of navigating to a GET URL. Full CSRF-token protection
// for state-changing requests generally is a separate, larger effort
// (deliberately out of scope here — see the Phase 0 report) — this closes
// only the one concretely reachable gap.
app.post('/logout', (req, res) => {
  const endingSession = req.sessionID;
  // Captured before destroy() clears req.session.user — this is who is logging out, for the audit record below.
  // Not logged for an already-logged-out session (nothing meaningful happened) or for /logout hit with no
  // session at all; both leave `who` null/undefined.
  const who = req.session && req.session.user;
  const ip = getClientIp(req);
  const userAgent = getClientUserAgent(req);
  req.session.destroy(async (err) => {
    realtime.disconnectSession(endingSession);
    if (err) console.error('❌ Logout session destroy error:', err);
    if (who) {
      // Awaited, same reasoning as the login route above: a security/accountability record should already
      // be visible to anyone checking the Audit Trail the moment this response comes back.
      await logActivity(getDb(), who, 'LOGOUT', `Logout: ${who.email}`,
        { category: 'Authentication', status: 'success', targetType: 'session', targetId: who.email, ip, userAgent, requestId: endingSession });
    }
    // Clear the session cookie from the browser so it cannot reuse the old ID
    res.clearCookie('connect.sid', { path: '/' });
    res.json({ success: true });
  });
});

// ── SESSION KEEP-ALIVE ─────────────────────────────────────────────────────────
// Sent by public/js/ciprms-idle-logout.js only while the person is actively using the page; touching the session
// (rolling cookie) resets its 10-minute idle expiry. No body, no side effects.
app.get('/api/session/ping', requireAuth, (req, res) => res.status(204).end());

// ── SESSION USER API ──────────────────────────────────────────────────────────
app.get('/api/me', requireAuth, (req, res) => {
  res.json({ user: req.session.user });
});

// ── ACCOUNT ACTIVATION ────────────────────────────────────────────────────────
// First sign-in of an account made in User Management: its owner supplies their own Department/College,
// Institution, Designation and Contact Number here (User Management no longer asks for them on Add User).
// Until they do, the activation gate above keeps them on this page.
app.get('/activate', requireAuth, async (req, res) => {
  try {
    const userDoc = await getDb().collection('users').findOne({ id: req.session.user.id }, { projection: { password: 0 } });
    if (isActivated(userDoc)) return res.redirect(homeForRole(userDoc.role));
    res.render('activate', {
      activePage: '',
      account: { name: userDoc.name || '', email: userDoc.email || '', roleLabel: displayRoleName(userDoc.role) },
      profile: registeredProfile(userDoc)
    });
  } catch (err) {
    console.error('❌ Activation page error:', err);
    res.status(500).send('Unable to load the activation form right now. Please try again.');
  }
});

app.post('/api/activate', requireAuth, async (req, res) => {
  try {
    const text = (v) => (typeof v === 'string' ? v.trim() : '');
    const unit = text(req.body.unit);
    const institution = text(req.body.institution);
    const position = text(req.body.position);
    const contact = parseContactNumber(req.body.contactNumber);
    if (!unit || !institution || !position) {
      return res.status(400).json({ error: 'Please fill in your Department/College, Institution and Designation.' });
    }
    if (contact.error) return res.status(400).json({ error: contact.error });
    if (!contact.value) return res.status(400).json({ error: 'Contact number is required.' });
    // Optional school / institution website: blank is allowed; otherwise it must be an http(s) address
    // ("https://" is added when the scheme was left out). Stored as typed, never fetched by the server.
    const site = parseWebsite(req.body.website === undefined ? '' : req.body.website);
    if (site.error) return res.status(400).json({ error: site.error });
    const website = site.value || '';

    const db = getDb();
    const userDoc = await db.collection('users').findOne({ id: req.session.user.id }, { projection: { password: 0 } });
    if (!userDoc) return res.status(404).json({ error: 'Account not found.' });
    if (isActivated(userDoc)) return res.json({ success: true, redirect: homeForRole(userDoc.role) });

    await db.collection('users').updateOne(
      { id: userDoc.id },
      { $set: { unit, institution, position, contactNumber: contact.value, website, activated: true, activatedAt: new Date() } }
    );
    req.session.user.unit = unit;
    req.session.user.activated = true;
    await logActivity(db, req.session.user, 'EDIT', `Account activated: ${userDoc.name} — ${userDoc.email}`, { category: 'User Management', status: 'success' });
    res.json({ success: true, redirect: homeForRole(userDoc.role) });
  } catch (err) {
    console.error('❌ Account activation error:', err);
    res.status(500).json({ error: 'Unable to activate your account right now. Please try again.' });
  }
});

// ── API ENDPOINTS FOR DYNAMIC DATA ───────────────────────────────────────────
// Partnership registry feed. Administrator and Staff (their Registry / Monitoring / DSS pages) and
// Auth. Personnel receive the full registry; a potential_partner receives ONLY the rows tied to its own
// approved requests (the same set as /mine below) — decided by the session role on the server, with no
// query parameter, id or institution name that can widen it. requireUploader (already used for the OCR
// upload routes) is reused here rather than requireAuth, keeping this to the four internal/uploading roles.
app.get('/api/partnerships', requireUploader, async (req, res) => {
  try {
    const db = getDb();
    // Newest registry record first by default (id is the auto-incrementing,
    // immutable creation-order field assigned once at insert — see the
    // `nextId`/`sort({id:-1})` pattern in POST /api/partnerships above —
    // there is no createdAt field on this collection and `start`/`end` are
    // user-editable signing dates, not registry-entry order). Every consumer
    // of this endpoint (Administrator/Staff Monitoring+Registry via
    // registry-gridjs.init.js, and Auth. Personnel's lifecycle page via
    // lifecycle-gridjs.init.js) renders rows in the order returned here with
    // no client-side re-sort, so this one server-side sort is what keeps all
    // of them consistently newest-first.
    // A Partner never receives other organizations' registry rows (this feed is the whole registry):
    // it is limited to the partnerships tied to that Partner's own approved requests — exactly the
    // /api/partnerships/mine set — enforced here on the server, not by what a page chooses to show.
    if (req.session.user.role === 'potential_partner') {
      return res.json(await partnershipsOwnedBy(db, req.session.user.email));
    }
    const docs = await db.collection('partnerships').find({}).sort({ id: -1 }).toArray();
    // Who requested it: a partnership saved from an approved request carries sourceRequestId — attach that
    // request's submitter (name + account email) so the registry's View modal can show the requesting partner.
    const srcIds = [...new Set(docs.map(d => d.sourceRequestId).filter(id => id !== undefined && id !== null))];
    if (srcIds.length) {
      const srcReqs = await db.collection('requests')
        .find({ id: { $in: srcIds } }, { projection: { id: 1, submittedByEmail: 1, requestedBy: 1 } }).toArray();
      const byId = new Map(srcReqs.map(r => [r.id, r]));
      docs.forEach(d => {
        const r = byId.get(d.sourceRequestId);
        if (r) { d.requestedByEmail = r.submittedByEmail || ''; d.requestedBy = r.requestedBy || ''; }
      });
    }
    res.json(docs);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unable to load partnerships right now. Please try again.' });
  }
});

// Partnerships linked (by institution name, best-effort match) to the current
// user's own APPROVED requests only — used by the potential_partner Monitoring
// and Reports pages so they never receive other organizations' registry data,
// unlike the full /api/partnerships feed above.
async function partnershipsOwnedBy(db, email) {
  // A MOA/MOU submission is a file the partner sends CIRL, not a partnership — approving one never links a registry row.
  const myApproved = await db.collection('requests').find({ submittedByEmail: email, status: 'Approved', isSubmission: { $ne: true } }).toArray();
  const names = [...new Set(myApproved.map(r => r.institution).filter(Boolean))];
  if (names.length === 0) return [];
  const patterns = names.map(name => new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i'));
  return db.collection('partnerships').find({ inst: { $in: patterns } }).toArray();
}
app.get('/api/partnerships/mine', requireAuth, async (req, res) => {
  try {
    const db = getDb();
    const email = req.session.user ? req.session.user.email : '';
    res.json(await partnershipsOwnedBy(db, email));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unable to load partnerships right now. Please try again.' });
  }
});

// List of Activities (2026-11) — Admin/Staff can record and export activities conducted with a partner,
// from Monitoring's View Details modal. Deliberately its OWN collection (`partnershipactivities`), not an
// array embedded on the `partnerships` document itself: that collection is read, unprojected, by many
// other routes (GET /api/partnerships above, reports/dashboards/exports) reachable by Auth. Personnel and
// potential_partner (requireUploader) — embedding activities there would mean auditing and patching every
// one of those call sites to strip it back out, for a feature that is explicitly Admin/Staff-only. A
// separate collection is never returned by any of them, so there is nothing to leak by construction.
// requireStaffAccess (not requireUploader) — Partner, LAU and every other role get 403, per spec.
function validateActivityBody(body) {
  const dateConducted = (body.dateConducted || '').trim();
  const activityConducted = (body.activityConducted || '').trim();
  const natureOfActivity = (body.natureOfActivity || '').trim();
  if (!dateConducted || isNaN(new Date(dateConducted))) return { error: 'A valid date conducted is required.' };
  if (!activityConducted) return { error: 'Activity conducted is required.' };
  if (!natureOfActivity) return { error: 'Nature of activity is required.' };
  return { value: { dateConducted, activityConducted, natureOfActivity, remarks: (body.remarks || '').trim() } };
}

app.get('/api/partnerships/:id/activities', requireStaffAccess, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const db = getDb();
    const partnership = await db.collection('partnerships').findOne({ id });
    if (!partnership) return res.status(404).json({ error: 'Partnership not found.' });
    const activities = await db.collection('partnershipactivities').find({ partnershipId: id }).sort({ dateConducted: 1 }).toArray();
    res.json({ activities });
  } catch (err) {
    console.error('❌ List activities error:', err);
    res.status(500).json({ error: 'Unable to load activities right now. Please try again.' });
  }
});

app.post('/api/partnerships/:id/activities', requireStaffAccess, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const db = getDb();
    const partnership = await db.collection('partnerships').findOne({ id });
    if (!partnership) return res.status(404).json({ error: 'Partnership not found.' });
    const { error, value } = validateActivityBody(req.body || {});
    if (error) return res.status(400).json({ error });
    const actor = req.session.user;
    const entry = await insertWithNextId(db.collection('partnershipactivities'), (nextId) => ({
      id: nextId,
      partnershipId: id,
      ...value,
      createdBy: actor.name,
      createdByEmail: actor.email,
      createdAt: new Date().toISOString()
    }));
    await logActivity(db, actor, 'ADD', `Activity added for ${partnership.inst}: ${entry.activityConducted}`, { category: 'Partnership', status: 'success' });
    res.json({ success: true, activity: entry });
  } catch (err) {
    console.error('❌ Add activity error:', err);
    res.status(500).json({ error: 'Unable to save the activity right now. Please try again.' });
  }
});

// POST, not GET (2026-11 template-matching revision): this call both archives the PDF to the Document
// Library AND returns it — a GET is semantically wrong for a request that writes (replaces a Document
// Library record). Nothing else in the app calls the old GET version, so it was removed rather than kept
// alongside this one.
app.post('/api/partnerships/:id/activities/export', requireStaffAccess, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const partnership = await db.collection('partnerships').findOne({ id });
    if (!partnership) return res.status(404).json({ error: 'Partnership not found.' });
    const activities = await db.collection('partnershipactivities').find({ partnershipId: id }).sort({ dateConducted: 1 }).toArray();
    await logActivity(db, req.session.user, 'VIEW', `Exported List of Activities PDF: ${partnership.inst}`, { category: 'Report', status: 'success' });
    await archivePartnerActivitiesPdf(db, res, partnership, activities, req.session.user);
  } catch (err) {
    console.error('❌ List of Activities PDF error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Unable to generate the activities PDF right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  }
});

// Builds the "List of Activities" PDF for one partnership (landscape, letterhead + table header repeated
// on every page, footer bar on every page — following the uploaded template's layout), writes it to a temp
// file, archives it to the Document Library (replacing any previous Partner Activities PDF for this same
// partnership — never duplicates), then streams the archived copy back as the response. Same letterhead
// pattern (logo/telephone/email/CIRL title/divider) as renderComparisonReportPdf's own, just extended with
// this template's title/year-range and footer bar.
async function archivePartnerActivitiesPdf(db, res, partnership, activities, actor) {
  const tmpPath = path.join(__dirname, 'uploads', 'tmp', `activities-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.pdf`);
  const doc = new PDFDocument({ margin: 36, size: 'A4', layout: 'landscape', bufferPages: true });
  const writeStream = fs.createWriteStream(tmpPath);
  doc.pipe(writeStream);

  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const contentWidth = right - left;
  // Footer (2026-11 template-matching revision): a thin divider bar plus the tagline printed BELOW it —
  // see the drawing loop near doc.end() below. The real template does not put white text inside a filled
  // colored box (what this used to draw); it is a hairline rule, same as the one under the CIRL title.
  const FOOTER_H = 26;

  const cspcLogoPath = path.join(__dirname, 'public', 'images', 'cspc.PNG');
  const pqaLogoPath = path.join(__dirname, 'public', 'images', 'PQA.JPG');
  const tuvLogoPath = path.join(__dirname, 'public', 'images', 'TUV.png');
  const qsLogoPath = path.join(__dirname, 'public', 'images', 'QS.png');

  // Year range: the span of every year this export touches — each logged activity's own year, plus the
  // partnership's start/end years, so a partnership with no activities logged yet still prints the years
  // it has actually been active instead of a blank range — collapsed to "min-max" with a plain hyphen
  // (the template's own printed range is "2021-2025", not an en-dash); a single surviving year prints
  // alone, with no range at all.
  const years = activities.map(a => new Date(a.dateConducted).getFullYear()).filter(y => !isNaN(y));
  if (partnership.start) { const y = new Date(partnership.start).getFullYear(); if (!isNaN(y)) years.push(y); }
  if (partnership.end) { const y = new Date(partnership.end).getFullYear(); if (!isNaN(y)) years.push(y); }
  const yearRange = years.length ? (Math.min(...years) === Math.max(...years) ? String(Math.min(...years)) : `${Math.min(...years)}-${Math.max(...years)}`) : '';

  const COL_DEFS = [
    { key: 'no', label: 'No.', width: 22 },
    { key: 'inst', label: 'Name of Schools', width: 100 },
    { key: 'country', label: 'Address/Country', width: 75 },
    { key: 'start', label: 'Date of Signing', width: 58 },
    { key: 'end', label: 'Date of Expiration', width: 60 },
    { key: 'unit', label: 'Parallel Faculty/Colleges and Programs', width: 92, bold: true },
    { key: 'nature', label: 'Nature of Partnership', width: 78 },
    { key: 'activityConducted', label: 'Activities Conducted', width: 140 },
    { key: 'natureOfActivity', label: 'Nature of Activity', width: 85 }
  ];
  // Alignment (2026-11-20): header and cell text use the SAME alignment per column so each value sits
  // directly under its own header — No. and the two dates centered, everything else left-aligned.
  const CENTERED_KEYS = new Set(['no', 'start', 'end']);
  COL_DEFS.forEach(c => { c.align = CENTERED_KEYS.has(c.key) ? 'center' : 'left'; });
  // Stretch the columns to the full printable width (they summed to 710pt on a ~770pt page, leaving a blank
  // strip at the right edge of the blue header bar and every row).
  {
    const total = COL_DEFS.reduce((s, c) => s + c.width, 0);
    const scale = contentWidth / total;
    let used = 0;
    COL_DEFS.forEach((c, i) => {
      c.width = i === COL_DEFS.length - 1 ? contentWidth - used : Math.floor(c.width * scale);
      used += c.width;
    });
  }
  const HEADER_PAD = 4;
  // Thin vertical lines between columns so every value visibly belongs to one column.
  function drawColumnLines(y, h, color) {
    let x = left;
    doc.save().lineWidth(0.5).strokeColor(color);
    COL_DEFS.forEach((c, i) => {
      x += c.width;
      if (i < COL_DEFS.length - 1) doc.moveTo(x, y).lineTo(x, y + h).stroke();
    });
    doc.restore();
  }

  function drawLetterhead() {
    const top = doc.page.margins.top;
    doc.y = top;
    const LOGO_SIZE = 44;
    try { doc.image(cspcLogoPath, left, top, { width: LOGO_SIZE, height: LOGO_SIZE }); } catch (e) { /* optional */ }
    const rLS = 26;
    const rLX = right - (rLS * 3 + 8);
    try { doc.image(pqaLogoPath, rLX, top + 8, { width: rLS, height: rLS }); } catch (e) { /* optional */ }
    try { doc.image(tuvLogoPath, rLX + rLS + 4, top + 8, { width: rLS, height: rLS }); } catch (e) { /* optional */ }
    try { doc.image(qsLogoPath, rLX + (rLS + 4) * 2, top + 8, { width: rLS, height: rLS }); } catch (e) { /* optional */ }

    const cX = left + LOGO_SIZE + 8;
    const cW = rLX - cX - 8;
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor('#000').text('CAMARINES SUR POLYTECHNIC COLLEGES', cX, top, { width: cW, align: 'center' });
    doc.font('Helvetica').fontSize(8).text('Nabua, Camarines Sur', cX, doc.y, { width: cW, align: 'center' });
    doc.font('Helvetica').fontSize(7).text('Telephone No. (054) 288-4421 to 23 local 206/ Telefax (054) 288-4425', cX, doc.y, { width: cW, align: 'center' });
    doc.font('Helvetica').fontSize(7).fillColor('#0a58ca').text('cspcinternational@cspc.edu.ph', cX, doc.y, { width: cW, align: 'center' });
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#000').text('CENTER FOR INTERNATIONAL RELATIONS AND LINKAGES', cX, doc.y, { width: cW, align: 'center' });
    doc.y = Math.max(doc.y, top + LOGO_SIZE) + 4;
    // Blue-and-yellow divider line.
    doc.rect(left, doc.y, contentWidth * 0.85, 2.5).fill('#0a58ca');
    doc.rect(left + contentWidth * 0.85, doc.y, contentWidth * 0.15, 2.5).fill('#f2b705');
    doc.fillColor('#000');
    doc.y += 8;

    doc.font('Helvetica-Bold').fontSize(13).text('LIST OF INTERNATIONAL PARTNERS AND ACTIVITIES CONDUCTED', left, doc.y, { width: contentWidth, align: 'center' });
    if (yearRange) {
      doc.moveDown(0.2);
      doc.font('Helvetica-Bold').fontSize(10).text(yearRange, left, doc.y, { width: contentWidth, align: 'center' });
    }
    doc.moveDown(0.5);
  }

  function drawTableHeader() {
    const chY = doc.y;
    doc.font('Helvetica-Bold').fontSize(7);
    // Tall enough for the tallest wrapped label (e.g. "Parallel Faculty/Colleges and Programs").
    const headerH = Math.max(20, ...COL_DEFS.map(c => doc.heightOfString(c.label, { width: c.width - 6 }))) + HEADER_PAD * 2;
    doc.rect(left, chY, contentWidth, headerH).fillAndStroke('#0a58ca', '#0a58ca');
    drawColumnLines(chY, headerH, '#3d7fe0');
    doc.font('Helvetica-Bold').fontSize(7).fillColor('#fff');
    let cx = left;
    COL_DEFS.forEach(col => {
      // Vertically centered in the bar; horizontally aligned the same way as the column's own cells.
      const h = doc.heightOfString(col.label, { width: col.width - 6 });
      doc.text(col.label, cx + 3, chY + (headerH - h) / 2, { width: col.width - 6, align: col.align });
      cx += col.width;
    });
    doc.fillColor('#000');
    doc.y = chY + headerH;
  }

  function availableBottom() { return doc.page.height - doc.page.margins.bottom - FOOTER_H; }

  function newPage() {
    doc.addPage();
    drawLetterhead();
    drawTableHeader();
  }

  drawLetterhead();
  drawTableHeader();
  // Every page's letterhead + table header renders to the same height, so this is the usable row space
  // on ANY page (fresh or not) — the threshold that tells "won't fit here, but fits on a fresh page"
  // (just move it) apart from "doesn't even fit on a fresh page" (needs real splitting), below.
  const fullPageRowSpace = availableBottom() - doc.y;

  const natureText = (v) => {
    const arr = Array.isArray(v) ? v.filter(Boolean) : (v ? [v] : []);
    if (arr.length === 0) return '—';
    if (arr.length === 1) return arr[0];
    return arr.map((n, i) => `${i + 1}. ${n}`).join('\n');
  };
  const unitText = (v) => (Array.isArray(v) ? v.filter(Boolean).join(', ') : (v || '—'));
  const monthYearLabel = (d) => {
    const dt = new Date(d);
    return isNaN(dt) ? (d || '') : dt.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  };

  // One row per partner (2026-11 template-matching revision), not one row per activity: columns 1-7
  // (No./Name/Address/Dates/Parallel Faculty/Nature of Partnership) describe the partner and are printed
  // ONCE; Activities Conducted / Nature of Activity stack one line per logged activity, earliest first,
  // inside that same row.
  const fixedValues = {
    no: '1',
    inst: partnership.inst || '—',
    country: partnership.country || '—',
    start: partnership.start || '—',
    end: partnership.end || '—',
    unit: unitText(partnership.unit),
    nature: natureText(partnership.nature)
  };
  const FIXED_KEYS = ['no', 'inst', 'country', 'start', 'end', 'unit', 'nature'];
  const CELL_PAD = 3;
  const FONT_SIZE = 7.5;

  const colDef = (key) => COL_DEFS.find(c => c.key === key);
  const colFont = (key) => (colDef(key).bold ? 'Helvetica-Bold' : 'Helvetica');
  const blockHeight = (text, key) => doc.font(colFont(key)).fontSize(FONT_SIZE)
    .heightOfString(text || '—', { width: colDef(key).width - CELL_PAD * 2 });

  // Splits `lines` (each already one intended visual line) into as many as fit within `maxHeight` for
  // the given column, and the rest — used only when a row is genuinely too tall for one whole page, so
  // it can continue onto the next with the letterhead and table header both repeated, as the template's
  // own longest rows do.
  function splitLinesToFit(lines, key, maxHeight) {
    doc.font(colFont(key)).fontSize(FONT_SIZE);
    let fit = [];
    for (let i = 0; i < lines.length; i++) {
      const candidate = fit.concat([lines[i]]);
      const h = doc.heightOfString(candidate.join('\n'), { width: colDef(key).width - CELL_PAD * 2 });
      if (h > maxHeight && fit.length > 0) return { fit, rest: lines.slice(i) };
      fit = candidate;
    }
    return { fit, rest: [] };
  }

  function drawChunk(values, rowHeight, shaded) {
    const rowY = doc.y;
    doc.rect(left, rowY, contentWidth, rowHeight).fill(shaded ? '#F5F7FA' : '#FFFFFF');
    doc.save().lineWidth(0.5).rect(left, rowY, contentWidth, rowHeight).stroke('#cfd6e0').restore();
    drawColumnLines(rowY, rowHeight, '#cfd6e0');
    let rx = left;
    COL_DEFS.forEach(col => {
      if (values[col.key]) {
        doc.font(colFont(col.key)).fontSize(FONT_SIZE).fillColor('#222')
          .text(values[col.key], rx + CELL_PAD, rowY + CELL_PAD, { width: col.width - CELL_PAD * 2, align: col.align });
      }
      rx += col.width;
    });
    doc.fillColor('#000').strokeColor('#000');
    doc.y = rowY + rowHeight;
  }

  const activityPairs = (activities.length
    ? activities.map(a => ({ activity: `${monthYearLabel(a.dateConducted)} – ${a.activityConducted}`, nature: a.natureOfActivity || '—' }))
    : [{ activity: '—', nature: '—' }]
  ).map(p => {
    // Keep each activity level with its own Nature of Activity (2026-11-20): when one side wraps onto more
    // lines than the other, pad the shorter side with blank lines so the NEXT pair starts on the same line
    // in both columns instead of drifting out of alignment.
    const lines = (text, key) => {
      doc.font(colFont(key)).fontSize(FONT_SIZE);
      const w = colDef(key).width - CELL_PAD * 2;
      return Math.max(1, Math.round(doc.heightOfString(text, { width: w }) / doc.heightOfString('X', { width: w })));
    };
    const aL = lines(p.activity, 'activityConducted');
    const nL = lines(p.nature, 'natureOfActivity');
    return {
      activity: p.activity + '\n'.repeat(Math.max(0, nL - aL)),
      nature: p.nature + '\n'.repeat(Math.max(0, aL - nL))
    };
  });

  let remainingPairs = activityPairs.slice();
  let firstChunk = true;
  while (true) {
    const avail = availableBottom() - doc.y;
    if (avail < 24) { newPage(); continue; }

    const activityLines = remainingPairs.map(p => p.activity);
    const natureLines = remainingPairs.map(p => p.nature);
    const fixedBlockHeight = firstChunk ? Math.max(...FIXED_KEYS.map(k => blockHeight(fixedValues[k], k))) : 0;
    const rowHeight = Math.max(
      16, fixedBlockHeight,
      blockHeight(activityLines.join('\n'), 'activityConducted'),
      blockHeight(natureLines.join('\n'), 'natureOfActivity')
    ) + CELL_PAD * 2;

    const values = () => ({
      no: firstChunk ? fixedValues.no : '', inst: firstChunk ? fixedValues.inst : '',
      country: firstChunk ? fixedValues.country : '', start: firstChunk ? fixedValues.start : '',
      end: firstChunk ? fixedValues.end : '', unit: firstChunk ? fixedValues.unit : '',
      nature: firstChunk ? fixedValues.nature : ''
    });

    if (rowHeight <= avail) {
      drawChunk({ ...values(), activityConducted: activityLines.join('\n'), natureOfActivity: natureLines.join('\n') }, rowHeight, false);
      break;
    }

    // Doesn't fit in what's left on this page. If a FRESH page would have room, just move there — the
    // common case, covering every row short enough to ever fit on one page. Only once we're already at
    // the top of an empty page and it STILL doesn't fit does it need real splitting.
    if (avail < fullPageRowSpace - 1) { newPage(); continue; }

    const activitySplit = splitLinesToFit(activityLines, 'activityConducted', avail - CELL_PAD * 2);
    const natureSplit = splitLinesToFit(natureLines, 'natureOfActivity', avail - CELL_PAD * 2);
    const pairFitCount = Math.max(1, Math.min(activitySplit.fit.length, natureSplit.fit.length));
    const drawnPairs = remainingPairs.slice(0, pairFitCount);
    drawChunk({
      ...values(),
      activityConducted: drawnPairs.map(p => p.activity).join('\n'),
      natureOfActivity: drawnPairs.map(p => p.nature).join('\n')
    }, avail, false);
    remainingPairs = remainingPairs.slice(pairFitCount);
    firstChunk = false;
    if (remainingPairs.length === 0) break;
    newPage();
  }

  // Footer (every page): a thin divider bar in the same style/proportions as the one under the CIRL
  // title, with the italic tagline printed BELOW it in a dark color — matching the template, which does
  // not put white text inside a filled colored bar.
  const range = doc.bufferedPageRange();
  const savedBM = doc.page.margins.bottom;
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0;
    const barY = doc.page.height - FOOTER_H;
    doc.rect(left, barY, contentWidth * 0.85, 2.5).fill('#0a58ca');
    doc.rect(left + contentWidth * 0.85, barY, contentWidth * 0.15, 2.5).fill('#f2b705');
    doc.font('Helvetica-Oblique').fontSize(8).fillColor('#333')
      .text('Bridging Excellence, Engaging the World, Transforming Lives.', left, barY + 7, { width: contentWidth, align: 'center' });
    doc.fillColor('#000');
    doc.page.margins.bottom = savedBM;
  }
  doc.end();

  await new Promise((resolve, reject) => {
    writeStream.on('finish', resolve);
    writeStream.on('error', reject);
  });

  // Replace, never duplicate — UNLESS something else still links to the previous file, in which case
  // deleting it would leave a dangling reference: a Document Request's "Select Existing Documents" can
  // link an existing library file by id (supportingDocuments.documentId), and the duplicate-detection
  // pass can mark ANOTHER document as a possible duplicate OF this one (possibleDuplicateIds). When
  // either is true, the previous file/record is kept as-is (reported via logActivity below) and this
  // export's new PDF is archived alongside it — an explicitly sanctioned exception to "never duplicate",
  // scoped to exactly this case.
  const previous = await db.collection('documents').findOne({ type: 'Partner Activities', partnershipId: partnership.id });
  if (previous) {
    const linkedFromRequest = await db.collection('documentrequests').findOne({ 'supportingDocuments.documentId': previous.id });
    const linkedFromDuplicate = await db.collection('documents').findOne({ possibleDuplicateIds: previous.id });
    if (linkedFromRequest || linkedFromDuplicate) {
      await logActivity(db, actor, 'VIEW', `Kept previous Partner Activities PDF for ${partnership.inst} (document #${previous.id}) — still referenced elsewhere`, { category: 'Document', status: 'success' });
    } else {
      await db.collection('documents').deleteOne({ id: previous.id });
      if (previous.fileLink && previous.fileLink.startsWith('/uploads/documents/')) {
        const prevPath = path.join(__dirname, 'uploads', 'documents', path.basename(previous.fileLink));
        fs.unlink(prevPath, () => {});
      }
    }
  }

  const dateLabel = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  const friendlyName = `Activities - ${partnership.inst} - ${dateLabel}.pdf`;
  const { fileLink } = await archiveToDocumentLibrary(tmpPath, friendlyName, {
    title: friendlyName.replace(/\.pdf$/, ''),
    documentType: 'Partner Activities',
    institution: partnership.inst,
    partner: partnership.inst
  }, {
    uploadedBy: actor.name,
    uploadedByEmail: actor.email,
    partnershipId: partnership.id
  });

  const finalPath = path.join(__dirname, 'uploads', 'documents', path.basename(fileLink));
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFilename(friendlyName.replace(/\.pdf$/, ''))}.pdf"`);
  res.sendFile(finalPath, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'Generated PDF could not be found.' });
  });
}

// Administrator and Staff (2026-08-27 full-parity revision — Staff now
// manages every Partnership Request, not just its own) see every submitted
// request — this is what powers partnership_requests.ejs's org-wide review
// table for both roles. Every other role is scoped to only the requests
// they themselves submitted (same `submittedByEmail` filter as
// GET /api/requests/mine below).
const REQUEST_REVIEWER_ROLES = ['Administrator', 'Staff'];
// Oversight notifications (2026-12-08) — partnership expiring/expired alerts, new targets, new achievements — go to
// Administrators only. CIRL Staff keep the notifications for the work they handle (requests, drafts, documents,
// college activities, calendar and meetings).
const ADMIN_NOTIFY_ROLES = ['Administrator'];

// Duplicate-warning gate (2026-11) shared by every DIRECT (non-OCR) upload-to-Document-Library route:
// POST /api/requests/:id/documents, POST /api/document-requests/:id/documents, POST
// /api/college-requests/:id/reference-documents and .../documents. The OCR pipeline (POST /api/ocr/confirm)
// has its own equivalent check built into ocrService.confirmJob — it already holds the temp file as a job,
// so it doesn't need this module's separate pendingUploadService hold.
//
// `file` is the multer file object (path/originalname) already on disk; `extraction` is whatever this
// route can synthesize about the upload without OCR (institution/documentType from the request record
// it's attached to) — never null here as it would be for a failed OCR, since a direct upload always has
// at least a filename. `excludeRequestKey` ({requestId, requestType}) is the same "this is a new version
// of its OWN request, not a duplicate" exclusion findPossibleDuplicates applies for the OCR path.
// `archive` is an async (ackMeta) => {documentId, fileLink} closure the caller builds, capturing whatever
// that route's own archiveToDocumentLibrary call + post-archive steps (supersede, push to a history
// array, logActivity) need — called with the acknowledgment fields already merged in once accepted.
//
// Returns null when nothing matched (caller proceeds to archive immediately, exactly as before). Returns
// a ready-to-send response body when a duplicate was found and the upload was held instead — the file is
// NOT on disk anymore from the route's own perspective; pendingUploadService owns it until accept/cancel/
// expiry.
// Returns { held: false, fileHash } when nothing matched — the caller proceeds to archive immediately
// (exactly as before), merging `fileHash` into its own meta so a FUTURE upload can be compared against
// THIS one by exact hash (previously these direct routes never stored one at all). Returns
// { held: true, response } when a duplicate was found — the caller sends `response` as-is and returns;
// the file is held, not archived, under `archive`'s closure (see pendingUploadService above).
// A file below this size is never hash-matched (for exact-duplicate detection OR for storage) — a real
// scanned MOA/MOU/Accreditation PDF or photo is never this small; a file this tiny is a placeholder/
// corrupted/degenerate upload (and, incidentally, also what minimal magic-bytes-only test fixtures look
// like — this threshold exists for the production reason above, not to dodge that, but it does so too).
const MIN_HASH_MATCH_BYTES = 1024;
async function duplicateWarningGate({ db, file, actor, extraction, excludeRequestKey, archive }) {
  let fileHash = null;
  let dup = { found: false, matchLevel: null, matches: [] };
  try {
    const fileBuffer = await fs.promises.readFile(file.path);
    if (fileBuffer.length >= MIN_HASH_MATCH_BYTES) {
      fileHash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
    }
    dup = await findPossibleDuplicates(db, extraction, { fileHash, originalName: file.originalname, excludeRequestKey });
  } catch (err) {
    console.error('⚠️  Duplicate check failed (best-effort, upload proceeds):', err.message);
    return { held: false, fileHash: null };
  }
  if (!dup.found) return { held: false, fileHash };
  const pendingId = pendingUploadService.hold({
    tempFilePath: file.path,
    uploadedByEmail: actor.email,
    archive: () => archive({
      fileHash,
      duplicateAcknowledged: true,
      acknowledgedBy: actor.email,
      acknowledgedAt: new Date().toISOString(),
      acknowledgedMatchIds: dup.matches.map((m) => m.id)
    })
  });
  const scoped = scopeDuplicateMatchesForViewer(dup, actor, REQUEST_REVIEWER_ROLES.includes(actor.role));
  return { held: true, response: { success: true, duplicateFound: true, pendingId, matchLevel: scoped.matchLevel, matches: scoped.matches, genericOnly: scoped.genericOnly } };
}
// LAU (2026-10) gets the same org-wide, every-submitter visibility as Administrator/Staff on THIS read-only
// list — but is deliberately kept out of REQUEST_REVIEWER_ROLES itself, since that constant also gates real
// write/decision authority elsewhere (approve/reject, supporting-document upload, notification targeting —
// see its own declaration-site comment above and every other usage of REQUEST_REVIEWER_ROLES in this file).
// Adding LAU to REQUEST_REVIEWER_ROLES directly would have silently granted it all of that too.
const REQUEST_VIEW_ALL_ROLES = [...REQUEST_REVIEWER_ROLES, 'LAU'];

// LAU Internal Review Uploads (2026-11) — the LAU-only status dropdown. Independent of the Partnership
// Request's own workflow status (Draft/Pending/Under Review/Approved/Rejected/Withdrawn, validated
// elsewhere): an internal annotation only, never written into `requests.status` and never shown to the
// request's own submitter. See scopeLauReviewsForViewer below for the visibility rule itself.
const LAU_REVIEW_STATUSES = ['Approve', 'Approve with Revision', 'Not Approve'];

/**
 * lauReviews must never reach the request's own submitter — server-side, not just hidden in the UI.
 * Administrator, Staff, AND LAU (2026-11 decision: every LAU user sees every LAU review, not just their
 * own — matches REQUEST_VIEW_ALL_ROLES's existing org-wide visibility convention for the request itself)
 * see the full array unchanged; every other role — the requester above all — never receives the field at
 * all. Applied to every response that sends a full `requests` document back to the client; a document
 * with no `lauReviews` field yet (never reviewed) is returned unchanged.
 */
function scopeLauReviewsForViewer(doc, user) {
  if (!doc || !('lauReviews' in doc)) return doc;
  const role = user && user.role;
  const copy = { ...doc };
  if (role === 'Administrator' || role === 'Staff' || role === 'LAU') return copy;
  delete copy.lauReviews;
  return copy;
}

app.get('/api/requests', requireAuth, async (req, res) => {
  try {
    const db = getDb();
    const email = req.session.user ? req.session.user.email : '';
    const filter = req.session.user && REQUEST_VIEW_ALL_ROLES.includes(req.session.user.role) ? {} : { submittedByEmail: email };
    // Newest submission first by default. `id` (auto-incrementing, assigned
    // once at insert in POST /api/requests, never touched by either PATCH
    // route) is the authoritative submission-order field here — there is no
    // createdAt on this collection, `date` is a display-only formatted
    // string with day-only granularity, and `updatedAt` is deliberately NOT
    // used for this because it's overwritten on every admin/staff review
    // action (approve/reject/edit), which would reorder the list by "last
    // touched" instead of "newly submitted" every time a request is reviewed.
    const requests = await db.collection('requests').find(filter).sort({ id: -1 }).toArray();
    res.json(requests.map(r => scopeLauReviewsForViewer(r, req.session.user)));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unable to load requests right now. Please try again.' });
  }
});

// Request a renewal for a partnership tied to this user's own approved request.
// Creates a normal `requests` entry marked isRenewal — it's reviewed through the
// exact same admin queue as any other partnership request; approving it is what
// actually extends the underlying partnership record (see PATCH /api/requests/:id).
app.post('/api/partnerships/:id/renew-request', requireAuth, announce('request'), async (req, res) => {
  const id = parseInt(req.params.id);
  const { proposedEndDate, notes } = req.body;
  if (!proposedEndDate || isNaN(new Date(proposedEndDate))) {
    return res.status(400).json({ error: 'Please provide a valid proposed end date.' });
  }
  try {
    const db = getDb();
    const partnership = await db.collection('partnerships').findOne({ id });
    if (!partnership) return res.status(404).json({ error: 'Partnership not found.' });

    // Ownership check — same institution-name match used by /api/partnerships/mine.
    const email = req.session.user ? req.session.user.email : '';
    const myApproved = await db.collection('requests').find({ submittedByEmail: email, status: 'Approved', isSubmission: { $ne: true } }).toArray();
    const myNames = new Set(myApproved.map(r => (r.institution || '').trim().toLowerCase()).filter(Boolean));
    const partnershipName = (partnership.inst || partnership.institution || '').trim().toLowerCase();
    if (!partnershipName || !myNames.has(partnershipName)) {
      return res.status(403).json({ error: 'You can only request renewal for your own partnership.' });
    }

    // Only one pending renewal request per partnership at a time.
    const existingRenewal = await db.collection('requests').findOne({
      renewalPartnershipId: id,
      status: { $in: ['Pending', 'Under Review'] }
    });
    if (existingRenewal) {
      return res.status(409).json({ error: 'A renewal request for this partnership is already pending.' });
    }

    const entry = await insertWithNextId(db.collection('requests'), (nextId) => ({
      id: nextId,
      institution: partnership.inst || partnership.institution || '',
      country: partnership.country || '',
      type: partnership.type || '',
      // partnership.nature can now be an array (multi-select) — the `requests`
      // collection's own `nature` field is unaffected by that change and stays
      // a plain string, so join for display here rather than storing an array
      // where a string has always been expected.
      nature: (Array.isArray(partnership.nature) ? partnership.nature.join(', ') : partnership.nature) || 'Renewal',
      category: partnership.cat || partnership.category || '',
      region: partnership.region || '',
      unit: partnership.unit || '',
      startDate: partnership.start || '',
      endDate: proposedEndDate,
      notes: notes || '',
      isRenewal: true,
      renewalPartnershipId: id,
      requestedBy: req.session.user ? req.session.user.name : 'Unknown',
      submittedByEmail: email,
      status: 'Pending',
      date: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
      updatedAt: new Date().toISOString()
    }));

    await logActivity(db, req.session.user, 'SUBMIT',
      `Renewal request submitted: ${entry.institution} (${entry.type}) by ${entry.requestedBy}`, { category: 'Partnership Request', status: 'success' });

    res.json({ success: true, request: entry });
  } catch (err) {
    console.error('❌ Renewal request submit error:', err);
    res.status(500).json({ error: 'Unable to submit the renewal request right now. Please try again.' });
  }
});

// Submit a new partnership request (any authenticated user).
// `isDraft: true` saves it as a Draft instead of submitting it for review —
// used by the potential_partner Partnership Request module so an applicant
// can start a request and finish it later (see the /edit and /submit routes
// below for the rest of the draft lifecycle).
app.post('/api/requests', requireRequesterOrInstitutionInitiator, denyCollegeStaffPartnershipRequests, announce('request'), async (req, res) => {
  const {
    institution, country, type, nature, notes, requestedBy, isDraft,
    category, region, unit, startDate, endDate, attachmentLink,
    isRenewal, renewalPartnershipId, isSubmission, initiatedBy, targetPartnerId
  } = req.body;

  // Admin/Staff-initiated request (2026-11): Admin or Staff starts a Partnership Request addressed to a
  // chosen partner. From here on it is stored and flows exactly like a partner-submitted request — never
  // a draft, never a submission/college-report — the target partner becomes its owner (requestedBy/
  // submittedByEmail), so every existing ownership/visibility/upload-lock check (all keyed off
  // submittedByEmail) treats it exactly as if the partner had started it themselves.
  const institutionInitiated = initiatedBy === 'institution' && !!req.session.user && ['Administrator', 'Staff'].includes(req.session.user.role);

  // "Submission Of MOA/MOU" (Partner only): the partner sends CIRL their MOA/MOU file/notes. It is filed as a Partnership
  // Request (so reviewers handle it under Partnership Requests/Submission, not Document Requests) but is not a request
  // to create a partnership — no country/type/nature, never a draft, and approving it never touches the registry.
  const submission = isSubmission === true && !!req.session.user && req.session.user.role === 'potential_partner';
  // College Partnership Report (College Dean only, 2026-09-26): the college already signed an MOA/MOU with another
  // institution on its own; the Dean sends CIRL the approved copy so it is on record. Filed as a Partnership Request so
  // CIRL reviews it in the same queue, and "approving" it records it in the Registry (same conversion as any request).
  // The approved copy itself is uploaded right after, through POST /api/requests/:id/documents.
  const collegeReport = req.body.isCollegeReport === true && !!req.session.user && req.session.user.role === 'Auth. Personnel';
  const draft = isDraft === true && !submission && !collegeReport && !institutionInitiated;
  // Drafts are allowed to be incomplete — only a real submission requires the core fields.
  if (submission && !(institution || '').trim()) {
    return res.status(400).json({ error: 'Institution is required.' });
  }
  if (institutionInitiated && !targetPartnerId) {
    return res.status(400).json({ error: 'A target partner is required.' });
  }
  if (collegeReport) {
    const start = new Date(startDate), end = new Date(endDate);
    if (!startDate || !endDate || isNaN(start) || isNaN(end)) {
      return res.status(400).json({ error: 'The agreement\'s start and end dates are required.' });
    }
    if (end <= start) return res.status(400).json({ error: 'The end date must be after the start date.' });
  }
  if (!draft && !submission && (!institution || !country || !type || !nature)) {
    return res.status(400).json({ error: 'Missing required fields: institution, country, type, nature.' });
  }
  // The Partner form offers only MOA and MOU (the only agreement types the partnership registry accepts —
  // VALID_PARTNERSHIP_TYPES). Older requests/partnerships that carry another type are left exactly as they
  // are; only a NEW request is held to the two supported choices.
  if (type && !VALID_PARTNERSHIP_TYPES.includes(type)) {
    return res.status(400).json({ error: 'Agreement type must be one of: ' + VALID_PARTNERSHIP_TYPES.join(', ') + '.' });
  }
  try {
    const db = getDb();

    let targetPartner = null;
    if (institutionInitiated) {
      // Same "active" convention used everywhere else in this file (status:{$ne:'Inactive'}) — a user
      // doc with no status field at all (legacy accounts) counts as active, only an explicit 'Inactive'
      // excludes it. role must be exactly potential_partner — rejects the acting Admin/Staff themselves,
      // any Admin/Staff/LAU account, and any nonexistent id, all with the same 400.
      targetPartner = await db.collection('users').findOne({
        id: Number(targetPartnerId), role: 'potential_partner', status: { $ne: 'Inactive' }
      });
      if (!targetPartner) return res.status(400).json({ error: 'Target partner not found.' });
    }

    // Prevent duplicate active requests for the same institution (drafts and MOA/MOU submissions don't count — a
    // partner may send several files, and a pending submission must not block a real partnership request).
    if (!draft && !submission && institution) {
      const existing = await db.collection('requests').findOne({
        institution,
        status: { $in: ['Pending', 'Under Review'] },
        isSubmission: { $ne: true }
      });
      if (existing) {
        return res.status(409).json({ error: 'A pending request for this institution already exists.' });
      }
    }

    // A College Partnership Report belongs to the Dean's own college (from their account, never from the form).
    let reportUnit = '';
    if (collegeReport) {
      const me = await db.collection('users').findOne({ id: req.session.user.id }, { projection: { unit: 1 } });
      reportUnit = (me && me.unit) || req.session.user.unit || '';
    }

    const entry = await insertWithNextId(db.collection('requests'), (nextId) => ({
      id: nextId,
      institution: (institution || '').trim(),
      country: (country || '').trim(),
      type: type || '',
      nature: submission ? 'MOA/MOU Submission' : (nature || '').trim(),
      category: category || '',
      region: region || '',
      unit: collegeReport ? reportUnit : institutionInitiated ? PARTNER_REQUEST_UNIT : (partnerRequestUnit(req.session.user, { isSubmission: submission, isRenewal }) || unit || ''),
      startDate: startDate || '',
      endDate: endDate || '',
      attachmentLink: attachmentLink || '',
      notes: notes || '',
      requestedBy: institutionInitiated ? targetPartner.name : (requestedBy || (req.session.user ? req.session.user.name : 'Unknown')),
      submittedByEmail: institutionInitiated ? targetPartner.email : (req.session.user ? req.session.user.email : ''),
      status: draft ? 'Draft' : 'Pending',
      date: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
      updatedAt: new Date().toISOString(),
      ...(submission ? { isSubmission: true } : {}),
      ...(collegeReport ? { isCollegeReport: true } : {}),
      ...(isRenewal && !collegeReport ? { isRenewal: true, renewalPartnershipId: renewalPartnershipId } : {}),
      ...(institutionInitiated ? { initiatedBy: 'institution', initiatorId: req.session.user.id, initiatorName: req.session.user.name, targetPartnerId: targetPartner.id } : {})
    }));

    if (!draft) {
      const ref = `#REQ-${String(entry.id).padStart(3, '0')}`;
      await logActivity(db, req.session.user, 'SUBMIT',
        submission
          ? `MOA/MOU submission sent: ${entry.institution} by ${entry.requestedBy}`
          : collegeReport
            ? `College partnership reported: ${entry.institution} (${type}) by ${entry.requestedBy}${entry.unit ? ' — ' + entry.unit : ''}`
            : institutionInitiated
              ? `Partnership request submitted: ${institution} (${type}) — initiated by ${req.session.user.name} on behalf of ${entry.requestedBy}`
              : `Partnership request submitted: ${institution} (${type}) by ${entry.requestedBy}`, { category: 'Partnership Request', status: 'success' });

      // Administrator and Staff — both review Partnership/Renewal Requests
      // (PATCH /api/requests/:id is requireStaffAccess-gated as of the
      // 2026-08-27 full-parity revision). Auth. Personnel was previously
      // broadcast an FYI alert for every submission by every user org-wide,
      // including other Auth. Personnel and potential_partner accounts they
      // have no relationship to — not "their own" notifications, and not
      // actionable by them. The submitter doesn't notify themselves.
      // Institution-initiated: the actor (Admin/Staff) is also a reviewer, but the submitter doesn't
      // notify themselves (same principle as every other submission path here) — exclude them.
      // LAU (read-only monitoring) is told about every new Partnership Request too, never a College Partnership Report.
      const reviewerFilter = { role: { $in: collegeReport ? REQUEST_REVIEWER_ROLES : [...REQUEST_REVIEWER_ROLES, 'LAU'] } };
      if (institutionInitiated) reviewerFilter.id = { $ne: req.session.user.id };
      const reviewers = await db.collection('users')
        .find(reviewerFilter)
        .toArray();
      await notifyReviewers(db, reviewers, collegeReport
        ? {
          module: 'request',
          tag: 'College Partnership Report',
          icon: 'ri-government-line',
          color: 'success',
          title: `College partnership reported: ${entry.institution}`,
          desc: `${entry.requestedBy}${entry.unit ? ' (' + entry.unit + ')' : ''} sent a copy of an approved ${entry.type} with ${entry.institution}, ${entry.country} (${entry.startDate} to ${entry.endDate}). Review it and record it in the Registry.`
        }
        : {
          module: 'request',
          tag: isRenewal ? 'Renewal Request' : 'Partnership Request',
          icon: isRenewal ? 'ri-refresh-line' : 'ri-building-4-line',
          color: isRenewal ? 'info' : 'primary',
          title: submission ? `New MOA/MOU submission: ${entry.institution}`
            : isRenewal ? `Renewal initiated: ${entry.institution}`
              : institutionInitiated ? `New request initiated: ${entry.institution}`
                : `New request submitted: ${entry.institution}`,
          desc: submission
            ? `${entry.requestedBy} sent a MOA/MOU submission for ${entry.institution}.`
            : isRenewal
              ? `${entry.requestedBy} initiated a renewal request for ${entry.institution}.`
              : institutionInitiated
                ? `${req.session.user.name} initiated a partnership request on behalf of ${entry.requestedBy} for ${entry.institution}.`
                : `${entry.requestedBy} submitted a new partnership request for ${entry.institution}.`
        }, role => prLinkForRole(role, entry.id));

      // Institution-initiated: the receipt goes to the target partner (the request's owner of record),
      // never to the Admin/Staff actor who merely started it.
      const receiptRecipient = institutionInitiated ? targetPartner : req.session.user;
      emailSubmissionReceipt(receiptRecipient, collegeReport
        ? {
          tag: 'College Partnership Report',
          title: `Partnership report received: ${entry.institution}`,
          desc: `CSPC-CIRL received your copy of the approved ${entry.type} with ${entry.institution} (reference ${ref}). You will be notified by e-mail once CIRL records it in the Partnership Registry.`,
          link: prLinkForRole(receiptRecipient.role, entry.id)
        }
        : {
          tag: submission ? 'MOA/MOU Submission' : isRenewal ? 'Renewal Request' : 'Partnership Request',
          title: submission ? `MOA/MOU submission received: ${entry.institution}` : `Request received: ${entry.institution}`,
          desc: submission
            ? `Your MOA/MOU submission for ${entry.institution} was sent to CSPC-CIRL (reference ${ref}). You will be notified by e-mail as it is reviewed.`
            : institutionInitiated
              ? `CSPC-CIRL started a partnership request on your behalf for ${entry.institution}${entry.type ? ' (' + entry.type + ')' : ''} (reference ${ref}). You will be notified by e-mail as it is reviewed.`
              : `Your ${isRenewal ? 'renewal' : 'partnership'} request for ${entry.institution}${entry.type ? ' (' + entry.type + ')' : ''} was submitted to CSPC-CIRL (reference ${ref}). You will be notified by e-mail as it is reviewed.`,
          link: prLinkForRole(receiptRecipient.role, entry.id)
        });

      // Give the submitter their own copy in the Document Library — skipped
      // when an OCR attachment already exists, since that upload was already
      // archived there (avoids a duplicate entry for one submission). A MOA/MOU
      // submission and a College Partnership Report archive the file attached to them instead of a request record.
      // An institution-initiated request archives it under the target partner's own attribution
      // (entry.requestedBy/entry.submittedByEmail already resolve to the partner), same as if they'd
      // submitted it themselves.
      if (!submission && !collegeReport && (['Auth. Personnel', 'potential_partner'].includes(req.session.user.role) || institutionInitiated) && !entry.attachmentLink) {
        await archiveRequestRecordToLibrary(db, {
          requestType: 'partnership', requestId: entry.id, institution: entry.institution,
          type: entry.type, submittedBy: entry.requestedBy, submittedByEmail: entry.submittedByEmail
        });
      }
      // Document Library duplicate cleanup (2026-11): an OCR-confirmed attachment on a brand-new request
      // was archived before this request existed (see POST /api/ocr/confirm), so it has no
      // requestId/requestType yet — tag it now that the request has an id, so a later re-upload via
      // POST /api/requests/:id/documents can find it and mark it superseded
      // (supersedePreviousRequestDocuments) instead of silently leaving it behind as an untagged
      // duplicate.
      if (entry.attachmentLink) {
        await db.collection('documents').updateOne(
          { fileLink: entry.attachmentLink, requestId: { $exists: false } },
          { $set: { requestId: entry.id, requestType: 'partnership' } }
        );
      }
    }

    res.json({ success: true, request: entry });
  } catch (err) {
    console.error('❌ Request submit error:', err);
    res.status(500).json({ error: 'Unable to submit the request right now. Please try again.' });
  }
});

// A Partner's new Partnership Request is always handled by CIRL, so its Responsible CSPC Unit is fixed to 'CIRL'
// (the Partner form no longer asks for it, and anything sent is overridden). MOA/MOU submissions and renewals keep
// their own unit handling. Returns the fixed unit, or null when the caller's value should be used.
const PARTNER_REQUEST_UNIT = 'CIRL';
function partnerRequestUnit(user, request) {
  if (!user || user.role !== 'potential_partner') return null;
  if (request && (request.isSubmission || request.isRenewal)) return null;
  return PARTNER_REQUEST_UNIT;
}

// Edit a request that is still a Draft — self-service, ownership-checked.
// Once a request is submitted (Pending/Under Review/etc.) it can no longer be
// edited this way, only withdrawn.
app.patch('/api/requests/:id/edit', requireRequester, denyCollegeStaffPartnershipRequests, announce('request'), async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const target = await db.collection('requests').findOne({ id });
    if (!target) return res.status(404).json({ error: 'Request not found.' });

    const email = req.session.user ? req.session.user.email : '';
    if (target.submittedByEmail !== email) {
      return res.status(403).json({ error: 'You can only edit your own request.' });
    }
    if (target.status !== 'Draft') {
      return res.status(400).json({ error: 'Only draft requests can be edited. Withdraw a submitted request instead.' });
    }

    if (req.body.type !== undefined && req.body.type !== '' && !VALID_PARTNERSHIP_TYPES.includes(req.body.type)) {
      return res.status(400).json({ error: 'Agreement type must be one of: ' + VALID_PARTNERSHIP_TYPES.join(', ') + '.' });
    }
    const allowed = ['institution', 'country', 'type', 'nature', 'category', 'region', 'unit', 'startDate', 'endDate', 'notes', 'attachmentLink'];
    const patch = { updatedAt: new Date().toISOString() };
    for (const key of allowed) {
      if (req.body[key] !== undefined) patch[key] = req.body[key];
    }
    const fixedUnit = partnerRequestUnit(req.session.user, target);
    if (fixedUnit) patch.unit = fixedUnit;
    // Document Library duplicate cleanup (2026-11, revised): editing a draft to attach a DIFFERENT
    // OCR-confirmed file (re-upload/re-extract) must not leave the draft's previous Document Library
    // entry visible alongside the new one — mark it superseded (never deleted, so its link in the
    // request's own history timeline keeps working), tag the new file so later edits/re-uploads can find
    // it in turn. A patch that doesn't touch attachmentLink, or re-sends the same link, changes nothing
    // here. Looks the new document up by fileLink first (rather than assuming it's untagged) since OCR
    // confirm may have already tagged it with this same requestId itself.
    if (patch.attachmentLink && patch.attachmentLink !== target.attachmentLink) {
      const newDoc = await db.collection('documents').findOne({ fileLink: patch.attachmentLink });
      if (newDoc) {
        if (newDoc.requestId == null) {
          await db.collection('documents').updateOne({ id: newDoc.id }, { $set: { requestId: id, requestType: 'partnership' } });
        }
        await supersedePreviousRequestDocuments(db, id, 'partnership', newDoc.id);
      }
    }
    await db.collection('requests').updateOne({ id }, { $set: patch });
    const updated = await db.collection('requests').findOne({ id });
    res.json({ success: true, request: scopeLauReviewsForViewer(updated, req.session.user) });
  } catch (err) {
    console.error('❌ Request update error:', err);
    res.status(500).json({ error: 'Unable to update the request right now. Please try again.' });
  }
});

// Submit a previously-saved Draft for review — self-service, ownership-checked.
app.post('/api/requests/:id/submit', requireRequester, denyCollegeStaffPartnershipRequests, announce('request'), async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const target = await db.collection('requests').findOne({ id });
    if (!target) return res.status(404).json({ error: 'Request not found.' });

    const email = req.session.user ? req.session.user.email : '';
    if (target.submittedByEmail !== email) {
      return res.status(403).json({ error: 'You can only submit your own request.' });
    }
    if (target.status !== 'Draft') {
      return res.status(400).json({ error: 'Only draft requests can be submitted.' });
    }
    if (!target.institution || !target.country || !target.type || !target.nature) {
      return res.status(400).json({ error: 'Please complete institution, country, agreement type, and nature before submitting.' });
    }
    if (!VALID_PARTNERSHIP_TYPES.includes(target.type)) {
      // an older draft saved with a type the form no longer offers (LOI / JVA / Other): pick MOA or MOU, then submit
      return res.status(400).json({ error: 'Agreement type must be MOA or MOU. Edit the draft and choose one before submitting.' });
    }

    const existing = await db.collection('requests').findOne({
      institution: target.institution,
      status: { $in: ['Pending', 'Under Review'] },
      isSubmission: { $ne: true },
      id: { $ne: id }
    });
    if (existing) {
      return res.status(409).json({ error: 'A pending request for this institution already exists.' });
    }

    await db.collection('requests').updateOne({ id }, {
      $set: { status: 'Pending', date: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }), updatedAt: new Date().toISOString() }
    });
    const updated = await db.collection('requests').findOne({ id });
    await logActivity(db, req.session.user, 'SUBMIT',
      `Partnership request submitted: ${updated.institution} (${updated.type}) by ${updated.requestedBy}`, { category: 'Partnership Request', status: 'success' });

    // Same alerts as a request submitted directly (POST /api/requests): the reviewers (and LAU), and a receipt to the submitter.
    const reviewers = await db.collection('users').find({ role: { $in: [...REQUEST_REVIEWER_ROLES, 'LAU'] } }).toArray();
    await notifyReviewers(db, reviewers, {
      module: 'request',
      tag: updated.isRenewal ? 'Renewal Request' : 'Partnership Request',
      icon: updated.isRenewal ? 'ri-refresh-line' : 'ri-building-4-line',
      color: updated.isRenewal ? 'info' : 'primary',
      title: `New request submitted: ${updated.institution}`,
      desc: `${updated.requestedBy} submitted a new partnership request for ${updated.institution}.`
    }, role => prLinkForRole(role, id));
    emailSubmissionReceipt(req.session.user, {
      tag: 'Partnership Request',
      title: `Request received: ${updated.institution}`,
      desc: `Your partnership request for ${updated.institution} (${updated.type}) was submitted to CSPC-CIRL (reference #REQ-${String(id).padStart(3, '0')}). You will be notified by e-mail as it is reviewed.`,
      link: prLinkForRole(req.session.user.role, id)
    });

    if (['Auth. Personnel', 'potential_partner'].includes(req.session.user.role) && !updated.attachmentLink) {
      await archiveRequestRecordToLibrary(db, {
        requestType: 'partnership', requestId: id, institution: updated.institution,
        type: updated.type, submittedBy: updated.requestedBy, submittedByEmail: updated.submittedByEmail
      });
    }
    // 2026-11 (first-upload-goes-missing fix): a draft's attachmentLink is set at CREATION time (OCR-
    // confirmed before the request had an id, so its Document Library entry is still untagged — see
    // POST /api/requests' own identical step) and this route — submitting that SAME draft later — never
    // retro-tagged it, unlike POST /api/requests (brand-new, non-draft submission) and PATCH
    // /api/requests/:id/edit (attachmentLink changed) both already do. A draft submitted without ever
    // being edited fell through every one of those three paths and stayed untagged forever.
    if (updated.attachmentLink) {
      await db.collection('documents').updateOne(
        { fileLink: updated.attachmentLink, requestId: { $exists: false } },
        { $set: { requestId: id, requestType: 'partnership' } }
      );
    }

    res.json({ success: true, request: scopeLauReviewsForViewer(updated, req.session.user) });
  } catch (err) {
    console.error('❌ Request update error:', err);
    res.status(500).json({ error: 'Unable to update the request right now. Please try again.' });
  }
});

// Delete a Draft outright — self-service, ownership-checked. Submitted
// requests must be withdrawn instead (see /withdraw below), not deleted.
app.delete('/api/requests/:id', requireRequester, denyCollegeStaffPartnershipRequests, announce('request'), async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const target = await db.collection('requests').findOne({ id });
    if (!target) return res.status(404).json({ error: 'Request not found.' });

    const email = req.session.user ? req.session.user.email : '';
    if (target.submittedByEmail !== email) {
      return res.status(403).json({ error: 'You can only delete your own draft.' });
    }
    if (target.status !== 'Draft') {
      return res.status(400).json({ error: 'Only draft requests can be deleted.' });
    }
    await db.collection('requests').deleteOne({ id });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Request delete error:', err);
    res.status(500).json({ error: 'Unable to delete the request right now. Please try again.' });
  }
});

// Get partnership requests submitted by current user (by email)
app.get('/api/requests/mine', requireAuth, async (req, res) => {
  const email = req.session.user ? req.session.user.email : '';
  try {
    const db = getDb();
    const requests = await db.collection('requests')
      .find({ submittedByEmail: email })
      .sort({ id: -1 })
      .toArray();
    res.json(requests.map(r => scopeLauReviewsForViewer(r, req.session.user)));
  } catch (err) {
    console.error('❌ Requests list error:', err);
    res.status(500).json({ error: 'Unable to load your requests right now. Please try again.' });
  }
});

// Prevents re-running side effects (duplicate partnership-extension updates,
// duplicate notifications, duplicate activity-log entries, duplicate
// role-promotions) by rejecting a decision PATCH unless the request is still
// in an undecided state — closes B4 (Roadmap v2 Phase C2,
// docs/SYSTEM_AUDIT_2026-07-16.md): previously a request could be approved
// twice, rejected after already being approved, or approved after being
// withdrawn, each re-run re-executing every side effect.
const UNDECIDED_REQUEST_STATUSES = ['Pending', 'Under Review'];

// Lock Partnership Request Uploads After Approval (2026-11) — the single, shared definition of "this
// request is closed to new uploads/attachments," reused by every route that adds content to a
// Partnership Request (POST .../documents, POST .../lau-review, POST .../google-docs) instead of each
// one repeating its own status list. Deliberately the COMPLEMENT of UNDECIDED_REQUEST_STATUSES above
// rather than its own independent list — a request is either still undecided (open to uploads) or it
// isn't (locked); 'Draft' is excluded on purpose (a draft the owner hasn't even submitted yet is a
// different, pre-review case each route already handles on its own terms, not a "closed" one here).
// Checked against the DATABASE record passed in, never anything the client sends. Approval review
// (2026-11): once a request is Approved, converting it to the Partnership Registry never changes this
// status field again (it stays 'Approved' — confirmed by reading POST /api/partnerships' conversion
// path), so there is no separate "Converted" state this list needs to additionally cover. Withdrawn is
// included even though no live route can set it anymore (POST /api/requests/:id/withdraw is disabled) —
// a request withdrawn before that change still carries the status today and must stay locked.
const LOCKED_REQUEST_STATUSES = ['Approved', 'Rejected', 'Withdrawn'];
function isRequestUploadLocked(request) {
  return !!request && LOCKED_REQUEST_STATUSES.includes(request.status);
}

// Update partnership request status (approve / reject) — Administrator and
// Staff share this exact review authority as of 2026-08-27 (full parity).
app.patch('/api/requests/:id', requireStaffAccess, announce('request'), async (req, res) => {
  const id = parseInt(req.params.id);
  const { status, notes } = req.body;
  const validStatuses = ['Pending', 'Under Review', 'Approved', 'Rejected'];
  if (!validStatuses.includes(status)) {
    return res.status(400).json({ error: 'Invalid status.' });
  }
  try {
    const db = getDb();
    // EVERY status change needs a request that is still open - not only a decision. Without this, a stale review dialog
    // (or a direct call) could move a Rejected / Withdrawn / Approved request back to Under Review or Pending.
    const current = await db.collection('requests').findOne({ id });
    if (!current) return res.status(404).json({ error: 'Request not found.' });
    if (current.status === 'Draft') {
      return res.status(400).json({ error: 'This request is still a draft that its owner has not submitted, so it cannot be reviewed yet.' });
    }
    if (!UNDECIDED_REQUEST_STATUSES.includes(current.status)) {
      return res.status(400).json({ error: `This request has already been decided (current status: ${current.status}) and cannot be changed.` });
    }
    // Race fix (2026-11 audit, Critical #1): the filter is conditioned on the EXACT status just read above,
    // not merely "still undecided" — two concurrent decisions both pass the pre-check with the same stale
    // `current.status`, but only the first one's updateOne can still match it; the loser's matchedCount is
    // 0 and every side effect below (renewal extension, notifications, Document Library marking) never
    // runs for it. This is the same optimistic-concurrency pattern the `targets` collection already gets
    // for free from its unique index — this route has no such index to lean on, so the filter does the job.
    const updateResult = await db.collection('requests').updateOne(
      { id, status: current.status },
      { $set: { status, notes: notes || '', updatedAt: new Date().toISOString(), decidedBy: req.session.user.name } }
    );
    if (updateResult.matchedCount === 0) {
      return res.status(409).json({ error: 'This request was already updated. Please refresh.' });
    }
    const updated = await db.collection('requests').findOne({ id });
    if (!updated) return res.status(404).json({ error: 'Request not found.' });
    const action = status === 'Approved' ? 'APPROVE' : status === 'Rejected' ? 'REJECT' : 'EDIT';
    await logActivity(db, req.session.user, action,
      `Partnership request ${status.toLowerCase()}: ${updated.inst || updated.institution || 'ID #' + id} (${updated.type || ''})`, { category: 'Partnership Request', status: 'success' });

    // Document Library duplicate cleanup (2026-11): mark this request's CURRENT library entry (if it has
    // one — not every request has an attachment) as final now that it's been decided, so it reads as
    // the approved MOA/MOU rather than just another in-review draft version. superseded: { $ne: true }
    // targets only the current version — with marking-superseded (not deletion) now in place, older
    // versions of this same request can also match {requestId, requestType} and updateOne would
    // otherwise update whichever one Mongo happens to find first.
    if (status === 'Approved') {
      await db.collection('documents').updateOne(
        { requestId: id, requestType: 'partnership', superseded: { $ne: true } },
        { $set: { final: true, approvedAt: new Date().toISOString() } }
      );
    }

    // Approving a renewal request doesn't just flip its own status — it actually
    // extends the linked partnership record (new expiry + recomputed status).
    if (status === 'Approved' && updated.isRenewal && updated.renewalPartnershipId) {
      // computeStatusFromEnd() (below) is the one authoritative status rule in the app — every other read of
      // it (Reports & Analytics, Dashboard, the hourly lifecycle job) already uses it; this used to call a
      // second, independently-written copy (computePartnershipStatus(), now removed) that disagreed with it
      // on the expiry date itself (treated day 0 as already Expired, instead of still Expiring Soon), so a
      // just-renewed partnership could show one status here and a contradictory one an hour later when the
      // lifecycle job recomputed it. `|| 'Active'` preserves that function's old fallback for an unparseable
      // date — can't happen today (the renewal request's own proposedEndDate is validated at creation), but
      // this is still a $set write and must never store a null status.
      const newStatus = computeStatusFromEnd(updated.endDate) || 'Active';
      const parsedEnd = new Date(updated.endDate);
      const formattedEnd = isNaN(parsedEnd)
        ? updated.endDate
        : parsedEnd.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      const setFields = { end: formattedEnd, status: newStatus };
      if (!isNaN(parsedEnd)) setFields.endYear = parsedEnd.getFullYear();
      await db.collection('partnerships').updateOne({ id: updated.renewalPartnershipId }, { $set: setFields });
      await logActivity(db, req.session.user, 'RENEW',
        `Partnership renewed: ${updated.institution} — new expiry ${formattedEnd}`, { category: 'Partnership', status: 'success' });
    }

    // Notify the submitter directly (targeted — not part of the global staff
    // feed) so a potential_partner actually finds out their request moved.
    // Includes the 'Under Review' transition (previously silent) as the
    // "additional documents requested" signal — the Administrator has no
    // separate action for this, so re-using the existing status value avoids
    // adding a new field/workflow for what is still just a status change.
    if (['Approved', 'Rejected', 'Under Review'].includes(status) && updated.submittedByEmail) {
      const label = updated.isCollegeReport ? 'College Partnership Report' : updated.isRenewal ? 'Renewal Request' : 'Partnership Request';
      const submitter = await db.collection('users').findOne({ email: updated.submittedByEmail });
      const link = prLinkForRole(submitter && submitter.role, id);
      const what = updated.isSubmission ? 'MOA/MOU submission' : updated.isCollegeReport ? 'partnership report' : updated.isRenewal ? 'renewal request' : 'partnership request';
      let title, desc, icon, color;
      if (status === 'Under Review') {
        title = `Additional documents requested: ${updated.institution}`;
        desc = `The Administrator has requested additional documents or information for your ${what} (${updated.institution}).${notes ? ' Note: ' + notes : ''}`;
        icon = 'ri-file-add-line'; color = 'warning';
      } else {
        title = `${updated.isSubmission ? 'MOA/MOU Submission' : label} ${status}: ${updated.institution}`;
        icon = status === 'Approved' ? 'ri-checkbox-circle-line' : 'ri-close-circle-line';
        color = status === 'Approved' ? 'success' : 'danger';
        desc = status === 'Approved'
          ? (updated.isRenewal
            ? `Your renewal request for ${updated.institution} has been approved. The partnership has been extended.`
            : `Your ${what} for ${updated.institution} has been approved.`)
          : (updated.isRenewal
            ? `Your renewal request for ${updated.institution} was not approved.${notes ? ' Reason: ' + notes : ''}`
            : updated.isCollegeReport
              ? `CIRL did not record your partnership report for ${updated.institution} in the Registry.${notes ? ' Reason: ' + notes : ''}`
              : `Your ${what} for ${updated.institution} was not approved.${notes ? ' Reason: ' + notes : ''}`);
      }
      await notifyUsers(db, [updated.submittedByEmail], { module: 'request', tag: label, icon, color, title, desc, link });
    }

    // This route is requireStaffAccess-gated — only Administrator/Staff ever receive this response, and
    // both already have full lauReviews visibility — scopeLauReviewsForViewer is a no-op for them here.
    // Applied anyway for consistency with every other full-request response in this file, so this route
    // never becomes an exception if its RBAC guard ever changes.
    res.json({ success: true, request: scopeLauReviewsForViewer(updated, req.session.user) });
  } catch (err) {
    console.error('❌ Request decision error:', err);
    res.status(500).json({ error: 'Unable to process the request right now. Please try again.' });
  }
});

// Administrator or Staff uploads a supporting document while reviewing a
// Partnership Request draft/document collaboration timeline (2026-08-27
// revision). Either side of the conversation can add a new version here:
// Administrator/Staff (REQUEST_REVIEWER_ROLES, reviewing) or the request's
// own submitter (Auth. Personnel/potential_partner, revising their own
// draft) — never anyone else's request. Reuses the exact same secure
// upload workflow as everywhere else (uploadMiddleware's multer instance +
// verifyMagicBytes) and the Document Library's own archive function — the
// file is stored once, in the Document Library, and linked back from the
// request; it is not duplicated into a second, request-specific location.
// Ownership is always set to the requester's email (regardless of which
// side actually uploaded) so every version automatically appears in the
// requester's own Document Library view, and so the existing
// GET /uploads/documents/:filename ownership check already lets the true
// requester (and both reviewer roles) open any version — no changes needed
// there. Every version is pushed, never replaced — supportingDocuments is a
// running history, not a single current file.
app.post('/api/requests/:id/documents', requireAuth, announce('request'), (req, res) => {
  uploadDoc.single('document')(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large. Maximum size is 10MB.' : err.message;
      return res.status(400).json({ error: message });
    }
    if (err) {
      // clientSafe (set by uploadMiddleware.js's fileFilter): a deliberate validation message, safe to
      // show as-is. Anything else here is an unexpected failure (disk I/O, etc.) and must not echo raw
      // internals to the client.
      if (!err.clientSafe) console.error('❌ Request document upload error:', err);
      return res.status(400).json({ error: err.clientSafe ? err.message : 'Upload failed. Please try again.' });
    }
    const note = (req.body.note || '').trim().slice(0, 1000);
    // File is now OPTIONAL (2026-09-19) — notes alone are a legitimate new
    // version/draft entry. Only reject when NEITHER is present; a file with
    // no note, or a note with no file, are both still valid on their own.
    if (!req.file && !note) {
      return res.status(400).json({ error: 'Provide a file, a note, or both to add a new version.' });
    }
    if (req.file && !verifyMagicBytes(req.file)) {
      fs.unlink(req.file.path, () => { });
      return res.status(400).json({ error: 'Unsupported file type. Only PDF, JPG, JPEG, and PNG are accepted.' });
    }
    const id = parseInt(req.params.id);
    const actor = req.session.user;
    try {
      const db = getDb();
      const target = await db.collection('requests').findOne({ id });
      if (!target) {
        if (req.file) fs.unlink(req.file.path, () => { });
        return res.status(404).json({ error: 'Request not found.' });
      }

      const isReviewer = REQUEST_REVIEWER_ROLES.includes(actor.role);
      const isOwner = target.submittedByEmail && target.submittedByEmail === actor.email;
      if (!isReviewer && !isOwner) {
        if (req.file) fs.unlink(req.file.path, () => { });
        return res.status(403).json({ error: 'You are not authorized to upload documents to this request.' });
      }
      // isRequestUploadLocked (shared with POST .../lau-review and POST .../google-docs below) —
      // response unchanged from before centralizing this check.
      if (isRequestUploadLocked(target)) {
        if (req.file) fs.unlink(req.file.path, () => { });
        return res.status(400).json({ error: `This request has already been ${target.status.toLowerCase()} — no further documents can be added.` });
      }

      // Document Library attribution: a reviewer (Staff/Administrator)
      // uploading a new version FOR the requester must own that Document
      // Library entry themselves — not the requester — so it shows up in the
      // reviewer's own library (Document Library visibility is scoped by
      // uploadedByEmail; see OWN_SCOPE_ROLES/GET /api/documents). Previously
      // this always used target.submittedByEmail regardless of who actually
      // uploaded, so a reviewer's own upload silently never appeared in
      // their own Document Library. The request's own supportingDocuments
      // entry below already correctly used actor.email/actor.name for the
      // request-history record — only this separate Document Library archive
      // call had the bug. When the requester uploads their own revision
      // (isOwner), behavior is unchanged (actor IS the requester already).
      // A notes-only version has no file at all — skip the archive step
      // entirely rather than inventing a fake filename/Document Library
      // record for something that was never uploaded.
      // Duplicate-warning gate (2026-11): everything that used to happen unconditionally right here —
      // archive, supersede, push into supportingDocuments, status transition, notifications — now lives in
      // this one closure so it can be deferred behind an "Upload anyway"/"Cancel" choice when
      // findPossibleDuplicates matches something, while a plain re-upload with no match still runs it
      // immediately below, exactly as before. ackMeta (duplicateAcknowledged/acknowledgedBy/
      // acknowledgedAt/acknowledgedMatchIds) is only ever set by the accept path.
      async function finishUpload(ackMeta) {
        let documentId = null, fileLink = null;
        if (req.file) {
          // Document Library duplicate cleanup (2026-11, revised): keep exactly one CURRENT library entry
          // for this request — every new version (draft re-upload, MOA/MOU submission, College Report)
          // marks the previous one superseded instead of deleting it (never deleted, so its link in the
          // supportingDocuments timeline below keeps working — only superseded entries are hidden from
          // Document Library browsing). Called AFTER archiving so the new document's own id is the one
          // passed as "current", never the one that gets marked superseded by its own call.
          ({ documentId, fileLink } = await archiveToDocumentLibrary(req.file.path, req.file.originalname, {
            documentType: target.isSubmission ? 'MOA/MOU Submission' : expandDocTypeLabel(target.type),
            institution: target.institution,
            partner: target.institution,
            title: target.isCollegeReport
              ? `Approved ${target.type || 'Agreement'} – ${target.institution} (${target.unit ? target.unit + ' ' : ''}College Report #${id})`
              : `${target.isSubmission ? 'MOA/MOU Submission' : (target.type || 'Document')} – ${target.institution} (Request #${id})`
          }, Object.assign({
            uploadedBy: isReviewer ? actor.name : (target.requestedBy || 'Unknown'),
            uploadedByEmail: isReviewer ? actor.email : target.submittedByEmail,
            requestId: id,
            requestType: 'partnership'
          }, ackMeta || {})));
          await supersedePreviousRequestDocuments(db, id, 'partnership', documentId);
        }

        const docRecord = {
          documentId, fileLink,
          originalFilename: req.file ? req.file.originalname : null,
          uploadedAt: new Date().toISOString(), uploadedBy: actor.name,
          uploadedByEmail: actor.email, uploaderRole: actor.role,
          // visibility: 'shared' (2026-11, Communication Channels) — every supportingDocuments entry is
          // already visible to the Partner/LAU/Admin/Staff regardless of who uploaded it (no scoping
          // change here); this just stamps that explicitly, matching lauReviews' own 'internal' marker,
          // so the UI can group both arrays under one shared rendering path if it chooses to.
          visibility: 'shared',
          note, fileType: req.file ? req.file.mimetype : null, fileSize: req.file ? req.file.size : 0
        };
        const setFields = { updatedAt: new Date().toISOString() };
        // The file that goes with a brand-new MOA/MOU submission is part of the submission itself: it is not a "revised
        // draft", so it neither starts the review nor sends reviewers a second notification. Only the owner, only on a
        // submission that has no document yet, and only when the page says it is the initial attachment.
        // The same goes for the approved copy attached to a College Partnership Report.
        const initialSubmissionFile = !!(target.isSubmission || target.isCollegeReport) && isOwner && req.body.initial === '1'
          && !(Array.isArray(target.supportingDocuments) && target.supportingDocuments.length);
        // A new version puts the request back "in collaboration" — reuses the
        // existing Under Review status rather than inventing a new one (it
        // already means exactly this for Approve/Reject purposes too).
        if (target.status === 'Pending' && !initialSubmissionFile) setFields.status = 'Under Review';
        await db.collection('requests').updateOne({ id }, { $push: { supportingDocuments: docRecord }, $set: setFields });
        const updated = await db.collection('requests').findOne({ id });

        const fileLabel = req.file ? req.file.originalname : 'notes only';
        await logActivity(db, actor, 'EDIT',
          `Draft document uploaded for partnership request: ${target.institution} (${fileLabel})${note ? ' — "' + note + '"' : ''}`, { category: 'Partnership Request', status: 'success' });

        // Reviewer uploaded → notify the requester. Requester uploaded a
        // revision → notify every reviewer (same broadcast set used for a
        // brand-new submission), not just Administrator.
        if (isReviewer && target.submittedByEmail) {
          const submitter = await db.collection('users').findOne({ email: target.submittedByEmail });
          await notifyUsers(db, [target.submittedByEmail], {
            module: 'request',
            tag: target.isRenewal ? 'Renewal Request' : 'Partnership Request',
            icon: 'ri-file-upload-line',
            color: 'info',
            title: `New draft uploaded: ${target.institution}`,
            desc: req.file
              ? `${actor.name} uploaded "${req.file.originalname}" for your request (${target.institution}).${note ? ' Note: ' + note : ''}`
              : `${actor.name} added new notes for your request (${target.institution}).${note ? ' Note: ' + note : ''}`,
            link: prLinkForRole(submitter && submitter.role, id),
            downloadLink: fileLink
          });
        }
        // LAU monitors every Partnership Request, so a draft the Administrator/Staff uploads is announced to LAU too.
        if (isReviewer) {
          const lauUsers = await db.collection('users').find({ role: 'LAU', status: { $ne: 'Inactive' } }).toArray();
          await notifyReviewers(db, lauUsers, {
            module: 'request',
            tag: target.isRenewal ? 'Renewal Request' : 'Partnership Request',
            icon: 'ri-file-upload-line',
            color: 'info',
            title: `New draft uploaded: ${target.institution}`,
            desc: req.file
              ? `${actor.name} uploaded "${req.file.originalname}" for the request of ${target.institution}.${note ? ' Note: ' + note : ''}`
              : `${actor.name} added new notes to the request of ${target.institution}.${note ? ' Note: ' + note : ''}`
          }, role => prLinkForRole(role, id));
        } else if (isOwner && !initialSubmissionFile) {
          const reviewers = await db.collection('users').find({ role: { $in: REQUEST_REVIEWER_ROLES } }).toArray();
          await notifyReviewers(db, reviewers, {
            module: 'request',
            tag: target.isRenewal ? 'Renewal Request' : 'Partnership Request',
            icon: 'ri-file-upload-line',
            color: 'info',
            title: `Revised draft uploaded: ${target.institution}`,
            desc: req.file
              ? `${actor.name} uploaded a revised draft "${req.file.originalname}" for their request (${target.institution}).${note ? ' Note: ' + note : ''}`
              : `${actor.name} added new notes to their request (${target.institution}).${note ? ' Note: ' + note : ''}`
          }, role => prLinkForRole(role, id));
        }
        return { documentId, fileLink, updated };
      }

      let uploadFileHash = null;
      if (req.file) {
        const gate = await duplicateWarningGate({
          db, file: req.file, actor,
          extraction: { institution: target.institution, documentType: target.type },
          excludeRequestKey: { requestId: id, requestType: 'partnership' },
          archive: (ackMeta) => finishUpload(ackMeta)
        });
        if (gate.held) return res.json(gate.response);
        uploadFileHash = gate.fileHash;
      }
      const { documentId, fileLink, updated } = await finishUpload(uploadFileHash ? { fileHash: uploadFileHash } : {});

      // scopeLauReviewsForViewer (2026-11, LAU Internal Review leak audit): this route's isOwner branch
      // means the request's own submitter is a real caller here, not just reviewers — `updated` must never
      // reach them with lauReviews still attached.
      res.json({ success: true, documentId, fileLink, request: scopeLauReviewsForViewer(updated, req.session.user) });
    } catch (e) {
      // 2026-09-06 security hardening (Finding #6, follow-up sweep): a
      // failure here is most often a filesystem/disk error on the just-
      // written upload — never echo that raw path/message to the client.
      console.error('❌ Partnership request draft upload error:', e);
      res.status(500).json({ error: 'Unable to save the uploaded document right now. Please try again.' });
    }
  });
});

// LAU Internal Review Uploads (2026-11) — LAU may submit, on any Partnership Request it can already view
// (REQUEST_VIEW_ALL_ROLES), its own internal review: a revised document, notes, a status from
// LAU_REVIEW_STATUSES, or any combination — at least one of the three is required. This is deliberately a
// SEPARATE array (`lauReviews`) from `supportingDocuments` above, never mixed into it: supportingDocuments
// is part of the requester-visible draft-collaboration timeline (the requester is notified, sees every
// entry, and can download every file on it), while lauReviews must never reach the requester at all —
// scopeLauReviewsForViewer (declared above, near REQUEST_VIEW_ALL_ROLES) strips or scopes it on every
// response. No notification to the requester either — nothing here is information the requester is
// entitled to.
//
// Lock Partnership Request Uploads After Approval (2026-11 follow-up): THIS WAS DELIBERATELY UNBLOCKED
// by status when first built (an internal review was considered a separate annotation, not part of the
// Approve/Reject decision workflow) — now reversed. Once a request is Approved or Rejected, LAU can no
// longer submit a new review either, same as every other upload route on this request (isRequestUploadLocked,
// declared near UNDECIDED_REQUEST_STATUSES above).
app.post('/api/requests/:id/lau-review', requireLauOrReviewer, (req, res) => {
  uploadDoc.single('document')(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large. Maximum size is 10MB.' : err.message;
      return res.status(400).json({ error: message });
    }
    if (err) {
      if (!err.clientSafe) console.error('❌ LAU review upload error:', err);
      return res.status(400).json({ error: err.clientSafe ? err.message : 'Upload failed. Please try again.' });
    }
    const note = (req.body.note || '').trim().slice(0, 1000);
    const status = (req.body.status || '').trim();
    if (status && !LAU_REVIEW_STATUSES.includes(status)) {
      if (req.file) fs.unlink(req.file.path, () => { });
      return res.status(400).json({ error: 'Status must be one of: ' + LAU_REVIEW_STATUSES.join(', ') + '.' });
    }
    if (!req.file && !note && !status) {
      return res.status(400).json({ error: 'Provide a revised document, notes, a status, or any combination — at least one is required.' });
    }
    if (req.file && !verifyMagicBytes(req.file)) {
      fs.unlink(req.file.path, () => { });
      return res.status(400).json({ error: 'Unsupported file type. Only PDF, JPG, JPEG, and PNG are accepted.' });
    }
    const id = parseInt(req.params.id);
    const actor = req.session.user;
    try {
      const db = getDb();
      const target = await db.collection('requests').findOne({ id });
      if (!target) {
        if (req.file) fs.unlink(req.file.path, () => { });
        return res.status(404).json({ error: 'Request not found.' });
      }
      if (isRequestUploadLocked(target)) {
        if (req.file) fs.unlink(req.file.path, () => { });
        return res.status(409).json({ error: 'This request has been ' + target.status.toLowerCase() + '. Uploads are no longer allowed.' });
      }

      // requestType: 'partnership-lau-review' (not the plain 'partnership' POST /api/requests/:id/documents
      // above uses) is deliberate: isOwnerOfLinkedRequest's generic fallback branch would otherwise match
      // ANY requestType it doesn't special-case against `requests.submittedByEmail`, which would hand the
      // requester direct-URL access to this file via GET /uploads/documents/:filename — see the dedicated
      // branch added to isOwnerOfLinkedRequest for the other half of this.
      let documentId = null, fileLink = null;
      if (req.file) {
        ({ documentId, fileLink } = await archiveToDocumentLibrary(req.file.path, req.file.originalname, {
          documentType: 'LAU Internal Review',
          institution: target.institution,
          partner: target.institution,
          title: `LAU Internal Review – ${target.institution} (Request #${id})`
        }, {
          uploadedBy: actor.name,
          uploadedByEmail: actor.email,
          requestId: id,
          requestType: 'partnership-lau-review'
        }));
      }

      // authorRole (2026-11, Communication Channels): the Internal section is now a two-way conversation —
      // LAU and Administrator/Staff both post into this same lauReviews array, so each entry records which
      // side wrote it (shown in the UI, and used below to route the notification to "the other side").
      // visibility: 'internal' is stamped the same way supportingDocuments entries get 'shared' below —
      // not load-bearing for access control (lauReviews is never sent to the Partner at all, scoped
      // entirely by scopeLauReviewsForViewer/isOwnerOfLinkedRequest instead), just an explicit, queryable
      // marker matching the convention the task asked for.
      const reviewRecord = {
        documentId, fileLink,
        originalFilename: req.file ? req.file.originalname : null,
        fileType: req.file ? req.file.mimetype : null,
        fileSize: req.file ? req.file.size : 0,
        note: note || null,
        status: status || null,
        authorRole: actor.role,
        visibility: 'internal',
        submittedAt: new Date().toISOString(),
        submittedBy: actor.name,
        submittedByEmail: actor.email
      };
      await db.collection('requests').updateOne({ id }, { $push: { lauReviews: reviewRecord } });
      await logActivity(db, actor, 'EDIT',
        `Internal (LAU) entry submitted for partnership request: ${target.institution} by ${actor.role}${status ? ' — ' + status : ''}`, { category: 'Partnership Request', status: 'success' });

      // Notify "the other side" of this internal conversation — still deliberately content-free (no note
      // text, status value, or filename, even though both sides already see all of that in the request's
      // own Internal section): this only ever says a new entry was posted, never what it says.
      const notifyPayload = {
        module: 'request',
        tag: 'LAU Internal Review',
        icon: 'ri-shield-check-line',
        color: 'primary',
        title: `Internal note added: ${target.institution}`,
        desc: `${actor.name} (${actor.role}) posted a new internal entry for ${target.institution} (Request #${id}). Open the request to view it.`
      };
      if (actor.role === 'LAU') {
        const reviewers = await db.collection('users').find({ role: { $in: REQUEST_REVIEWER_ROLES } }).toArray();
        await notifyReviewers(db, reviewers, notifyPayload, role => prLinkForRole(role, id));
      } else {
        const lauUsers = await db.collection('users').find({ role: 'LAU', status: { $ne: 'Inactive' } }).toArray();
        if (lauUsers.length) await notifyUsers(db, lauUsers.map(u => u.email), { ...notifyPayload, link: prLinkForRole('LAU', id) });
      }

      res.json({ success: true, review: reviewRecord });
    } catch (e) {
      console.error('❌ LAU internal review save error:', e);
      res.status(500).json({ error: 'Unable to save the internal review right now. Please try again.' });
    }
  });
});

// Withdrawing a submitted request is disabled: once submitted, a request stays with CIRL until it is decided.
// The route is kept only so a direct call gets a clear refusal instead of a 404. Requests withdrawn before this
// change keep their "Withdrawn" status and are still shown (and counted as closed) everywhere.
app.post('/api/requests/:id/withdraw', requireRequester, denyCollegeStaffPartnershipRequests, (req, res) => {
  res.status(403).json({ error: 'Withdrawing a submitted request is no longer allowed.' });
});

// ── Document Requests (Auth. Personnel + potential_partner) ─────────────
// Replaces Personnel's old "new partnership" submission — a separate
// workflow from Partnership Requests. "Document(s) Requested" is a
// free-form multi-select (2026-09-02): requesters can pick any number of
// these suggestions and/or type entirely custom document names — this list
// is shown in the combobox but never enforced server-side (see the
// validation below, which only requires a non-empty array of strings).
const DOCUMENT_TYPE_SUGGESTIONS = [
  'Compliance requirements for international linkages and consortia (MAN)',
  'Universitas Airlangga - MOA',
  'MOUs',
  'Photos/Docs - IMC Japan',
  'Terminal Reports (International Activity); Year end report of activities',
  'QS Star Rating result',
  'Handbook or manual regarding student participation on internationalization',
  'International Linkages; International students/faculty'
];
// Fixed institutional signatory shown on every Fulfilled Document Request's
// "Approved By" line — this is a real, unchanging office designation (CIRL
// Head), not tied to whichever Staff/Administrator account processed the
// request, so it is intentionally a constant rather than session data.
const DR_APPROVER_NAME = 'Filmor J. Murillo';

// Document Request workflow (2026-09-04): the granular, ordered pipeline a
// document request moves through after being submitted/received, replacing
// the old binary Pending/Under Review decision model. Rejected remains a
// separate, non-sequential outcome reachable from any non-terminal stage —
// it is not part of the ordered pipeline itself (see docs/SYSTEM_AUDIT).
const DR_WORKFLOW_STATUSES = ['Received', 'Preparing', 'Awaiting for Approval', 'Approved', 'Release', 'Completed'];
const DR_TERMINAL_STATUSES = ['Completed', 'Rejected'];
// Pre-2026-09-04 status names, mapped to their canonical successor in the
// new pipeline. Existing records keep their stored `status` value untouched
// until the next time it's actually changed — this map lets every other
// part of the system (transition validation, UI display, the printable
// form) treat a legacy record identically to its canonical equivalent, with
// no bulk data migration required.
const DR_LEGACY_STATUS_MAP = { 'Pending': 'Received', 'Under Review': 'Preparing', 'Fulfilled': 'Completed' };
function canonicalDrStatus(status) {
  return DR_LEGACY_STATUS_MAP[status] || status;
}
// The one legitimate forward move from a given canonical status — skipping
// ahead or moving backward is rejected by the PATCH handler below. Returns
// null once the pipeline's final stage (Completed) is reached.
function drNextStatus(canonicalStatus) {
  const idx = DR_WORKFLOW_STATUSES.indexOf(canonicalStatus);
  return (idx === -1 || idx === DR_WORKFLOW_STATUSES.length - 1) ? null : DR_WORKFLOW_STATUSES[idx + 1];
}
// Additive: exposes each request's normalized pipeline position as
// `canonicalStatus` without touching the stored `status` field, so every
// list-returning endpoint (reviewer queue + the requester's own "mine" view)
// can consistently drive dropdown pre-selection, badge color/label, and the
// requester-facing progress checklist off one normalized value.
function withDrCanonicalStatus(requests) {
  return requests.map(r => ({ ...r, canonicalStatus: canonicalDrStatus(r.status) }));
}

// A document picked from the Document Library ("Browse Document Library") is shown on the draft timeline under
// its LIBRARY name (title), not the file name it was first uploaded with (2026-11-30: a linked file showed as
// "sample 2" — its original upload name — instead of the name it has in the library). The original extension is
// kept so downloads still open with the right program.
function libraryDocDisplayName(doc) {
  if (!doc) return null;
  const title = String(doc.title || '').trim();
  const ext = path.extname(doc.originalFilename || doc.fileLink || '').toLowerCase();
  if (!title) return doc.originalFilename || null;
  return ext && !title.toLowerCase().endsWith(ext) ? title + ext : title;
}
// Applies the library name to every linked entry of the given document requests — also fixes links saved
// before this change (they stored the original file name), and follows any later rename in the library.
async function withLinkedDocNames(db, requests) {
  const ids = new Set();
  requests.forEach(r => (r.supportingDocuments || []).forEach(d => { if (d && d.linked && d.documentId != null) ids.add(d.documentId); }));
  if (!ids.size) return requests;
  const docs = await db.collection('documents')
    .find({ id: { $in: [...ids] } }, { projection: { id: 1, title: 1, originalFilename: 1, fileLink: 1 } }).toArray();
  const byId = new Map(docs.map(d => [d.id, d]));
  return requests.map(r => ({
    ...r,
    supportingDocuments: (r.supportingDocuments || []).map(d => {
      if (!d || !d.linked || !byId.has(d.documentId)) return d;
      return { ...d, originalFilename: libraryDocDisplayName(byId.get(d.documentId)) || d.originalFilename };
    })
  }));
}

app.post('/api/document-requests', requireRequester, announce('documentRequest'), async (req, res) => {
  const { institution, notes, contactNumber, documentForm } = req.body;
  // Accept the new documentTypes array; fall back to the legacy singular
  // documentType string so older API callers/tests keep working unchanged.
  let documentTypes = Array.isArray(req.body.documentTypes)
    ? req.body.documentTypes
    : (req.body.documentType ? [req.body.documentType] : []);
  documentTypes = documentTypes
    .filter(t => typeof t === 'string')
    .map(t => t.trim().slice(0, 300))
    .filter(Boolean)
    .slice(0, 20);
  if (!institution || documentTypes.length === 0) {
    return res.status(400).json({ error: 'Missing required fields: institution, documentTypes.' });
  }
  try {
    const db = getDb();
    // A College Dean's contact number is the one entered when the account was registered — the request form shows it
    // read-only, and whatever the client sends is ignored here too. (An account registered without a number can still
    // type one on the request, as before.)
    let requestContactNumber = contactNumber || '';
    if (req.session.user && req.session.user.role === 'Auth. Personnel') {
      const me = await db.collection('users').findOne({ id: req.session.user.id }, { projection: { contactNumber: 1 } });
      if (me && me.contactNumber) requestContactNumber = me.contactNumber;
    }

    const entry = await insertWithNextId(db.collection('documentrequests'), (nextId) => ({
      id: nextId,
      institution: institution.trim(),
      documentTypes,
      // Joined display string kept for every place that already reads
      // documentType as free text (notifications, logs, table badges,
      // Document Library metadata) — avoids touching those call sites.
      documentType: documentTypes.join(', '),
      notes: notes || '',
      // Contact Number and Document Form (Printed/Digital Copy) exist solely to
      // populate the official CSPC-F-CIRL-04 printable form — no other part of
      // the app reads them.
      contactNumber: requestContactNumber,
      documentForm: documentForm || '',
      requestedBy: req.session.user ? req.session.user.name : 'Unknown',
      requestedByEmail: req.session.user ? req.session.user.email : '',
      status: 'Received', // pipeline's starting stage (see DR_WORKFLOW_STATUSES)
      date: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
      submittedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }));

    await logActivity(db, req.session.user, 'SUBMIT',
      `Document request submitted: ${entry.documentType} for ${entry.institution} by ${entry.requestedBy}`, { category: 'Document Request', status: 'success' });

    const reviewers = await db.collection('users').find({ role: { $in: REQUEST_REVIEWER_ROLES } }).toArray();
    await notifyReviewers(db, reviewers, {
      module: 'request',
      tag: 'Document Request',
      icon: 'ri-file-shield-2-line',
      color: 'secondary',
      title: `New document request submitted: ${entry.institution}`,
      desc: `${entry.requestedBy} requested a ${entry.documentType} document for ${entry.institution}.`
    }, role => drLinkForRole(role, entry.id));
    emailSubmissionReceipt(req.session.user, {
      tag: 'Document Request',
      title: `Document request received: ${entry.institution}`,
      desc: `Your request for ${entry.documentType} (${entry.institution}) was received by CSPC-CIRL. You will be notified by e-mail at each stage until it is completed.`,
      link: drLinkForRole(req.session.user.role, entry.id)
    });

    // Document Requests never have an upload step of their own, so this is
    // the only copy of the submission that ever lands in the requester's
    // Document Library — links to the existing printable form (built for the
    // print/PDF feature) rather than a fabricated file.
    if (['Auth. Personnel', 'potential_partner'].includes(req.session.user.role)) {
      await archiveRequestRecordToLibrary(db, {
        requestType: 'document', requestId: entry.id, institution: entry.institution,
        type: entry.documentType, submittedBy: entry.requestedBy, submittedByEmail: entry.requestedByEmail,
        viewLink: `/document-requests/${entry.id}/print`
      });
    }

    res.json({ success: true, request: entry });
  } catch (err) {
    console.error('❌ Document request submit error:', err);
    res.status(500).json({ error: 'Unable to submit the document request right now. Please try again.' });
  }
});

app.get('/api/document-requests/mine', requireRequester, async (req, res) => {
  const email = req.session.user ? req.session.user.email : '';
  try {
    const db = getDb();
    const requests = await db.collection('documentrequests')
      .find({ requestedByEmail: email })
      .sort({ id: -1 })
      .toArray();
    res.json(withDrCanonicalStatus(await withLinkedDocNames(db, requests)));
  } catch (err) {
    console.error('❌ Document requests list error:', err);
    res.status(500).json({ error: 'Unable to load your document requests right now. Please try again.' });
  }
});

// Cancel own document request — self-service, ownership-checked, allowed
// only at the pipeline's starting stage (Received, or its legacy equivalent
// Pending) before any reviewer has begun acting on it.
app.delete('/api/document-requests/:id', requireRequester, announce('documentRequest'), async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const target = await db.collection('documentrequests').findOne({ id });
    if (!target) return res.status(404).json({ error: 'Document request not found.' });

    const email = req.session.user ? req.session.user.email : '';
    if (target.requestedByEmail !== email) {
      return res.status(403).json({ error: 'You can only cancel your own document request.' });
    }
    if (canonicalDrStatus(target.status) !== 'Received') {
      return res.status(400).json({ error: 'Only newly-received document requests can be cancelled.' });
    }
    await db.collection('documentrequests').deleteOne({ id });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Document request cancel error:', err);
    res.status(500).json({ error: 'Unable to cancel the document request right now. Please try again.' });
  }
});

// Get all document requests (admin review queue) — requireStaffAccess so
// Administrator and Staff manage every Document Request (full parity,
// 2026-08-27) via the shared Requests page's Document Requests tab. Same
// reviewer-role scoping as GET /api/requests above: any other role sees
// only their own — moot in practice since only Administrator/Auth.
// Personnel/potential_partner can submit these (requireRequester), but kept
// consistent/correct rather than relying on that being permanently true.
app.get('/api/document-requests', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const email = req.session.user ? req.session.user.email : '';
    const filter = req.session.user && REQUEST_REVIEWER_ROLES.includes(req.session.user.role) ? {} : { requestedByEmail: email };
    const requests = await db.collection('documentrequests').find(filter).sort({ id: -1 }).toArray();
    res.json(withDrCanonicalStatus(await withLinkedDocNames(db, requests)));
  } catch (err) {
    console.error('❌ Document requests list error:', err);
    res.status(500).json({ error: 'Unable to load document requests right now. Please try again.' });
  }
});

// Notification copy per workflow stage — 'Received' is deliberately absent
// (it is the request's starting state at submission time, never something a
// reviewer transitions it INTO, so there is nothing new to tell the
// requester). Rejected keeps its own distinct branch below since it isn't
// part of the ordered pipeline these describe.
const DR_STATUS_NOTIFICATION_COPY = {
  'Preparing': { icon: 'ri-tools-line', color: 'info', verb: 'is now being prepared' },
  'Awaiting for Approval': { icon: 'ri-time-line', color: 'warning', verb: 'is awaiting approval' },
  'Approved': { icon: 'ri-checkbox-circle-line', color: 'success', verb: 'has been approved' },
  'Release': { icon: 'ri-file-transfer-line', color: 'primary', verb: 'is ready for release' },
  'Completed': { icon: 'ri-checkbox-circle-fill', color: 'success', verb: 'has been completed. Check the Document Library for the uploaded file' }
};

// Advance (or reject) a document request through the workflow — Administrator
// or Staff (full parity). `status` accepts both the current canonical stage
// names and any pre-2026-09-04 legacy name (Pending/Under Review/Fulfilled),
// which is normalized to its canonical equivalent before validation/storage
// so every write from here on uses only the canonical vocabulary.
app.patch('/api/document-requests/:id', requireStaffAccess, announce('documentRequest'), async (req, res) => {
  const id = parseInt(req.params.id);
  const { remark, receivedBy } = req.body;
  const status = canonicalDrStatus(req.body.status);
  const validTargets = [...DR_WORKFLOW_STATUSES, 'Rejected'];
  if (!validTargets.includes(status)) {
    return res.status(400).json({ error: 'Invalid status.' });
  }
  try {
    const db = getDb();
    const current = await db.collection('documentrequests').findOne({ id });
    if (!current) return res.status(404).json({ error: 'Document request not found.' });
    const currentCanonical = canonicalDrStatus(current.status);

    if (DR_TERMINAL_STATUSES.includes(currentCanonical)) {
      return res.status(400).json({ error: `This request has already been decided (current status: ${current.status}) and cannot be changed.` });
    }
    if (status !== 'Rejected') {
      // Reject is reachable from any non-terminal stage (handled above);
      // every other target must be exactly the next stage in the pipeline —
      // no skipping ahead, no moving backward.
      const expectedNext = drNextStatus(currentCanonical);
      if (status !== expectedNext) {
        return res.status(400).json({
          error: expectedNext
            ? `Invalid status transition: "${currentCanonical}" can only move to "${expectedNext}" next, not "${status}".`
            : `"${currentCanonical}" cannot be advanced further.`
        });
      }
    }

    const now = new Date().toISOString();
    // decidedBy/updatedAt track who last touched the status, for audit
    // purposes. The printable form's "Approved By" line is a fixed
    // institutional signatory (DR_APPROVER_NAME, rendered in drFormFields
    // below) and is never taken from this field.
    const setFields = { status, remark: remark || '', updatedAt: now, decidedBy: req.session.user.name };
    if (status === 'Approved') {
      setFields.approvedAt = now;
    }
    if (status === 'Release') {
      // Released By must reflect real data, never a hand-typed/hardcoded
      // name: it is always whoever is actually performing the release (the
      // authenticated actor), regardless of what the client sends.
      setFields.releasedBy = req.session.user.name;
      setFields.releasedAt = now;
    }
    // Tracked across the whole handler so the response below can tell the client to show a warning toast
    // — set only when this transition is the one actually reaching Completed with nothing uploaded yet.
    let noSignatureWarning = false;
    if (status === 'Completed') {
      // Received By defaults to the request's own requester (the person the
      // documents were requested for) but a reviewer may override it — e.g.
      // when a different, named representative physically collects the
      // documents on the requester's behalf.
      setFields.receivedBy = (receivedBy && receivedBy.trim()) || current.requestedBy || '';
      setFields.receivedAt = now;
      // Snapshot (2026-11): freeze which signature file this request's printable form uses from now on,
      // so replacing or removing the org's current signature later never changes a form that was already
      // Completed. `null` here (no signature uploaded yet) is itself the frozen answer — the form keeps
      // generating with a blank space even if a signature is uploaded afterward.
      const currentSignature = await signatureService.getCurrentSignature(db);
      setFields.signatureFileIdAtCompletion = currentSignature ? currentSignature.fileId : null;
      noSignatureWarning = !currentSignature;
    }
    // Every transition — including automatic ones elsewhere in this file —
    // is appended to statusHistory, never overwritten, so the full audit
    // trail of who moved the request through which stages and when is
    // always reconstructable straight from the request document itself.
    const historyEntry = { from: current.status, to: status, at: now, by: req.session.user.name, byEmail: req.session.user.email, remark: remark || '' };

    // Race fix (2026-11 audit, Critical #1): conditioned on the EXACT status just read above (current.status,
    // not just "non-terminal") — the multi-stage pipeline validated `status !== expectedNext` against that
    // exact value, so a looser "still open" filter could let a stale transition apply itself on top of a
    // DIFFERENT concurrent transition that already moved the record elsewhere. matchedCount === 0 means
    // someone else won the race; every side effect below (signature snapshot on Completed, notifications)
    // never runs for the loser.
    const updateResult = await db.collection('documentrequests').updateOne(
      { id, status: current.status },
      { $set: setFields, $push: { statusHistory: historyEntry } }
    );
    if (updateResult.matchedCount === 0) {
      return res.status(409).json({ error: 'This request was already updated. Please refresh.' });
    }
    const updated = await db.collection('documentrequests').findOne({ id });
    if (!updated) return res.status(404).json({ error: 'Document request not found.' });

    const action = status === 'Completed' ? 'APPROVE' : status === 'Rejected' ? 'REJECT' : 'EDIT';
    await logActivity(db, req.session.user, action,
      `Document request status changed to "${status}": ${updated.documentType} for ${updated.institution} (requested by ${updated.requestedBy})`, { category: 'Document Request', status: 'success' });

    // Targeted notification to the requester only (Auth. Personnel or, since
    // 2026-07-22, potential_partner) — every stage except the starting
    // 'Received' state notifies, plus the separate Rejected outcome.
    if (updated.requestedByEmail && (status === 'Rejected' || DR_STATUS_NOTIFICATION_COPY[status])) {
      const requester = await db.collection('users').findOne({ email: updated.requestedByEmail });
      const link = drLinkForRole(requester && requester.role, id);
      let title, desc, icon, color;
      if (status === 'Rejected') {
        title = `Document Request Rejected: ${updated.documentType} for ${updated.institution}`;
        icon = 'ri-close-circle-line'; color = 'danger';
        desc = `Your request for a ${updated.documentType} document (${updated.institution}) was not fulfilled.${remark ? ' Reason: ' + remark : ''}`;
      } else {
        const copy = DR_STATUS_NOTIFICATION_COPY[status];
        title = `Document Request ${status}: ${updated.documentType} for ${updated.institution}`;
        icon = copy.icon; color = copy.color;
        desc = `Your request for a ${updated.documentType} document (${updated.institution}) ${copy.verb}.${remark ? ' Note: ' + remark : ''}`;
      }
      await notifyUsers(db, [updated.requestedByEmail], { module: 'request', tag: 'Document Request', icon, color, title, desc, link });
    }

    res.json({ success: true, request: updated, noSignatureWarning });
  } catch (err) {
    console.error('❌ Document request decision error:', err);
    res.status(500).json({ error: 'Unable to update the document request right now. Please try again.' });
  }
});

// Document Request draft/document collaboration timeline (2026-08-27,
// mirrors POST /api/requests/:id/documents above exactly). Either side can
// add a new version: Administrator/Staff (REQUEST_REVIEWER_ROLES) or the
// request's own submitter (Auth. Personnel/potential_partner). Reuses the
// exact same secure upload workflow and Document Library archive function
// as everywhere else — the file is stored once and linked back from the
// request, never duplicated. Ownership is always set to the requester's
// email (regardless of who actually uploaded it) so the existing
// GET /uploads/documents/:filename ownership check already lets the true
// requester and both reviewer roles open any version — no changes needed
// there. Every version is pushed, never replaced.
app.post('/api/document-requests/:id/documents', requireAuth, announce('documentRequest'), (req, res) => {
  uploadDoc.single('document')(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large. Maximum size is 10MB.' : err.message;
      return res.status(400).json({ error: message });
    }
    if (err) {
      if (!err.clientSafe) console.error('❌ Document request upload error:', err);
      return res.status(400).json({ error: err.clientSafe ? err.message : 'Upload failed. Please try again.' });
    }
    const note = (req.body.note || '').trim().slice(0, 1000);
    // Select Existing Documents (2026-11) — link one or more records already in the acting reviewer's own
    // Document Library instead of (or alongside) uploading a new file. Accepts a JSON array, a real array
    // (repeated form field), or a single value.
    let linkedDocIds = [];
    if (Array.isArray(req.body.documentIds)) linkedDocIds = req.body.documentIds;
    else if (typeof req.body.documentIds === 'string' && req.body.documentIds.trim()) {
      try {
        const parsed = JSON.parse(req.body.documentIds);
        linkedDocIds = Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        linkedDocIds = [req.body.documentIds];
      }
    }
    linkedDocIds = [...new Set(linkedDocIds.map((x) => parseInt(x)).filter(Boolean))];

    // File is OPTIONAL (2026-09-19), and linking existing documents (2026-11) is a third alternative to
    // uploading — reject only when none of the three (file, note, link selection) is present.
    if (!req.file && !note && !linkedDocIds.length) {
      return res.status(400).json({ error: 'Provide a file, a note, or select at least one existing document.' });
    }
    if (req.file && !verifyMagicBytes(req.file)) {
      fs.unlink(req.file.path, () => { });
      return res.status(400).json({ error: 'Unsupported file type. Only PDF, JPG, JPEG, and PNG are accepted.' });
    }
    const id = parseInt(req.params.id);
    const actor = req.session.user;
    try {
      const db = getDb();
      const target = await db.collection('documentrequests').findOne({ id });
      if (!target) {
        if (req.file) fs.unlink(req.file.path, () => { });
        return res.status(404).json({ error: 'Document request not found.' });
      }

      const isReviewer = REQUEST_REVIEWER_ROLES.includes(actor.role);
      const isOwner = target.requestedByEmail && target.requestedByEmail === actor.email;
      // College Dean (role "Auth. Personnel") can submit a Document Request and track its drafts, but does not
      // upload new versions itself — only a reviewer (Administrator/Staff) or an owning potential_partner may.
      const canUpload = isReviewer || (isOwner && actor.role === 'potential_partner');
      if (!canUpload) {
        if (req.file) fs.unlink(req.file.path, () => { });
        return res.status(403).json({ error: 'You are not authorized to upload documents to this request.' });
      }
      if (DR_TERMINAL_STATUSES.includes(canonicalDrStatus(target.status))) {
        if (req.file) fs.unlink(req.file.path, () => { });
        return res.status(400).json({ error: `This document request has already been ${target.status.toLowerCase()} — no further documents can be added.` });
      }

      // A reviewer (Administrator/Staff) may link ANY document already in the system — they already have
      // unrestricted read access to any document once it's attached to a request they review (the same
      // REQUEST_REVIEWER_ROLES exemption GET /uploads/documents/:filename grants), so this matches an
      // authorization level they already hold rather than granting a new one; it also directly satisfies
      // "display documents already stored in the system" rather than only the acting reviewer's own
      // uploads. A potential_partner submitter linking their OWN existing upload stays restricted to their
      // own Document Library (SELF_UPLOAD_ONLY_ROLES' own download restriction — broadening this for them
      // would be a real new exposure, not an alignment). Either way, any id that doesn't resolve within the
      // applicable scope fails the WHOLE request, rather than silently skipping it, so the actor is never
      // left thinking something linked when it didn't, and a request body can't be used to probe for ids
      // outside that scope by manipulating documentIds.
      let linkedDocs = [];
      if (linkedDocIds.length) {
        const linkFilter = isReviewer
          ? { id: { $in: linkedDocIds } }
          : { id: { $in: linkedDocIds }, uploadedByEmail: actor.email };
        linkedDocs = await db.collection('documents').find(linkFilter).toArray();
        if (linkedDocs.length !== linkedDocIds.length) {
          if (req.file) fs.unlink(req.file.path, () => { });
          return res.status(400).json({ error: 'One or more selected documents were not found or are not available to you.' });
        }
        // Preserve selection order rather than whatever order MongoDB returns.
        linkedDocs = linkedDocIds.map((docId) => linkedDocs.find((d) => d.id === docId));
      }

      // Same reviewer-attribution fix as POST /api/requests/:id/documents
      // above — a reviewer's own Document Library upload must be owned by
      // the reviewer (actor), not the requester, or it never appears in the
      // reviewer's own library. A notes-only version has no file at all —
      // skip the archive step entirely rather than inventing a fake
      // filename/Document Library record for something never uploaded.
      // Duplicate-warning gate (2026-11) — see /api/requests/:id/documents above for the same pattern.
      // Linking an already-archived document (linkedDocs) never goes through this: it creates no new file
      // and no new `documents` record, so there's nothing new to check for duplication.
      async function finishUpload(ackMeta) {
        let documentId = null, fileLink = null;
        if (req.file) {
          ({ documentId, fileLink } = await archiveToDocumentLibrary(req.file.path, req.file.originalname, {
            documentType: expandDocTypeLabel(target.documentType),
            institution: target.institution,
            partner: target.institution,
            title: `${target.documentType || 'Document'} – ${target.institution} (Doc Request #${id})`
          }, Object.assign({
            uploadedBy: isReviewer ? actor.name : (target.requestedBy || 'Unknown'),
            uploadedByEmail: isReviewer ? actor.email : target.requestedByEmail,
            requestId: id,
            requestType: 'document'
          }, ackMeta || {})));
        }

        const now = new Date().toISOString();
        const newRecords = [];
        if (req.file) {
          newRecords.push({
            documentId, fileLink,
            originalFilename: req.file.originalname,
            uploadedAt: now, uploadedBy: actor.name,
            uploadedByEmail: actor.email, uploaderRole: actor.role,
            note, fileType: req.file.mimetype, fileSize: req.file.size, linked: false
          });
        }
        // Linking an existing document never creates a new file or a new `documents` record — it only adds
        // a reference (documentId + the original's own fileLink) to this request's timeline. Preserves the
        // original's own metadata/storage location/ownership entirely untouched.
        linkedDocs.forEach((doc) => {
          newRecords.push({
            documentId: doc.id, fileLink: doc.fileLink,
            originalFilename: libraryDocDisplayName(doc),
            uploadedAt: now, uploadedBy: actor.name,
            uploadedByEmail: actor.email, uploaderRole: actor.role,
            note, fileType: EXT_MIME_TYPES[path.extname(doc.fileLink || '').toLowerCase()] || null, fileSize: null, linked: true
          });
        });
        // A note-only contribution (no file, no link) is still one timeline entry.
        if (!newRecords.length) {
          newRecords.push({
            documentId: null, fileLink: null, originalFilename: null,
            uploadedAt: now, uploadedBy: actor.name,
            uploadedByEmail: actor.email, uploaderRole: actor.role,
            note, fileType: null, fileSize: 0, linked: false
          });
        }

        const setFields = { updatedAt: now };
        // A reviewer's first draft contribution signals work has actually begun —
        // auto-advance Received → Preparing (recorded in statusHistory like
        // every other transition) rather than requiring a separate manual
        // status click for what just happened anyway. Notes-only (or a link-only
        // contribution) counts too — it's still real review progress.
        const pushOps = { supportingDocuments: { $each: newRecords } };
        if (canonicalDrStatus(target.status) === 'Received') {
          setFields.status = 'Preparing';
          pushOps.statusHistory = { from: target.status, to: 'Preparing', at: now, by: actor.name, byEmail: actor.email, remark: 'Auto-advanced on first draft upload' };
        }
        await db.collection('documentrequests').updateOne({ id }, { $push: pushOps, $set: setFields });
        const updated = await db.collection('documentrequests').findOne({ id });

        const parts = [];
        if (req.file) parts.push(`uploaded "${req.file.originalname}"`);
        if (linkedDocs.length) parts.push(`linked ${linkedDocs.length} existing document${linkedDocs.length === 1 ? '' : 's'} (${linkedDocs.map((d) => d.title).join(', ')})`);
        if (!parts.length) parts.push('added notes');
        const actionSummary = parts.join(' and ');

        await logActivity(db, actor, 'EDIT',
          `Draft update for document request: ${target.institution} — ${actionSummary}${note ? ' — "' + note + '"' : ''}`, { category: 'Document Request', status: 'success' });

        // Reviewer contributed → notify the requester. Requester uploaded a
        // revision → notify every reviewer, same broadcast set used for a
        // brand-new submission.
        if (isReviewer && target.requestedByEmail) {
          const requester = await db.collection('users').findOne({ email: target.requestedByEmail });
          await notifyUsers(db, [target.requestedByEmail], {
            module: 'request',
            tag: 'Document Request',
            icon: 'ri-file-upload-line',
            color: 'info',
            title: `New draft uploaded: ${target.institution}`,
            desc: `${actor.name} ${actionSummary} for your document request (${target.institution}).${note ? ' Note: ' + note : ''}`,
            link: drLinkForRole(requester && requester.role, id),
            downloadLink: fileLink || (linkedDocs[0] && linkedDocs[0].fileLink) || null
          });
        } else if (isOwner) {
          const reviewers = await db.collection('users').find({ role: { $in: REQUEST_REVIEWER_ROLES } }).toArray();
          await notifyReviewers(db, reviewers, {
            module: 'request',
            tag: 'Document Request',
            icon: 'ri-file-upload-line',
            color: 'info',
            title: `Revised draft uploaded: ${target.institution}`,
            desc: `${actor.name} ${actionSummary} for their document request (${target.institution}).${note ? ' Note: ' + note : ''}`
          }, role => drLinkForRole(role, id));
        }
        return { documentId, fileLink, updated };
      }

      let uploadFileHash = null;
      if (req.file) {
        const gate = await duplicateWarningGate({
          db, file: req.file, actor,
          extraction: { institution: target.institution, documentType: target.documentType },
          excludeRequestKey: { requestId: id, requestType: 'document' },
          archive: (ackMeta) => finishUpload(ackMeta)
        });
        if (gate.held) return res.json(gate.response);
        uploadFileHash = gate.fileHash;
      }
      const { documentId, fileLink, updated } = await finishUpload(uploadFileHash ? { fileHash: uploadFileHash } : {});
      const [namedRequest] = updated ? await withLinkedDocNames(db, [updated]) : [updated];
      res.json({ success: true, documentId, fileLink, linkedCount: linkedDocs.length, request: namedRequest });
    } catch (e) {
      console.error('❌ Document request draft upload error:', e);
      res.status(500).json({ error: 'Unable to save the uploaded document right now. Please try again.' });
    }
  });
});

// ── Document Request — printable CSPC-F-CIRL-04 form (view/print/PDF) ───────
// Administrator and Staff (full parity, 2026-08-27) may access any request;
// every other role may only access their own — same ownership rule already
// enforced on DELETE /api/document-requests/:id above.
function canAccessDocumentRequest(user, target) {
  return REQUEST_REVIEWER_ROLES.includes(user.role) || target.requestedByEmail === user.email;
}

// Shared formatting so the HTML print view and the PDFKit download show
// identical values.
async function drFormFields(r) {
  const dtSource = r.submittedAt || r.date;
  const dt = dtSource ? new Date(dtSource) : null;
  const dateTimeStr = dt && !isNaN(dt)
    ? dt.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
    : (r.date || '—');
  // New records store documentTypes as a free-form array (rendered as-is,
  // one line per item). Records created before 2026-09-02 only have the
  // legacy single documentType short code (MOA/MOU/Accreditation) — expand
  // that to its full label exactly as the form always displayed it, so
  // historical requests keep printing unchanged.
  const documentItems = (Array.isArray(r.documentTypes) && r.documentTypes.length)
    ? r.documentTypes
    : (r.documentType ? [`${expandDocTypeLabel(r.documentType)} (${r.documentType})`] : []);
  const fmtDate = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  };
  // The official approval section only appears once the request has actually
  // reached the Approved stage (or beyond — Release/Completed) in the
  // pipeline, or its legacy Fulfilled equivalent: a Received/Preparing/
  // Awaiting for Approval/Rejected request must not display a signature for
  // a decision that hasn't (or won't) happen. Released By / Received By
  // below print unconditionally from whatever is actually on the record
  // (blank until their own stage is reached) — no gating needed there.
  const canonical = canonicalDrStatus(r.status);
  const isFulfilled = ['Approved', 'Release', 'Completed'].includes(canonical);
  // The Head's actual e-signature image (2026-11) is gated more strictly than the approver NAME/TITLE
  // text above: it only ever appears once the request is truly Completed (not merely Approved/Release),
  // and only using the exact file snapshotted at that moment — see signatureFileIdAtCompletion and
  // services/signatureService.js. Checking live `canonical` here (not a stored boolean) is what makes a
  // request moved back off Completed lose the signature again on its own, with no extra code.
  // 2026-11 audit fix (Critical/High #3): the signature now lives in MongoDB, not on local disk — this
  // lookup is an async DB read (getSignatureBytes), which is what makes drFormFields itself async.
  const approverSignature = canonical === 'Completed'
    ? await signatureService.resolveSignatureFileForRequest(getDb(), r)
    : null;
  return {
    dateTimeStr, documentItems, fmtDate, isFulfilled,
    approverName: isFulfilled ? DR_APPROVER_NAME : '',
    approvedDateStr: isFulfilled ? fmtDate(r.approvedAt || r.updatedAt) : '',
    approverSignature,
    hasApproverSignature: !!approverSignature
  };
}

app.get('/document-requests/:id/print', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const target = await db.collection('documentrequests').findOne({ id });
    if (!target) return res.status(404).send('Document request not found.');
    if (!canAccessDocumentRequest(req.session.user, target)) {
      return res.status(403).send('You are not authorized to view this document request.');
    }
    res.render('print/document_request_print', { r: target, ...(await drFormFields(target)) });
  } catch (err) {
    res.status(500).send('Failed to render the document request form.');
  }
});

app.get('/api/document-requests/:id/pdf', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const target = await db.collection('documentrequests').findOne({ id });
    if (!target) return res.status(404).json({ error: 'Document request not found.' });
    if (!canAccessDocumentRequest(req.session.user, target)) {
      return res.status(403).json({ error: 'You are not authorized to download this document request.' });
    }
    await renderDocumentRequestPdf(res, target);
  } catch (err) {
    console.error('❌ Document request PDF error:', err);
    res.status(500).json({ error: 'Unable to generate the document right now. Please try again.' });
  }
});

// Serves the Head's e-signature image for exactly ONE Document Request's own printable/PDF view — gated
// by the same canAccessDocumentRequest check as the print/PDF routes above, never a static/public path
// (see services/signatureService.js). Only returns bytes once the request is actually Completed and a
// signature was snapshotted for it; everything else (wrong status, no snapshot, file missing) is a plain
// 404, which the browser print view's <img onerror> below treats as "no signature" rather than an error.
app.get('/api/document-requests/:id/signature-image', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const target = await db.collection('documentrequests').findOne({ id });
    if (!target) return res.status(404).end();
    if (!canAccessDocumentRequest(req.session.user, target)) return res.status(403).end();

    // ETag/Cache-Control (2026-11 Batch 1 follow-up): derived from signatureFileIdAtCompletion itself —
    // once a request is Completed this value is frozen forever (the whole point of the snapshot), so the
    // bytes it resolves to can never change again; a day-long private cache is exactly as safe as that
    // invariant already guarantees. A request that isn't (or is no longer) Completed has no stable fileId
    // and is never cached at all, so a status reverted off Completed stops showing a stale cached image.
    const canonical = canonicalDrStatus(target.status);
    const fileId = canonical === 'Completed' ? target.signatureFileIdAtCompletion : null;
    const etag = fileId ? `"${fileId}"` : null;
    if (etag && req.get('If-None-Match') === etag) {
      res.set('Cache-Control', 'private, max-age=86400');
      res.set('ETag', etag);
      return res.status(304).end();
    }

    const { approverSignature } = await drFormFields(target);
    if (!approverSignature) {
      res.set('Cache-Control', 'no-store');
      return res.status(404).end();
    }
    res.set('Content-Type', approverSignature.mimetype);
    if (etag) {
      res.set('Cache-Control', 'private, max-age=86400');
      res.set('ETag', etag);
    } else {
      res.set('Cache-Control', 'no-store');
    }
    res.send(approverSignature.buffer);
  } catch (err) {
    console.error('❌ Document request signature image error:', err);
    res.status(500).end();
  }
});

// ── Head's E-Signature (2026-11) — one organization-wide asset (never a per-user signature), managed
// from Admin/Staff → Requests → Document Requests → "Add E-Sign". Applied only to a Document Request's
// printable form once it is Completed (see drFormFields/renderDocumentRequestPdf above and
// services/signatureService.js); Administrator and Staff share full read/write parity here, matching
// requireStaffAccess's existing convention everywhere else in this file.
app.get('/api/settings/signature', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const current = await signatureService.getCurrentSignature(db);
    if (!current) return res.json({ success: true, hasSignature: false });
    const bytes = await signatureService.getSignatureBytes(db, current.fileId);
    const dataUri = bytes ? `data:${bytes.mimetype};base64,${bytes.buffer.toString('base64')}` : null;
    res.json({
      success: true,
      hasSignature: !!dataUri,
      dataUri,
      uploadedBy: current.uploadedBy,
      uploadedAt: current.uploadedAt
    });
  } catch (err) {
    console.error('❌ Get signature error:', err);
    res.status(500).json({ error: 'Unable to load the signature right now. Please try again.' });
  }
});

app.post('/api/settings/signature', requireStaffAccess, (req, res) => {
  uploadSignature.single('signature')(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large. Maximum size is 2MB.' : err.message;
      return res.status(400).json({ error: message });
    }
    if (err) {
      if (!err.clientSafe) console.error('❌ Signature upload error:', err);
      return res.status(400).json({ error: err.clientSafe ? err.message : 'Upload failed. Please try again.' });
    }
    if (!req.file) return res.status(400).json({ error: 'Choose or draw a signature first.' });
    if (!verifyMagicBytes(req.file)) {
      return res.status(400).json({ error: 'Unsupported file type. Only PNG and JPG are accepted.' });
    }
    try {
      const db = getDb();
      const actor = req.session.user;
      await signatureService.saveSignature(db, {
        fileId: req.file.filename,
        filePath: req.file.path,
        mimetype: req.file.mimetype,
        uploadedBy: actor.name,
        uploadedByEmail: actor.email
      });
      await logActivity(db, actor, 'EDIT', 'Uploaded/replaced the Head of CIRL e-signature.', { category: 'Document Request', status: 'success' });
      res.json({ success: true });
    } catch (e) {
      console.error('❌ Save signature error:', e);
      res.status(500).json({ error: 'Unable to save the signature right now. Please try again.' });
    }
  });
});

app.delete('/api/settings/signature', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    await signatureService.removeSignature(db);
    await logActivity(db, req.session.user, 'DELETE', 'Removed the Head of CIRL e-signature.', { category: 'Document Request', status: 'success' });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Remove signature error:', err);
    res.status(500).json({ error: 'Unable to remove the signature right now. Please try again.' });
  }
});

// ── COLLEGE DEAN REQUESTS (2026-11) ──────────────────────────────────────────
// Administrator/Staff assign a dated request — MOA, MOU, or Accreditation — to one specific College Dean
// (role "Auth. Personnel"), who submits documents back; Administrator/Staff then accepts or returns it for
// revision, and the Dean can resubmit. Deliberately a NEW collection rather than an extension of
// documentrequests above: that feature's "any reviewer, any request" model has no per-record assignee, and
// its pipeline is strictly forward-only (no return-for-revision) — neither fits what's needed here.
// Everything else — the upload pipeline, Document Library archiving (and therefore the existing
// GET /uploads/documents/:filename authorization, see isOwnerOfLinkedRequest's new 'college-request' branch
// below), notifications, and audit trail — is reused exactly as Document Requests already uses it.
// 'Activity' (2026-12-02): an activity request — its nature is one of the College Activity types, and its required
// documents default to that type's list (COLLEGE_ACTIVITY_TYPES / COLLEGE_ACTIVITY_DOCS).
// 'Re-entry Travel Form' (2026-12-02): five steps for the Dean — 1) fill out CIRL's Google Form (googleFormUrl),
// 2–5) upload the four required documents (requiredDocuments; these defaults unless CIRL lists its own).
const CDR_REQUEST_TYPES = ['MOA', 'MOU', 'Accreditation', 'Activity', 'Re-entry Travel Form'];
const REENTRY_TYPE = 'Re-entry Travel Form';
const REENTRY_DEFAULT_DOCUMENTS = [
  'Travel Report / Narrative Report',
  'Certificate of Appearance / Participation',
  'Passport Pages with Arrival Stamp and Boarding Passes',
  'Liquidation Report with Official Receipts'
];
const CDR_STATUSES = ['Pending', 'Submitted', 'Returned for Revision', 'Completed'];

function cdrLinkForRole(role, id) {
  // 2026-11: College Requests moved from its own standalone page into a tab on the existing Requests page
  // for every role that has it — Administrator/Staff on views/administrator/partnership_requests.ejs's
  // "COLLEGE REQUESTS" panel, and (2026-11 follow-up) the College Dean on their own
  // views/auth. personnel/personnel_requests.ejs. ?open=cdr&id= matches that shared deep-link convention
  // (?open=pr|dr|cdr&id=...). The old standalone routes (/college-requests, /staff/college-requests) still
  // exist and are still RBAC-protected for direct URL access, but nothing links to them anymore;
  // /personnel/college-requests now redirects into the Dean's tab rather than rendering its own page (see
  // that route below) to avoid a second, duplicate College Requests page for this role.
  if (role === 'Administrator') return '/partnership-requests?open=cdr&id=' + id;
  if (role === 'Staff') return '/staff/requests?open=cdr&id=' + id;
  // Auth. Personnel (College Dean) is the only other role with access.
  return '/personnel/requests?open=cdr&id=' + id;
}

// Normalizes a college request's dean assignment to an array of {id, email, name, college}, so every
// read site below works whether the document was created before (singular assignedDeanId/Email/Name/
// College only) or after (assignedDeans array) the 2026-11 multi-dean change — no backfill/migration
// script needed for existing records.
function getAssignedDeans(target) {
  if (target && Array.isArray(target.assignedDeans) && target.assignedDeans.length) return target.assignedDeans;
  if (target && target.assignedDeanId != null) {
    return [{ id: target.assignedDeanId, email: target.assignedDeanEmail, name: target.assignedDeanName, college: target.assignedCollege || '' }];
  }
  return [];
}
function isAssignedDean(target, email) {
  return getAssignedDeans(target).some(d => d.email === email);
}

// Administrator/Staff always; any one of the assigned Deans for their own request — same shape as
// canAccessDocumentRequest above, just keyed on the (now possibly multiple) assigned deans.
function canAccessCollegeRequest(user, target) {
  return REQUEST_REVIEWER_ROLES.includes(user.role) || isAssignedDean(target, user.email);
}

app.post('/api/college-requests', requireStaffAccess, announce('collegeRequest'), async (req, res) => {
  const { requestType, title, instructions, description, deadline } = req.body;
  let requiredDocuments = Array.isArray(req.body.requiredDocuments)
    ? req.body.requiredDocuments
    : (typeof req.body.requiredDocuments === 'string' && req.body.requiredDocuments.trim()
        ? req.body.requiredDocuments.split(',')
        : []);
  requiredDocuments = requiredDocuments.map(d => (d || '').trim().slice(0, 300)).filter(Boolean).slice(0, 20);

  if (!CDR_REQUEST_TYPES.includes(requestType)) {
    return res.status(400).json({ error: `requestType must be one of: ${CDR_REQUEST_TYPES.join(', ')}.` });
  }
  // Activity request: the nature (type of activity) is required, and picks the default required documents.
  const nature = requestType === 'Activity' ? String(req.body.nature || '').trim() : '';
  if (requestType === 'Activity') {
    if (!COLLEGE_ACTIVITY_TYPES[nature]) return res.status(400).json({ error: 'Choose the nature of the activity.' });
    if (!requiredDocuments.length) requiredDocuments = COLLEGE_ACTIVITY_TYPES[nature].map(k => COLLEGE_ACTIVITY_DOCS[k]);
  }
  // Re-entry Travel Form: step 1 is CIRL's Google Form — an https link (Google Forms) is required.
  let googleFormUrl = '';
  if (requestType === REENTRY_TYPE) {
    try {
      const u = new URL(String(req.body.googleFormUrl || '').trim());
      if (u.protocol !== 'https:') throw new Error('not https');
      googleFormUrl = u.toString().slice(0, 1000);
    } catch (_) {
      return res.status(400).json({ error: 'Enter the Google Form link (it should start with https://).' });
    }
    if (!requiredDocuments.length) requiredDocuments = REENTRY_DEFAULT_DOCUMENTS.slice();
  }
  if (!title || !title.trim()) {
    return res.status(400).json({ error: 'A request title is required.' });
  }
  // Accepts an array (assignedDeanIds, the current multi-dean UI) or a single legacy value
  // (assignedDeanId) so any not-yet-updated caller still works.
  const rawDeanIds = Array.isArray(req.body.assignedDeanIds)
    ? req.body.assignedDeanIds
    : (req.body.assignedDeanIds != null ? [req.body.assignedDeanIds] : (req.body.assignedDeanId != null ? [req.body.assignedDeanId] : []));
  const deanIds = [...new Set(rawDeanIds.map(d => parseInt(d)).filter(Boolean))];
  if (!deanIds.length) {
    return res.status(400).json({ error: 'At least one target College Dean must be selected.' });
  }
  try {
    const db = getDb();
    const deanDocs = await db.collection('users').find({ id: { $in: deanIds }, role: 'Auth. Personnel' }).toArray();
    if (deanDocs.length !== deanIds.length) {
      return res.status(400).json({ error: 'One or more selected College Dean accounts were not found.' });
    }
    // Preserve the order the deans were selected in, not whatever order MongoDB happens to return them.
    const deans = deanIds.map(id => deanDocs.find(d => d.id === id));
    const assignedDeans = deans.map(d => ({
      id: d.id,
      email: d.email,
      name: d.name,
      // Snapshotted for display only — authorization always keys off id/email above, never this string,
      // since users.unit is free text and not guaranteed to match any canonical college name.
      college: d.unit || ''
    }));

    const entry = await insertWithNextId(db.collection('collegedeanrequests'), (nextId) => ({
      id: nextId,
      requestType,
      ...(nature ? { nature } : {}),
      ...(googleFormUrl ? { googleFormUrl } : {}),
      title: title.trim().slice(0, 300),
      instructions: (instructions || '').trim().slice(0, 4000),
      description: (description || '').trim().slice(0, 4000),
      requiredDocuments,
      deadline: deadline || '',
      assignedDeans,
      // Legacy singular fields, mirrored to the first assigned dean — kept so any code path that still
      // reads them directly (instead of through getAssignedDeans()) keeps working. New code should always
      // read assignedDeans / use getAssignedDeans().
      assignedDeanId: assignedDeans[0].id,
      assignedDeanEmail: assignedDeans[0].email,
      assignedDeanName: assignedDeans[0].name,
      assignedCollege: assignedDeans[0].college,
      createdBy: req.session.user.name,
      createdByEmail: req.session.user.email,
      referenceDocuments: [],
      submittedDocuments: [],
      status: 'Pending',
      statusHistory: [{ from: null, to: 'Pending', at: new Date().toISOString(), by: req.session.user.name, byEmail: req.session.user.email, remark: 'Created and assigned' }],
      date: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }));

    await logActivity(db, req.session.user, 'ADD',
      `College ${entry.requestType} request created and assigned to ${assignedDeans.map(d => d.name).join(', ')}: ${entry.title}`, { category: 'College Request', status: 'success' });

    await notifyUsers(db, assignedDeans.map(d => d.email), {
      module: 'request',
      tag: 'College Request',
      icon: 'ri-award-line',
      color: 'primary',
      title: `New ${entry.requestType} request assigned to you: ${entry.title}`,
      desc: `${req.session.user.name} assigned you a new ${entry.requestType} request${entry.deadline ? ', due ' + entry.deadline : ''}.`,
      link: cdrLinkForRole('Auth. Personnel', entry.id)
    });

    res.json({ success: true, request: entry });
  } catch (err) {
    console.error('❌ College request create error:', err);
    res.status(500).json({ error: 'Unable to create the college request right now. Please try again.' });
  }
});

// Admin/Staff attach reference material after creation (0 or more times) — a separate sub-route rather
// than folding a file into POST above, matching the Document Request draft-upload pattern exactly (multer
// handles exactly one file per request).
app.post('/api/college-requests/:id/reference-documents', requireStaffAccess, announce('collegeRequest'), (req, res) => {
  uploadDoc.single('document')(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large. Maximum size is 10MB.' : err.message;
      return res.status(400).json({ error: message });
    }
    if (err) {
      if (!err.clientSafe) console.error('❌ College request reference upload error:', err);
      return res.status(400).json({ error: err.clientSafe ? err.message : 'Upload failed. Please try again.' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'A file is required.' });
    }
    if (!verifyMagicBytes(req.file)) {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: 'Unsupported file type. Only PDF, JPG, JPEG, and PNG are accepted.' });
    }
    const id = parseInt(req.params.id);
    const note = (req.body.note || '').trim().slice(0, 1000);
    // Which required document this file is for (2026-12-02 checklist) — kept only if it is one of the request's own.
    const requirementIn = String(req.body.requirement || '').trim().slice(0, 300);
    const actor = req.session.user;
    try {
      const db = getDb();
      const target = await db.collection('collegedeanrequests').findOne({ id });
      if (!target) {
        fs.unlink(req.file.path, () => {});
        return res.status(404).json({ error: 'College request not found.' });
      }

      async function finishUpload(ackMeta) {
        const { documentId, fileLink } = await archiveToDocumentLibrary(req.file.path, req.file.originalname, {
          documentType: target.requestType,
          institution: getAssignedDeans(target).map(d => d.college).filter(Boolean).join(', '),
          title: `${target.requestType} Reference – ${target.title}`
        }, Object.assign({
          uploadedBy: actor.name,
          uploadedByEmail: actor.email,
          requestId: id,
          requestType: 'college-request'
        }, ackMeta || {}));

        const requirement = requirementIn && (target.requiredDocuments || []).includes(requirementIn) ? requirementIn : '';
        const docRecord = {
          documentId, fileLink, originalFilename: req.file.originalname,
          uploadedAt: new Date().toISOString(), uploadedBy: actor.name, uploadedByEmail: actor.email,
          note, fileType: req.file.mimetype, fileSize: req.file.size,
          ...(requirement ? { requirement } : {})
        };
        await db.collection('collegedeanrequests').updateOne({ id }, {
          $push: { referenceDocuments: docRecord },
          $set: { updatedAt: new Date().toISOString() }
        });
        const updated = await db.collection('collegedeanrequests').findOne({ id });

        await logActivity(db, actor, 'EDIT',
          `Reference document attached to college request: ${target.title} (${req.file.originalname})`, { category: 'College Request', status: 'success' });
        return { documentId, fileLink, updated };
      }

      // Duplicate-warning gate (2026-11) — see /api/requests/:id/documents above for the same pattern.
      const gate = await duplicateWarningGate({
        db, file: req.file, actor,
        extraction: { institution: getAssignedDeans(target).map(d => d.college).filter(Boolean).join(', '), documentType: target.requestType },
        excludeRequestKey: { requestId: id, requestType: 'college-request' },
        archive: (ackMeta) => finishUpload(ackMeta)
      });
      if (gate.held) return res.json(gate.response);
      const { documentId, fileLink, updated } = await finishUpload(gate.fileHash ? { fileHash: gate.fileHash } : {});
      res.json({ success: true, documentId, fileLink, request: updated });
    } catch (e) {
      console.error('❌ College request reference upload error:', e);
      res.status(500).json({ error: 'Unable to save the uploaded document right now. Please try again.' });
    }
  });
});

// Browse Document Library (2026-12-02): attach documents ALREADY in the library to a college request as reference
// documents — no re-upload. Body: { documentIds: [..], requirement }. Each becomes a reference document (linked: true)
// with the library name; the assigned Dean downloads it like any other reference document.
app.post('/api/college-requests/:id/reference-documents/link', requireStaffAccess, announce('collegeRequest'), async (req, res) => {
  const id = parseInt(req.params.id);
  const ids = [...new Set((Array.isArray(req.body.documentIds) ? req.body.documentIds : []).map(x => parseInt(x)).filter(Number.isInteger))].slice(0, 20);
  if (!ids.length) return res.status(400).json({ error: 'Choose at least one document from the library.' });
  try {
    const db = getDb();
    const target = await db.collection('collegedeanrequests').findOne({ id });
    if (!target) return res.status(404).json({ error: 'College request not found.' });
    const requirementIn = String(req.body.requirement || '').trim().slice(0, 300);
    const requirement = requirementIn && (target.requiredDocuments || []).includes(requirementIn) ? requirementIn : '';
    const already = new Set((target.referenceDocuments || []).map(d => d.documentId));
    const docs = await db.collection('documents').find({
      id: { $in: ids }, requestType: { $ne: 'partnership-lau-review' }, superseded: { $ne: true }, fileLink: { $ne: null }
    }).toArray();
    const now = new Date().toISOString();
    const records = docs.filter(d => !already.has(d.id)).map(d => ({
      documentId: d.id, fileLink: d.fileLink, originalFilename: libraryDocDisplayName(d) || d.originalFilename || d.title || 'Document',
      uploadedAt: now, uploadedBy: req.session.user.name, uploadedByEmail: req.session.user.email,
      note: requirement, fileType: null, fileSize: 0, linked: true, ...(requirement ? { requirement } : {})
    }));
    if (records.length) {
      await db.collection('collegedeanrequests').updateOne({ id }, { $push: { referenceDocuments: { $each: records } }, $set: { updatedAt: now } });
      await logActivity(db, req.session.user, 'EDIT',
        `Linked ${records.length} Document Library file(s) to college request: ${target.title}${requirement ? ' (' + requirement + ')' : ''}`, { category: 'College Request', status: 'success' });
    }
    const updated = await db.collection('collegedeanrequests').findOne({ id });
    res.json({ success: true, linked: records.length, skipped: ids.length - records.length, request: updated });
  } catch (err) {
    console.error('❌ College request library link error:', err);
    res.status(500).json({ error: 'Unable to attach the documents right now. Please try again.' });
  }
});

// One-time download reset (2026-11, Document Requests one-time-download feature): clears every recorded
// download on this reference document, so an assigned Dean who already used their one try (GET
// /uploads/documents/:filename above) can download it again. Staff/Administrator only, same as the
// upload route above; logged so there's a record of who re-opened the limit and when, same convention
// as every other EDIT activity on this request.
app.patch('/api/college-requests/:id/reference-documents/:documentId/reset-download', requireStaffAccess, announce('collegeRequest'), async (req, res) => {
  const id = parseInt(req.params.id);
  const documentId = parseInt(req.params.documentId);
  try {
    const db = getDb();
    const target = await db.collection('collegedeanrequests').findOne({ id });
    if (!target) return res.status(404).json({ error: 'College request not found.' });
    const refDoc = (target.referenceDocuments || []).find((r) => r.documentId === documentId);
    if (!refDoc) return res.status(404).json({ error: 'Reference document not found on this request.' });

    await db.collection('collegedeanrequests').updateOne(
      { id, 'referenceDocuments.documentId': documentId },
      { $set: { 'referenceDocuments.$.downloads': [] } }
    );
    const updated = await db.collection('collegedeanrequests').findOne({ id });
    await logActivity(db, req.session.user, 'EDIT',
      `Reset Dean download limit for reference document on college request: ${target.title} (${refDoc.originalFilename || 'document'})`, { category: 'College Request', status: 'success' });
    res.json({ success: true, request: updated });
  } catch (err) {
    console.error('❌ College request download reset error:', err);
    res.status(500).json({ error: 'Unable to reset the download right now. Please try again.' });
  }
});

// One-time download token (2026-11, reliability follow-up): the Dean's Download button calls this FIRST
// to obtain a short-lived (5-minute), single-use token — the actual file URL (GET
// /uploads/documents/:filename) then requires it (downloadTokenService.peekToken). A bare link sitting in
// the page can be retried, prefetched, or opened in a background tab with no real user action at all;
// requiring a token minted by an explicit POST here — never embedded as a static attribute anywhere in
// the page — means none of that can ever claim the Dean's one try, only a real button click can mint one
// in the first place. Re-checks every condition the file-serving route itself checks (already
// downloaded, assigned Dean, reference document exists) so a Dean who has already used their try, or
// isn't assigned to this request, is told so immediately instead of only failing once they attempt the
// actual download.
app.post('/api/college-requests/:id/reference-documents/:documentId/download-token', requireAuth, async (req, res) => {
  if (req.session.user.role !== 'Auth. Personnel') {
    return res.status(403).json({ error: 'Only the assigned Dean needs a download token.' });
  }
  const id = parseInt(req.params.id);
  const documentId = parseInt(req.params.documentId);
  try {
    const db = getDb();
    const target = await db.collection('collegedeanrequests').findOne({ id });
    if (!target) return res.status(404).json({ error: 'College request not found.' });
    if (!isAssignedDean(target, req.session.user.email)) {
      return res.status(403).json({ error: 'You are not assigned to this request.' });
    }
    const refDoc = (target.referenceDocuments || []).find((r) => r.documentId === documentId);
    if (!refDoc) return res.status(404).json({ error: 'Reference document not found on this request.' });
    const email = req.session.user.email;
    if ((refDoc.downloads || []).some((d) => d.email === email)) {
      return res.status(403).json({ error: 'This document has already been downloaded. Contact CIRL for another copy.' });
    }
    const token = downloadTokenService.issueToken({ email, documentId, requestId: id });
    res.json({ success: true, token });
  } catch (err) {
    console.error('❌ College request download-token error:', err);
    res.status(500).json({ error: 'Unable to start the download right now. Please try again.' });
  }
});

// List — Administrator/Staff see every request (their monitoring queue); the assigned Dean sees only their
// own. No other role has any business here at all (unlike Document Requests, this isn't requester-initiated).
app.get('/api/college-requests', requireAuth, async (req, res) => {
  const user = req.session.user;
  if (!REQUEST_REVIEWER_ROLES.includes(user.role) && user.role !== 'Auth. Personnel') {
    return res.status(403).json({ error: 'You are not authorized to view college requests.' });
  }
  try {
    const db = getDb();
    // 'assignedDeans.email' matches a document if ANY element of that array has this email — covers
    // new multi-dean documents; 'assignedDeanEmail' still covers documents from before that change.
    const filter = REQUEST_REVIEWER_ROLES.includes(user.role)
      ? {}
      : { $or: [{ assignedDeanEmail: user.email }, { 'assignedDeans.email': user.email }] };

    // Server-side pagination (2026-11 panel recommendation) — strictly opt-in via `page`; omitting it
    // keeps the exact original behavior (the full role-scoped array), so no existing caller is affected.
    if (req.query.page == null) {
      const requests = await db.collection('collegedeanrequests').find(filter).sort({ id: -1 }).toArray();
      return res.json(requests);
    }
    const safeCdrStatus = safeQueryString(req.query.status, CDR_STATUSES);
    if (safeCdrStatus) filter.status = safeCdrStatus;
    // Optional search box text (Requests page → College Requests tab): matched, case-insensitive, against
    // title, type and the assigned Dean's name/college. Escaped, so it is always a literal substring match.
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const searchOr = [{ title: rx }, { requestType: rx }, { assignedDeanName: rx }, { assignedCollege: rx },
        { 'assignedDeans.name': rx }, { 'assignedDeans.college': rx }];
      if (filter.$or) { filter.$and = [{ $or: filter.$or }, { $or: searchOr }]; delete filter.$or; }
      else filter.$or = searchOr;
    }
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = [10, 25, 50].includes(parseInt(req.query.pageSize, 10)) ? parseInt(req.query.pageSize, 10) : 25;
    const totalCount = await db.collection('collegedeanrequests').countDocuments(filter);
    const records = await db.collection('collegedeanrequests').find(filter).sort({ id: -1 }).skip((page - 1) * pageSize).limit(pageSize).toArray();
    res.json({ records, totalCount, page, pageSize });
  } catch (err) {
    console.error('❌ College requests list error:', err);
    res.status(500).json({ error: 'Unable to load college requests right now. Please try again.' });
  }
});

// College Dean one-time download (2026-11): a Dean viewer gets their OWN download state folded into each
// reference document (youAlreadyDownloaded/yourDownloadedAt) — the UI button needs this to know whether to
// render "Download" or "Downloaded on <date>" (disabled) without the client ever seeing another Dean's own
// downloads array directly. Administrator/Staff get the raw `downloads` array unchanged, since they are
// unlimited and need to see every assigned Dean's download history, not just one.
function withDeanDownloadState(target, user) {
  if (!target || !user || user.role !== 'Auth. Personnel') return target;
  const referenceDocuments = (target.referenceDocuments || []).map((d) => {
    const mine = (d.downloads || []).find((dl) => dl.email === user.email);
    return { ...d, youAlreadyDownloaded: !!mine, yourDownloadedAt: mine ? mine.downloadedAt : null };
  });
  return { ...target, referenceDocuments };
}

app.get('/api/college-requests/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const target = await db.collection('collegedeanrequests').findOne({ id });
    if (!target) return res.status(404).json({ error: 'College request not found.' });
    if (!canAccessCollegeRequest(req.session.user, target)) {
      return res.status(403).json({ error: 'You are not authorized to view this college request.' });
    }
    res.json(withDeanDownloadState(target, req.session.user));
  } catch (err) {
    console.error('❌ College request detail error:', err);
    res.status(500).json({ error: 'Unable to load the college request right now. Please try again.' });
  }
});

// Up to this many files in one Submit/Resubmit Documents call (2026-11: College Dean multi-document
// submission) — same cap and the same dual-field multer pattern already used for multi-photo OCR uploads
// (routes/ocrRoutes.js's MAX_MULTI_PHOTOS/'document'+'documents' fields), so a request body stays bounded
// at MAX_CDR_SUBMIT_FILES * uploadMiddleware's own 10MB-per-file limit, with no separate size cap to keep
// in sync, and existing single-file callers (sending 'document') are completely unaffected.
const MAX_CDR_SUBMIT_FILES = 10;

// The assigned Dean submits (or resubmits, after a return-for-revision) required documents — now 0 to
// MAX_CDR_SUBMIT_FILES files per call (previously exactly one). requirePersonnel also admits Administrator,
// but the ownership check below still restricts actual submission to the one Dean this request is assigned
// to — Administrator reviews via PATCH below, never submits on a Dean's behalf.
// 'document' (singular, maxCount 1): the original field, kept so every existing single-file caller keeps
// working unchanged. 'documents' (plural, 2026-11): the new multi-file picker appends one or more files here
// instead. Never both in the same request — see the explicit rejection below (same fix already applied to
// routes/ocrRoutes.js's multi-photo upload for the identical two-field shape).
app.post('/api/college-requests/:id/documents', requirePersonnel, announce('collegeRequest'), (req, res) => {
  uploadDoc.fields([{ name: 'document', maxCount: 1 }, { name: 'documents', maxCount: MAX_CDR_SUBMIT_FILES }])(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'One of the files is too large. Maximum size is 10MB per file.'
        : err.code === 'LIMIT_UNEXPECTED_FILE' ? `Too many files selected. Maximum ${MAX_CDR_SUBMIT_FILES} per submission.`
        : err.message;
      return res.status(400).json({ error: message });
    }
    if (err) {
      if (!err.clientSafe) console.error('❌ College request submission upload error:', err);
      return res.status(400).json({ error: err.clientSafe ? err.message : 'Upload failed. Please try again.' });
    }
    if (req.files && req.files.document && req.files.document.length && req.files.documents && req.files.documents.length) {
      [...req.files.document, ...req.files.documents].forEach((f) => { if (f.path) fs.unlink(f.path, () => {}); });
      return res.status(400).json({ error: 'Send either one document or one or more files, not both in the same request.' });
    }
    const files = [].concat((req.files && req.files.document) || [], (req.files && req.files.documents) || []);
    const note = ((req.body && req.body.note) || '').trim().slice(0, 1000);
    // Step-by-step submission (2026-12-02): `requirements` is a JSON array naming, for each file in order, the required
    // document it is for; `formDone` = the Dean confirms step 1 (the Google Form) of a Re-entry Travel Form.
    let fileRequirements = [];
    try { fileRequirements = JSON.parse((req.body && req.body.requirements) || '[]'); } catch (_) { fileRequirements = []; }
    if (!Array.isArray(fileRequirements)) fileRequirements = [];
    const formDone = String((req.body && req.body.formDone) || '') === 'true';
    if (!files.length && !note) {
      return res.status(400).json({ error: 'Provide at least one file, a note, or both to submit.' });
    }
    // Every file is validated BEFORE any of them is archived — a batch with even one unsupported file is
    // rejected as a whole (all of this request's temp files removed, nothing archived, nothing recorded on
    // the request), rather than silently keeping the good files and dropping the bad one.
    const badFile = files.find((f) => !verifyMagicBytes(f));
    if (badFile) {
      // verifyMagicBytes() already deleted badFile itself on mismatch; remove the rest of this batch's
      // still-on-disk temp files so a rejected submission never leaves any of them behind.
      files.forEach((f) => { if (f !== badFile) fs.unlink(f.path, () => {}); });
      return res.status(400).json({ error: `"${badFile.originalname}" is not a supported file type. Only PDF, JPG, JPEG, and PNG are accepted.` });
    }
    const id = parseInt(req.params.id);
    const actor = req.session.user;
    try {
      const db = getDb();
      const target = await db.collection('collegedeanrequests').findOne({ id });
      if (!target) {
        files.forEach((f) => fs.unlink(f.path, () => {}));
        return res.status(404).json({ error: 'College request not found.' });
      }
      if (actor.role !== 'Auth. Personnel' || !isAssignedDean(target, actor.email)) {
        files.forEach((f) => fs.unlink(f.path, () => {}));
        return res.status(403).json({ error: 'You are not authorized to submit documents for this request.' });
      }
      if (target.status === 'Completed') {
        files.forEach((f) => fs.unlink(f.path, () => {}));
        return res.status(400).json({ error: 'This request has already been completed — no further documents can be submitted.' });
      }
      const reqList = target.requiredDocuments || [];
      const reqOf = (i) => { const r = String(fileRequirements[i] || '').slice(0, 300); return reqList.includes(r) ? r : ''; };
      // Re-entry Travel Form: every step must be done before it goes to CIRL — the Google Form (now or earlier) and a
      // file for each required document (in this submission or an earlier one).
      if (target.requestType === REENTRY_TYPE) {
        const covered = new Set((target.submittedDocuments || []).map(d => d.requirement).filter(Boolean));
        files.forEach((f, i) => { if (reqOf(i)) covered.add(reqOf(i)); });
        const missing = reqList.filter(r => !covered.has(r));
        if (!(formDone || target.googleFormDoneAt) || missing.length) {
          files.forEach((f) => fs.unlink(f.path, () => {}));
          return res.status(400).json({ error: !(formDone || target.googleFormDoneAt)
            ? 'Step 1: fill out the Google Form and tick "I have submitted the form" first.'
            : `Upload the remaining documents first: ${missing.join(', ')}.` });
        }
      }

      // One Document Library record (archiveToDocumentLibrary — same as the single-file path, same as
      // the reference-documents route above) per file, archived one at a time so a failure partway
      // through never races a later file's own disk move; the request's own submittedDocuments array is
      // only updated once, after every file in the batch has archived successfully.
      const docRecords = [];
      try {
        for (const [fi, f] of files.entries()) {
          const { documentId, fileLink } = await archiveToDocumentLibrary(f.path, f.originalname, {
            documentType: target.requestType,
            institution: actor.unit || '',
            title: `${target.requestType} Submission – ${target.title} (${actor.unit || actor.name})`
          }, {
            uploadedBy: actor.name,
            uploadedByEmail: actor.email,
            requestId: id,
            requestType: 'college-request'
          });
          docRecords.push({
            documentId, fileLink, originalFilename: f.originalname,
            uploadedAt: new Date().toISOString(), uploadedBy: actor.name, uploadedByEmail: actor.email,
            note: reqOf(fi) || note, fileType: f.mimetype, fileSize: f.size,
            ...(reqOf(fi) ? { requirement: reqOf(fi) } : {})
          });
        }
      } catch (archiveErr) {
        // A file not yet reached by the loop above is still sitting in the temp upload dir — remove it so
        // an archive failure partway through a batch never leaves an orphaned temp file. Files already
        // archived before the failure keep their own Document Library record (archiveToDocumentLibrary
        // already moved them off disk into permanent storage); they are not retroactively deleted, matching
        // this route's existing single-file behavior, which never rolled back a successful archive either.
        files.forEach((f) => fs.unlink(f.path, () => {}));
        throw archiveErr;
      }
      if (!docRecords.length) {
        // Note-only submission (no files) — preserves the exact one-record-with-nulls shape the single-
        // file version of this route always produced for a note-only submission.
        docRecords.push({
          documentId: null, fileLink: null, originalFilename: null,
          uploadedAt: new Date().toISOString(), uploadedBy: actor.name, uploadedByEmail: actor.email,
          note, fileType: null, fileSize: 0
        });
      }

      const now = new Date().toISOString();
      const wasReturned = target.status === 'Returned for Revision';
      const historyEntry = { from: target.status, to: 'Submitted', at: now, by: actor.name, byEmail: actor.email, remark: note || (wasReturned ? 'Resubmitted' : 'Submitted') };

      await db.collection('collegedeanrequests').updateOne({ id }, {
        $push: { submittedDocuments: { $each: docRecords }, statusHistory: historyEntry },
        $set: { status: 'Submitted', updatedAt: now, submittedAt: now, ...(formDone && !target.googleFormDoneAt ? { googleFormDoneAt: now } : {}) }
      });
      const updated = await db.collection('collegedeanrequests').findOne({ id });

      await logActivity(db, actor, wasReturned ? 'RESUBMIT' : 'SUBMIT',
        `College ${target.requestType} request ${wasReturned ? 'resubmitted' : 'submitted'}: ${target.title} by ${actor.name}` + (docRecords.length > 1 ? ` (${docRecords.length} files)` : ''), { category: 'College Request', status: 'success' });

      const reviewers = await db.collection('users').find({ role: { $in: REQUEST_REVIEWER_ROLES } }).toArray();
      await notifyReviewers(db, reviewers, {
        module: 'request',
        tag: 'College Request',
        icon: 'ri-upload-cloud-2-line',
        color: 'info',
        title: `${wasReturned ? 'Resubmission' : 'Submission'} received: ${target.title}`,
        desc: `${actor.name} ${wasReturned ? 'resubmitted' : 'submitted'} documents for the ${target.requestType} request "${target.title}".`
      }, role => cdrLinkForRole(role, id));

      // documentId/fileLink at the top level (the first file, or null for a note-only submission) are kept
      // for backward compatibility with the single-file version of this response; `documents` is the full
      // per-file list new (multi-file) callers should use instead.
      res.json({
        success: true,
        documentId: docRecords[0].documentId,
        fileLink: docRecords[0].fileLink,
        documents: docRecords.map((d) => ({ documentId: d.documentId, fileLink: d.fileLink, originalFilename: d.originalFilename })),
        request: updated
      });
    } catch (e) {
      console.error('❌ College request submission error:', e);
      res.status(500).json({ error: 'Unable to save the submission right now. Please try again.' });
    }
  });
});

// Administrator/Staff accept or return-for-revision — only from "Submitted", matching the strict-transition
// convention PATCH /api/document-requests/:id already uses above (no skipping, no acting on a terminal or
// not-yet-submitted request).
app.patch('/api/college-requests/:id', requireStaffAccess, announce('collegeRequest'), async (req, res) => {
  const id = parseInt(req.params.id);
  const { action, remark } = req.body;
  if (!['accept', 'return'].includes(action)) {
    return res.status(400).json({ error: "action must be 'accept' or 'return'." });
  }
  if (action === 'return' && !(remark || '').trim()) {
    return res.status(400).json({ error: 'A comment is required when returning a request for revision.' });
  }
  try {
    const db = getDb();
    const target = await db.collection('collegedeanrequests').findOne({ id });
    if (!target) return res.status(404).json({ error: 'College request not found.' });
    if (target.status !== 'Submitted') {
      return res.status(400).json({ error: `Only a request currently "Submitted" can be ${action === 'accept' ? 'accepted' : 'returned for revision'} — this one is "${target.status}".` });
    }

    const now = new Date().toISOString();
    const newStatus = action === 'accept' ? 'Completed' : 'Returned for Revision';
    const historyEntry = { from: target.status, to: newStatus, at: now, by: req.session.user.name, byEmail: req.session.user.email, remark: remark || '' };
    const setFields = { status: newStatus, updatedAt: now, decidedBy: req.session.user.name, decidedByEmail: req.session.user.email };
    if (action === 'accept') setFields.decidedAt = now;
    if (action === 'return') setFields.reviewRemark = remark.trim();

    // Race fix (2026-11 audit, Critical #1): conditioned on target.status === 'Submitted', the exact value
    // the pre-check above just verified — the loser of a concurrent accept/return gets matchedCount 0 and
    // its notification/logActivity below never runs.
    const updateResult = await db.collection('collegedeanrequests').updateOne(
      { id, status: target.status },
      { $set: setFields, $push: { statusHistory: historyEntry } }
    );
    if (updateResult.matchedCount === 0) {
      return res.status(409).json({ error: 'This request was already updated. Please refresh.' });
    }
    const updated = await db.collection('collegedeanrequests').findOne({ id });

    const assignedDeanNames = getAssignedDeans(target).map(d => d.name).join(', ');
    await logActivity(db, req.session.user, action === 'accept' ? 'APPROVE' : 'REJECT',
      `College ${target.requestType} request ${action === 'accept' ? 'accepted' : 'returned for revision'}: ${target.title} (Dean: ${assignedDeanNames})${remark ? ' — "' + remark + '"' : ''}`, { category: 'College Request', status: 'success' });

    await notifyUsers(db, getAssignedDeans(target).map(d => d.email), {
      module: 'request',
      tag: 'College Request',
      icon: action === 'accept' ? 'ri-checkbox-circle-line' : 'ri-arrow-go-back-line',
      color: action === 'accept' ? 'success' : 'warning',
      title: `${target.requestType} request ${action === 'accept' ? 'accepted' : 'returned for revision'}: ${target.title}`,
      desc: action === 'accept'
        ? `Your submission for "${target.title}" was accepted.`
        : `Your submission for "${target.title}" was returned for revision. ${remark}`,
      link: cdrLinkForRole('Auth. Personnel', id)
    });

    res.json({ success: true, request: updated });
  } catch (err) {
    console.error('❌ College request decision error:', err);
    res.status(500).json({ error: 'Unable to update the college request right now. Please try again.' });
  }
});

// Administrator/Auth. Personnel are scoped to their own targeted notifications
// only, the same ownership model potential_partner already used — no role sees
// a cross-user shared feed. (Product decision 2026-07-18: previously this route
// returned every notification in the collection to Administrator/Auth.
// Personnel; see docs/SYSTEM_AUDIT_2026-07-16.md for the full rationale,
// including that system-wide lifecycle alerts, which carry no targetEmail,
// are no longer visible to anyone via this route as a result.)
// Shared Document Library (2026-11): Administrator and Staff (REQUEST_REVIEWER_ROLES) see every
// document regardless of uploader — removed from this list rather than carved out with a separate
// condition in the one place it's used below, so this constant stays the single source of truth for
// "own uploads only" scoping. Auth. Personnel and potential_partner are unchanged — each still sees only
// what they themselves uploaded.
const OWN_SCOPE_ROLES = ['Auth. Personnel', 'potential_partner'];

// requireAuth (not requirePersonnel) as of 2026-08-27 — administrator/
// notifications.ejs is now also rendered for Staff (/staff/notifications,
// full-parity revision) and this is the one route that page calls to load
// its list. Safe to open to any authenticated role: the query below is
// already own-scoped by targetEmail, same protection GET
// /api/notifications/mine already relies on.
// The signed-in user's own notifications. LAU (read-only Partnership Request monitoring) only ever sees
// Partnership/Renewal Request notifications — new requests and uploaded drafts — so anything else that was ever
// addressed to an LAU account (calendar, lifecycle, account updates…) is left out of its list, badge and
// "Mark all as read". Nothing is deleted; it is simply not shown.
const LAU_NOTIFICATION_TAGS = ['Partnership Request', 'Renewal Request'];
// Also: only notifications received since the account's CURRENT role began (users.notificationsSince, set when an
// administrator changes the role) — a notification's ObjectId carries its creation time.
async function myNotificationsFilter(db, user, extra) {
  const filter = { targetEmail: user ? user.email : '', ...(extra || {}) };
  if (user && user.role === 'LAU') { filter.module = 'request'; filter.tag = { $in: LAU_NOTIFICATION_TAGS }; }
  if (user && user.id != null) {
    const doc = await db.collection('users').findOne({ id: user.id }, { projection: { notificationsSince: 1 } });
    const since = doc && doc.notificationsSince ? new Date(doc.notificationsSince) : null;
    if (since && !isNaN(since)) filter._id = { $gte: ObjectId.createFromTime(Math.floor(since.getTime() / 1000)) };
  }
  return filter;
}

app.get('/api/notifications', requireAuth, async (req, res) => {
  try {
    const db = getDb();
    const docs = await db.collection('notifications')
      .find(await myNotificationsFilter(db, req.session.user))
      .sort({ id: -1 })
      .toArray();
    res.json(withNotificationHref(docs, req.session.user.role));
  } catch (err) {
    console.error('❌ Notifications list error:', err);
    res.status(500).json({ error: 'Unable to load notifications right now. Please try again.' });
  }
});

// Every role's unread badge is scoped to their own targetEmail — there is no
// role for which a system-wide count is ever the right answer here (unlike
// OWN_SCOPE_ROLES above, which gates the unrelated Document Library feature —
// a separate concern for a different resource). Historical note: before the
// 2026-07-27 notification security pass, View-Only (now Staff) fell through
// to a global count with no targetEmail filter at all, exposing every user's
// unread total in their own badge — see docs/SYSTEM_AUDIT_2026-07-16.md.
app.get('/api/notifications/unread-count', requireAuth, async (req, res) => {
  try {
    const db = getDb();
    const email = req.session.user ? req.session.user.email : '';
    const count = await db.collection('notifications').countDocuments(await myNotificationsFilter(db, req.session.user, { unread: true }));
    res.json({ count });
  } catch (err) {
    res.json({ count: 0 });
  }
});

// Same query as GET /api/notifications above — kept as a separate route
// because potential_partner's frontend calls it by this name.
app.get('/api/notifications/mine', requireAuth, async (req, res) => {
  const email = req.session.user ? req.session.user.email : '';
  try {
    const db = getDb();
    const docs = await db.collection('notifications')
      .find(await myNotificationsFilter(db, req.session.user))
      .sort({ id: -1 })
      .toArray();
    res.json(withNotificationHref(docs, req.session.user.role));
  } catch (err) {
    console.error('❌ Notifications list error:', err);
    res.status(500).json({ error: 'Unable to load notifications right now. Please try again.' });
  }
});

// Administrator-only audit view — every notification in the collection,
// regardless of recipient, for management/auditing purposes. Deliberately a
// separate route from GET /api/notifications (which stays own-scoped even for
// Administrator, so their personal feed/badge never silently expands to
// include other users' notifications). This is also the only place system-wide
// alerts with no targetEmail (e.g. the automatic partnership lifecycle check
// below) are visible to anyone — they were never matched by any per-user query.
app.get('/api/notifications/all', requireAdmin, async (req, res) => {
  try {
    const db = getDb();
    const docs = await db.collection('notifications').find({}).sort({ id: -1 }).toArray();
    res.json(docs.map(d => ({ ...d, priority: isPriorityNotification(d) })));
  } catch (err) {
    console.error('❌ Notifications list error:', err);
    res.status(500).json({ error: 'Unable to load notifications right now. Please try again.' });
  }
});

// requireUploader (not requireAuth) restricts this to the four internal/
// uploading roles — Administrator, Auth. Personnel, potential_partner, and
// Staff (added 2026-08-27, View-Only → Staff migration). Auth. Personnel and
// potential_partner are in OWN_SCOPE_ROLES, so the filter below scopes them
// to their own uploads; Administrator and Staff are not (2026-11, shared
// Document Library), so they always see every document regardless of who
// uploaded it. (Historical: pre-2026-07-18, this route was reachable
// unscoped by an under-restricted role, exposing every organization's
// document metadata — residual S7, Roadmap v2 Phase B1, see
// docs/SYSTEM_AUDIT_2026-07-16.md.)
// Document Library list filter (shared by GET /api/documents?page=… and the Document Library report): role scope,
// then folder, type, nature, search and "acknowledged duplicates only" — exactly what the page is showing.
function documentLibraryListFilter(user, query) {
  const roleFilter = Object.assign(
    OWN_SCOPE_ROLES.includes(user.role)
      ? { uploadedByEmail: user.email }
      : {},
    { requestType: { $ne: 'partnership-lau-review' }, superseded: { $ne: true } }
  );
  const filter = { ...roleFilter };

  // Folder/archived — doc.archived/doc.folderId are plain fields on each record, queried here exactly
  // the same way the Document Library page's own (now-legacy, still used by the facet fetch above)
  // client-side renderFiltered() filter already works.
  const folder = query.folder;
  if (folder === 'archived') {
    filter.archived = true;
  } else {
    filter.archived = { $ne: true };
    if (folder === 'unfiled') filter.folderId = null;
    else if (folder && folder !== 'all') { const fid = parseInt(folder, 10); if (Number.isInteger(fid)) filter.folderId = fid; }
  }
  // No fixed vocabulary for document type names, so safeQueryString is used without an allow-list —
  // it still rejects anything that isn't a plain string (e.g. ?type[$ne]=X), which is the actual risk.
  const safeDocType = safeQueryString(query.type);
  if (safeDocType && safeDocType !== 'All') filter.type = safeDocType;
  // Nature of Partnership tag — same rule as the client filter: only ever narrows MOA/MOU records;
  // "Other" means an MOA/MOU with no confidently-extracted nature (missing, null, or empty string).
  const safeTag = safeQueryString(query.tag);
  if (safeTag && safeTag !== 'All') {
    // A specific MOA or MOU already picked in the Type dropdown (safeDocType, computed above) narrows
    // further; anything else → both.
    filter.type = (safeDocType === 'MOA' || safeDocType === 'MOU') ? safeDocType : { $in: ['MOA', 'MOU'] };
    filter.nature = safeTag === 'Other' ? { $in: [null, ''] } : safeTag;
  }
  const search = (query.search || '').trim();
  if (search) {
    const re = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    // Mirrors the client's matchesSearch exactly: title, institution/partner, OCR text, and keywords —
    // a regex against an array field (searchKeywords) already matches if ANY element matches.
    filter.$or = [{ title: re }, { institution: re }, { partner: re }, { ocrText: re }, { searchKeywords: re }];
  }
  // Acknowledged-duplicate filter (2026-11 duplicate-warning follow-up) — lets Administrator/Staff review
  // every document someone chose "Upload anyway" on despite a match. Any role can pass it (the role-scope
  // filter above still applies first), but only Admin/Staff's shared library has enough breadth for this
  // to be a meaningful review tool.
  if (query.acknowledgedOnly === 'true') filter.duplicateAcknowledged = true;
  return filter;
}

app.get('/api/documents', requireUploader, async (req, res) => {
  try {
    const db = getDb();
    // scope=all (2026-11, "Select Existing Documents" for Document Request fulfillment) used to be the
    // only way for Administrator/Staff to see every document instead of just their own; now that the
    // shared Document Library (see OWN_SCOPE_ROLES above) gives them that by default, this query param is
    // a harmless no-op for them and still does nothing for every other role, which keeps the exact
    // original own-uploads-only behavior.
    // LAU Internal Review Uploads (2026-11) — excluded from every Document Library listing/search, not just
    // scoped by uploader. Without this, the "Select Existing Documents" picker (Document Request
    // fulfillment) would offer a reviewer an LAU review file as if it were an ordinary reusable attachment —
    // one mistaken click would link it into a DIFFERENT request's supportingDocuments, where that request's
    // own requester WOULD see it. The requester's own own-uploads-only filter already excludes it by
    // uploader email alone, but this closes the gap for reviewers, who are never own-uploads-scoped at all.
    // superseded (2026-11, Document Library dedup revision): an older version of a Partnership Request's
    // document that was marked superseded by a newer re-upload (supersedePreviousRequestDocuments) is
    // never deleted — its file and record stay intact so the request's own history timeline can still
    // link to it — but it no longer belongs in ordinary Document Library browsing/search/folders. This
    // excludes it from every GET /api/documents caller, including the Select Existing Documents picker.
    const roleFilter = Object.assign(
      OWN_SCOPE_ROLES.includes(req.session.user.role)
        ? { uploadedByEmail: req.session.user.email }
        : {},
      { requestType: { $ne: 'partnership-lau-review' }, superseded: { $ne: true } }
    );

    // Server-side pagination (2026-11 panel recommendation) — strictly OPT-IN via the `page` query param.
    // Every existing caller that omits it (the Document Library page's own stats/nature-pill computation,
    // which needs the full set to count correctly, and the Select Existing Documents picker's scope=all
    // fetch) gets the exact same full, unpaginated array it always has — zero behavior change. Only a
    // caller that explicitly passes `page` gets the new paginated shape, with the SAME role scoping
    // (roleFilter) applied first, same as every other filter below.
    if (req.query.page == null) {
      const docs = await db.collection('documents').find(roleFilter).toArray();
      return res.json(docs);
    }

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = [9, 10, 12, 15, 25, 30, 50].includes(parseInt(req.query.pageSize, 10)) ? parseInt(req.query.pageSize, 10) : 9;
    const filter = documentLibraryListFilter(req.session.user, req.query);

    const totalCount = await db.collection('documents').countDocuments(filter);
    // Latest upload first (2026-11-25): order by the actual upload time, not just the record id — a file archived
    // from a request/renewal flow can carry a lower id than one uploaded earlier. uploadedAt is an ISO string on
    // every current write path; a legacy/unparseable value converts to null and sorts after dated ones, by id.
    const records = await db.collection('documents').aggregate([
      { $match: filter },
      { $addFields: { _sortUploaded: { $convert: { input: '$uploadedAt', to: 'date', onError: null, onNull: null } } } },
      { $sort: { _sortUploaded: -1, id: -1 } },
      { $skip: (page - 1) * pageSize },
      { $limit: pageSize },
      { $project: { _sortUploaded: 0 } }
    ]).toArray();
    res.json({ records, totalCount, page, pageSize });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unable to load documents right now. Please try again.' });
  }
});

// Documents uploaded by the current user only — used by the potential_partner
// Document Library so an external organization never sees another org's files.
// ── UPLOAD ONLY (2026-11-27) ─────────────────────────────────────────────────
// Saves a file straight to the Document Library WITHOUT text extraction (no OCR / AI): the uploader types the
// title, type and institution themselves. Same file checks as every other upload (type/size via uploadDoc,
// real file content via verifyMagicBytes). An identical file (same SHA-256) already in the library returns
// 409 { duplicate } unless the request says acknowledgeDuplicate=true ("Upload anyway").
app.post('/api/documents/upload', requireUploader, (req, res) => {
  uploadDoc.single('document')(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ success: false, error: err.code === 'LIMIT_FILE_SIZE' ? 'File is too large. Maximum size is 10MB.' : err.message });
    }
    if (err) {
      if (!err.clientSafe) console.error('❌ Upload-only error:', err);
      return res.status(400).json({ success: false, error: err.clientSafe ? err.message : 'Upload failed. Please try again.' });
    }
    if (!req.file) return res.status(400).json({ success: false, error: 'Choose a file to upload.' });
    if (!verifyMagicBytes(req.file)) {
      return res.status(400).json({ success: false, error: 'That file is not a valid PDF, JPG, PNG, or DOCX.' });
    }
    const cleanup = () => fs.unlink(req.file.path, () => {});
    const title = String(req.body.title || '').trim().slice(0, 200);
    let documentType = String(req.body.documentType || '').trim().slice(0, 60);
    const institution = String(req.body.institution || '').trim().slice(0, 200) || null;
    // Nature: the same list as the Document Library's Nature filter. "Partner Activities" and "Achievements"
    // are document kinds in that filter (not natures), so they set the type instead.
    const UPLOAD_NATURES = ['Research', 'Student Exchange', 'Joint Program', 'Faculty Development', 'Technology Transfer', 'Community Outreach', 'Other'];
    let nature = String(req.body.nature || '').trim();
    if (nature === 'Partner Activities') { documentType = 'Partner Activities'; nature = ''; }
    else if (nature === 'Achievements') { documentType = 'Achievement'; nature = ''; }
    else if (!UPLOAD_NATURES.includes(nature)) nature = '';
    if (!title) { cleanup(); return res.status(400).json({ success: false, error: 'Enter a title for the document.' }); }
    try {
      const db = getDb();
      const user = req.session.user;
      const fileHash = crypto.createHash('sha256').update(await fs.promises.readFile(req.file.path)).digest('hex');
      if (req.body.acknowledgeDuplicate !== 'true') {
        const scope = OWN_SCOPE_ROLES.includes(user.role) ? { uploadedByEmail: user.email } : {};
        const same = await db.collection('documents')
          .find({ ...scope, fileHash, superseded: { $ne: true } }, { projection: { id: 1, title: 1, uploadedAt: 1 } })
          .limit(5).toArray();
        if (same.length) {
          cleanup();
          return res.status(409).json({ success: false, duplicate: true, matches: same.map((d) => ({ id: d.id, title: d.title })) });
        }
      }
      const { documentId, fileLink } = await archiveToDocumentLibrary(req.file.path, req.file.originalname, {
        title, documentType: documentType || null, institution, partner: institution,
        nature: nature && nature !== 'Other' ? nature : null
      }, {
        uploadedBy: user.name, uploadedByEmail: user.email, fileHash, uploadOnly: true,
        ...(req.body.acknowledgeDuplicate === 'true' ? { duplicateAcknowledged: true, acknowledgedBy: user.email } : {})
      });
      await logActivity(db, user, 'ADD', `Document uploaded without extraction: ${title}`, { category: 'Document', status: 'success' });
      res.json({ success: true, documentId, fileLink });
    } catch (e) {
      console.error('❌ Upload-only save error:', e);
      cleanup();
      res.status(500).json({ success: false, error: 'Could not save the document. Please try again.' });
    }
  });
});

app.get('/api/documents/mine', requireAuth, async (req, res) => {
  const email = req.session.user ? req.session.user.email : '';
  try {
    const db = getDb();
    const docs = await db.collection('documents')
      .find({ uploadedByEmail: email, superseded: { $ne: true } })
      .sort({ id: -1 })
      .toArray();
    res.json(docs);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Unable to load documents right now. Please try again.' });
  }
});

// Lets a user correct any OCR-suggested metadata (title/type/institution/etc.)
// on a document that was already auto-archived to the library.
//
// 2026-09-06 security hardening (Finding #3): Administrator keeps full
// cross-user access — this route exists specifically so Administrator can
// correct metadata on any document, not just their own. Auth. Personnel is
// restricted to documents they uploaded, mirroring the existing
// SELF_UPLOAD_ONLY_ROLES allowlist pattern used by
// GET /uploads/documents/:filename below (same idea, scoped to this
// route's own role set instead of reusing that exact constant, since this
// route's gate — requirePersonnel — is Administrator + Auth. Personnel
// only, a different role set than that route's).
const DOCUMENT_METADATA_SELF_ONLY_ROLES = ['Auth. Personnel'];
app.patch('/api/documents/:id', requirePersonnel, announce('document'), async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('documents').findOne({ id: parseInt(req.params.id) });
    if (!doc) return res.status(404).json({ error: 'The document you are trying to update could not be found.' });
    if (DOCUMENT_METADATA_SELF_ONLY_ROLES.includes(req.session.user.role) && doc.uploadedByEmail !== req.session.user.email) {
      return res.status(403).json({ error: 'You can only edit metadata for documents you uploaded.' });
    }
    const updated = await updateDocument(req.params.id, req.body);
    if (!updated) return res.status(404).json({ error: 'The document you are trying to update could not be found.' });
    // 2026-11 bidirectional sync (Phase 4): a title change is CIPRMS's "rename this document" action —
    // propagate it to the actual Drive filename too (preserving the extension), not just the in-app title.
    // Fire-and-forget, same pattern as every other Drive write here: never blocks this response, and
    // updatedLocallyAt is stamped synchronously so driveSyncService's conflict check sees it even if the
    // background Drive call is still in flight when the next sync pass runs.
    if (req.body.title !== undefined && doc.driveFileId) {
      const ext = path.extname(doc.originalFilename || doc.fileLink || '') || '';
      const newDriveName = `${updated.title}${ext}`;
      db.collection('documents').updateOne({ id: doc.id }, { $set: { updatedLocallyAt: new Date().toISOString() } }).catch(() => {});
      documentStorageService.renameFile(db, doc.driveFileId, newDriveName)
        .then(() => db.collection('documents').updateOne({ id: doc.id },
          { $set: { originalFilename: newDriveName, syncStatus: 'synced', lastSyncedAt: new Date().toISOString(), syncError: null } }))
        .catch((err2) => {
          console.error('⚠️  Document Library: Drive rename propagation failed:', documentStorageService.describeGoogleError(err2));
          db.collection('documents').updateOne({ id: doc.id },
            { $set: { syncStatus: 'error', syncError: 'Could not rename this file in Google Drive.' } }).catch(() => {});
        });
    }
    res.json({ success: true, document: updated });
  } catch (err) {
    console.error('❌ Document metadata update error:', err);
    res.status(500).json({ error: 'Unable to update the document right now. Please try again.' });
  }
});

// ── DOCUMENT LIBRARY — FOLDERS ────────────────────────────────────────────────
// Personal, per-owner folders (Administrator/Auth. Personnel/potential_partner
// — the same three roles the Document Library itself already supports via
// requireUploader). Every route below is ownership-checked against the
// session email; there is no cross-user folder visibility or management,
// mirroring the existing /api/documents ownership model exactly.
app.get('/api/document-folders/mine', requireUploader, async (req, res) => {
  try {
    const db = getDb();
    // Shared Document Library (2026-11): Administrator/Staff see every folder, not just their own —
    // same OWN_SCOPE_ROLES boundary GET /api/documents uses for the documents themselves. Auth.
    // Personnel/potential_partner are unchanged (own folders only).
    const folderFilter = OWN_SCOPE_ROLES.includes(req.session.user.role) ? { ownerEmail: req.session.user.email } : {};
    const folders = await db.collection('documentfolders')
      .find(folderFilter)
      .sort({ name: 1 })
      .toArray();
    res.json(folders);
  } catch (err) {
    console.error('❌ Document folders list error:', err);
    res.status(500).json({ error: 'Unable to load document folders right now. Please try again.' });
  }
});

app.post('/api/document-folders', requireUploader, async (req, res) => {
  const name = (req.body.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Folder name is required.' });
  // 2026-11 bidirectional sync (Phase 5) — optional parentFolderId makes this a subfolder, nesting under an
  // existing CIPRMS folder the same way Drive's own folder tree nests. Omitted/null means top-level, exactly
  // as every folder behaved before nesting existed.
  const parentFolderId = req.body.parentFolderId != null ? parseInt(req.body.parentFolderId, 10) : null;
  try {
    const db = getDb();
    let parentDriveFolderId = null;
    if (parentFolderId != null) {
      const parent = await db.collection('documentfolders').findOne({ id: parentFolderId });
      if (!parent) return res.status(400).json({ error: 'Parent folder not found.' });
      parentDriveFolderId = parent.driveFolderId || null;
    }
    const folder = await insertWithNextId(db.collection('documentfolders'), (id) => ({
      id, name, ownerEmail: req.session.user.email, archived: false,
      createdAt: new Date().toISOString(), parentFolderId, driveFolderId: null,
      syncStatus: 'pending', lastSyncedAt: null, syncError: null
    }));
    // Propagated to Drive in the background — never blocks folder creation on a Drive round trip. Falls back
    // to the Document Library root if the parent folder has no Drive counterpart yet (e.g. Drive isn't
    // connected, or the parent's own Drive creation is still pending) — documentStorageService.createFolder()
    // already defaults to the root in that case.
    documentStorageService.createFolder(db, name, parentDriveFolderId)
      .then((driveFolderId) => {
        if (!driveFolderId) return; // Drive isn't connected — stays CIPRMS-only
        return db.collection('documentfolders').updateOne({ id: folder.id },
          { $set: { driveFolderId, syncStatus: 'synced', lastSyncedAt: new Date().toISOString() } });
      })
      .catch((err) => {
        console.error('⚠️  Document Library: Drive folder creation failed:', documentStorageService.describeGoogleError(err));
        db.collection('documentfolders').updateOne({ id: folder.id },
          { $set: { syncStatus: 'error', syncError: 'Could not create this folder in Google Drive.' } }).catch(() => {});
      });
    res.json({ success: true, folder });
  } catch (err) {
    console.error('❌ Create document folder error:', err);
    res.status(500).json({ error: 'Unable to create the folder right now. Please try again.' });
  }
});

// Rename and/or archive/unarchive a folder — either field may be sent alone.
app.patch('/api/document-folders/:id', requireUploader, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const folder = await db.collection('documentfolders').findOne({ id });
    if (!folder) return res.status(404).json({ error: 'Folder not found.' });
    if (folder.ownerEmail !== req.session.user.email) {
      return res.status(403).json({ error: 'You can only manage your own folders.' });
    }
    const updates = {};
    if (req.body.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name) return res.status(400).json({ error: 'Folder name cannot be empty.' });
      updates.name = name;
    }
    if (req.body.archived !== undefined) updates.archived = !!req.body.archived;
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid fields to update.' });
    await db.collection('documentfolders').updateOne({ id }, { $set: updates });
    // 2026-11 bidirectional sync (Phases 4/7) — propagate a rename/archive/restore to the matching Drive
    // folder, fire-and-forget. Archiving a CIPRMS folder has always meant a soft, reversible state (there is
    // no hard-delete route for folders at all) — trashing (not permanently deleting) its Drive folder keeps
    // that same soft/reversible guarantee on the Drive side.
    if (folder.driveFolderId) {
      db.collection('documentfolders').updateOne({ id }, { $set: { updatedLocallyAt: new Date().toISOString() } }).catch(() => {});
      const tasks = [];
      if (updates.name) tasks.push(documentStorageService.renameFile(db, folder.driveFolderId, updates.name));
      if (updates.archived !== undefined) {
        tasks.push(updates.archived
          ? documentStorageService.trashFile(db, folder.driveFolderId)
          : documentStorageService.restoreFile(db, folder.driveFolderId));
      }
      Promise.all(tasks)
        .then(() => db.collection('documentfolders').updateOne({ id },
          { $set: { syncStatus: 'synced', lastSyncedAt: new Date().toISOString(), syncError: null } }))
        .catch((err2) => {
          console.error('⚠️  Document Library: Drive folder update propagation failed:', documentStorageService.describeGoogleError(err2));
          db.collection('documentfolders').updateOne({ id },
            { $set: { syncStatus: 'error', syncError: 'Could not update this folder in Google Drive.' } }).catch(() => {});
        });
    }
    res.json({ success: true, folder: await db.collection('documentfolders').findOne({ id }) });
  } catch (err) {
    console.error('❌ Update document folder error:', err);
    res.status(500).json({ error: 'Unable to update the folder right now. Please try again.' });
  }
});

// Move a document into (or out of, via folderId: null) a folder, and/or
// archive/unarchive it — the two actions the Document Library needs beyond
// the existing OCR-metadata-correction route above, kept separate from it so
// that route's Administrator/Auth. Personnel-only RBAC is never touched.
app.patch('/api/documents/:id/organize', requireUploader, announce('document'), async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const doc = await db.collection('documents').findOne({ id });
    if (!doc) return res.status(404).json({ error: 'Document not found.' });
    // Administrator exception (2026-11 Document Library repair) — mirrors DELETE /api/documents/:id's own
    // owner-or-Administrator rule exactly. Administrator/Staff share one Document Library (OWN_SCOPE_ROLES
    // above), so most documents an Administrator views were uploaded by someone else (OCR pipeline, Staff,
    // a request submitter); without this exception, the Archive/Restore/Move-to-folder button — rendered
    // unconditionally for every document in views/administrator/documents.ejs — 403'd for almost everything
    // an Administrator tried to organize. Staff keeps the pre-existing own-uploads-only restriction, same as
    // DELETE already enforces.
    if (doc.uploadedByEmail !== req.session.user.email && req.session.user.role !== 'Administrator') {
      return res.status(403).json({ error: 'You can only organize your own documents.' });
    }
    const updates = {};
    if (req.body.folderId !== undefined) {
      updates.folderId = req.body.folderId === null ? null : parseInt(req.body.folderId);
    }
    if (req.body.archived !== undefined) updates.archived = !!req.body.archived;
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'No valid fields to update.' });
    await db.collection('documents').updateOne({ id }, { $set: updates });
    // 2026-11 bidirectional sync (Phases 4/7) — propagate a move/archive/restore to the matching Drive file,
    // fire-and-forget (never blocks this response). Archive here has always meant soft/reversible (the
    // document record itself is never deleted), so this trashes (recoverable) rather than permanently
    // deletes the Drive file — same guarantee documentStorageService.deleteDocument() now gives DELETE
    // /api/documents/:id.
    if (doc.driveFileId) {
      db.collection('documents').updateOne({ id }, { $set: { updatedLocallyAt: new Date().toISOString() } }).catch(() => {});
      const resolveDriveFolderId = async (cirlFolderId) => {
        if (cirlFolderId == null) return null; // null -> documentStorageService resolves this to the Drive root
        const f = await db.collection('documentfolders').findOne({ id: cirlFolderId });
        return (f && f.driveFolderId) || null;
      };
      const tasks = [];
      if (updates.folderId !== undefined) {
        tasks.push(
          Promise.all([resolveDriveFolderId(updates.folderId), resolveDriveFolderId(doc.folderId)])
            .then(([newDriveFolderId, oldDriveFolderId]) => documentStorageService.moveFile(db, doc.driveFileId, newDriveFolderId, oldDriveFolderId))
        );
      }
      if (updates.archived !== undefined) {
        tasks.push(updates.archived
          ? documentStorageService.trashFile(db, doc.driveFileId)
          : documentStorageService.restoreFile(db, doc.driveFileId));
      }
      Promise.all(tasks)
        .then(() => db.collection('documents').updateOne({ id },
          { $set: { syncStatus: 'synced', lastSyncedAt: new Date().toISOString(), syncError: null } }))
        .catch((err2) => {
          console.error('⚠️  Document Library: Drive organize propagation failed:', documentStorageService.describeGoogleError(err2));
          db.collection('documents').updateOne({ id },
            { $set: { syncStatus: 'error', syncError: 'Could not update this file in Google Drive.' } }).catch(() => {});
        });
    }
    res.json({ success: true, document: await db.collection('documents').findOne({ id }) });
  } catch (err) {
    console.error('❌ Organize document error:', err);
    res.status(500).json({ error: 'Unable to update the document right now. Please try again.' });
  }
});

// DELETE /api/documents/:id — allows an uploader or Administrator to discard a document (e.g. duplicate or unneeded upload)
app.delete('/api/documents/:id', requireUploader, announce('document'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid document id.' });
  try {
    const db = getDb();
    const doc = await db.collection('documents').findOne({ id });
    if (!doc) return res.status(404).json({ error: 'Document not found.' });
    if (doc.uploadedByEmail !== req.session.user.email && req.session.user.role !== 'Administrator') {
      return res.status(403).json({ error: 'You can only delete your own documents.' });
    }
    if (doc.driveFileId) {
      await documentStorageService.deleteDocument(db, doc.driveFileId); // best-effort, never throws (see its own comment)
    } else if (doc.fileLink && doc.fileLink.startsWith('/uploads/documents/')) {
      const filename = path.basename(doc.fileLink);
      const filePath = path.join(__dirname, 'uploads', 'documents', filename);
      fs.unlink(filePath, () => {});
    }
    await db.collection('documents').deleteOne({ id });
    res.json({ success: true, message: 'Document deleted successfully.' });
  } catch (err) {
    console.error('❌ Delete document error:', err);
    res.status(500).json({ error: 'Unable to delete the document right now. Please try again.' });
  }
});

// ── DRIVE SYNC (bidirectional sync, 2026-11) ──────────────────────────────────────────────────────
// Manual "Sync now" (Document Library UI) — Administrator/Staff only (the two roles the shared library
// itself is for). The same reconciliation pass also runs automatically every LIFECYCLE_CHECK_INTERVAL_MS
// (see runLifecycleCheck's own setInterval below) — this route exists so an Admin/Staff user doesn't have
// to wait up to an hour to see a change just made directly in Drive.
app.post('/api/documents/sync-drive', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const result = await driveSyncService.runDriveSync(db);
    res.json(result);
  } catch (err) {
    console.error('❌ Drive sync error:', err);
    res.status(500).json({ ok: false, error: 'Sync failed unexpectedly. Please try again.' });
  }
});

// Last-sync time + outstanding conflict count, for the Document Library's own status banner — reads the
// same googleDocsIntegration record runDriveSync() itself writes to, never triggers a sync.
app.get('/api/documents/sync-status', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const integration = await db.collection('googleDocsIntegration').findOne({});
    const conflictCount = await db.collection('sync_conflicts').countDocuments({ resolved: false });
    res.json({
      connected: !!integration,
      lastDriveSyncAt: (integration && integration.lastDriveSyncAt) || null,
      lastDriveSyncSummary: (integration && integration.lastDriveSyncSummary) || null,
      openConflictCount: conflictCount
    });
  } catch (err) {
    console.error('❌ Drive sync status error:', err);
    res.status(500).json({ error: 'Unable to load sync status right now.' });
  }
});

// ── PENDING UPLOADS (duplicate-warning follow-up, 2026-11) ────────────────────────────────────────
// Resolves a duplicate-warning hold created by duplicateWarningGate() above for any of the DIRECT
// (non-OCR) upload routes — POST /api/requests/:id/documents, POST /api/document-requests/:id/documents,
// POST /api/college-requests/:id/reference-documents. (The OCR pipeline has its own equivalent: POST
// /api/ocr/confirm again, with acknowledgeDuplicate: true, using the same jobId as the pendingId — no
// separate accept route needed there, since the job itself already holds the temp file.) Generic across
// every direct route on purpose: by the time a duplicate was found, pendingUploadService already holds
// everything needed to finish that specific route's own archive + side effects — this endpoint never
// needs to know which route a given pendingId came from.
app.post('/api/uploads/pending/:pendingId/accept', requireAuth, async (req, res) => {
  const entry = pendingUploadService.peek(req.params.pendingId);
  if (!entry) {
    return res.status(404).json({ error: 'This upload is no longer pending — it may have already been resolved or expired. Please re-upload.' });
  }
  if (entry.uploadedByEmail && entry.uploadedByEmail !== req.session.user.email) {
    return res.status(403).json({ error: 'You do not have access to this upload.' });
  }
  try {
    const archived = await pendingUploadService.accept(req.params.pendingId);
    if (!archived) {
      return res.status(404).json({ error: 'This upload is no longer pending — it may have already been resolved or expired. Please re-upload.' });
    }
    // 2026-11 (first-upload-goes-missing fix): pass through whatever the originating route's own
    // finishUpload() closure returned — e.g. `updated` (the request, with its now-pushed
    // supportingDocuments entry) for /api/requests/:id/documents — not just documentId/fileLink, so a
    // caller that accepted a held duplicate can refresh its own view without a full page reload.
    res.json({ success: true, ...archived });
  } catch (err) {
    console.error('❌ Pending upload accept error:', err);
    res.status(500).json({ error: 'Unable to save the uploaded document right now. Please try again.' });
  }
});

// Cancel ("Cancel" on the duplicate warning): deletes the held temp file, creates no Document Library
// record, and no request-side-effect of any kind ever ran — the route that created this hold never got
// past duplicateWarningGate() in the first place.
app.post('/api/uploads/pending/:pendingId/cancel', requireAuth, (req, res) => {
  const entry = pendingUploadService.peek(req.params.pendingId);
  if (entry && entry.uploadedByEmail && entry.uploadedByEmail !== req.session.user.email) {
    return res.status(403).json({ error: 'You do not have access to this upload.' });
  }
  const cancelled = pendingUploadService.cancel(req.params.pendingId);
  res.json({ success: true, cancelled });
});

// ── PARTNERSHIPS (Registry) ───────────────────────────────────────────────────
// Canonical schema. `inst` is the ONLY accepted institution-name field — legacy
// code used to also fall back to `institution`/`partner`, but live data is 100%
// `inst` (confirmed against the full collection), so those aliases are dropped
// rather than perpetuated. Every field the Add/Edit forms actually send is
// listed here; anything else in the request body is rejected outright rather
// than silently written to a schemaless document.
// `nature` became a 'stringArray' (2026-09-19, multi-select Nature of
// Partnership) using the exact same generic array-field mechanism `unit`
// already established — unlike `unit`, it has no closed VALID_... allow-list
// (see the 'stringArray' branch below), because unrestricted free-text values
// were already accepted for `nature` as a plain string before this change
// (e.g. pre-existing records/OCR suggestions outside the Add form's 8-option
// list) and must keep working unmodified.
const PARTNERSHIP_FIELDS = {
  inst: 'string', country: 'string', region: 'string', type: 'string', nature: 'stringArray',
  cat: 'string', unit: 'stringArray', coordinator: 'string', partnerEmail: 'string', docLink: 'string',
  start: 'string', end: 'string', status: 'string', remarks: 'string',
  startYear: 'number', endYear: 'number'
};
const REQUIRED_PARTNERSHIP_FIELDS = ['inst', 'type', 'unit', 'start', 'end'];
const VALID_PARTNERSHIP_TYPES = ['MOA', 'MOU'];
const VALID_PARTNERSHIP_CATEGORIES = ['International', 'Local'];
const VALID_PARTNERSHIP_STATUSES = ['Active', 'Expiring Soon', 'Expired'];
// Responsible Unit (Registry → Add/Edit Partnership → CSPC-CIRL Details) — 2026-11 investigation: this used
// to be a closed set hardcoded here AND separately in assets/js/pages/registry-gridjs.init.js's own
// UNIT_OPTIONS, with no way for an Administrator/Staff user to add a unit that legitimately doesn't exist
// yet without a code change. Now backed by the `responsibleunits` collection (GET/POST
// /api/responsible-units below) — this constant survives only as the one-time seed list (db.js, so every
// existing unit keeps working with zero migration) and as the final fallback if that collection is
// ever somehow empty when validPartnershipUnitNames() runs. The set itself is no longer closed in the
// "nobody can ever add to it" sense, but a save is still validated against a real, authoritative list —
// never free text, unlike Document Request's combobox.
const VALID_PARTNERSHIP_UNITS = ['CCS', 'CILS', 'CETE', 'CNAS', 'CAMS', 'CIRL'];

// The current authoritative Responsible Unit list, read fresh on every save (not cached) — a Responsible
// Unit is added rarely enough that this one extra query per partnership save is not worth the staleness
// risk of a cache that could let someone else's brand-new unit "fail to validate" for a few minutes.
async function validPartnershipUnitNames(db) {
  const units = await db.collection('responsibleunits').find({}).toArray();
  return units.length ? units.map(u => u.name) : VALID_PARTNERSHIP_UNITS.slice();
}
// Country (2026-09-22): the Registry's Add/Edit Partnership form now presents Country as a closed <select> —
// see assets/js/pages/registry-gridjs.init.js's COUNTRY_OPTIONS for that list. Deliberately NOT enforced here
// as a matching server-side enum: the existing partnership test suite (partnerships.test.js's dashboard/
// country-aggregation tests, reports.test.js, search-api.test.js, and others) has long relied on posting
// arbitrary placeholder strings ("Testland", "Jesttest Wonderland", ...) directly to this API for test
// isolation, and this app has never restricted `country` to a closed set server-side (unlike type/cat/status/
// unit, which always were closed sets). Adding one now would break that established, load-bearing test
// pattern — "do not break existing API validation" wins over retroactively closing this field. What IS
// validated below is that a submitted value is a sane string, not that it's a member of any specific list —
// the same defense-in-depth the client dropdown itself already gives normal usage.
const PARTNERSHIP_COUNTRY_MAX_LENGTH = 100;

/**
 * Builds a MongoDB-safe field set from a request body: unknown keys must
 * already have been rejected by the caller (see the `unknown fields` checks
 * below) before this runs. Every accepted field is checked against its
 * declared type — a bracket/dot-notation-injected object or array can never
 * pass the `typeof` check, so it's simply reported as a type error rather
 * than ever reaching `$set`/`insertOne`.
 */
function sanitizePartnershipFields(body, { requireCore, validUnits }) {
  // Callers that don't pass validUnits (there are none left in this file, but kept defensive for any
  // future/test caller) still get real validation, just against the seed list rather than the live DB set.
  validUnits = validUnits || VALID_PARTNERSHIP_UNITS;
  const fields = {};
  const errors = [];
  for (const [field, type] of Object.entries(PARTNERSHIP_FIELDS)) {
    const value = body[field];
    if (value === undefined) continue;
    if (type === 'string') {
      if (typeof value !== 'string') { errors.push(`${field} must be a string.`); continue; }
      const trimmed = value.trim();
      if (field === 'inst' && !trimmed) { errors.push('inst must not be empty.'); continue; }
      if (field === 'country' && trimmed.length > PARTNERSHIP_COUNTRY_MAX_LENGTH) {
        errors.push(`country must be ${PARTNERSHIP_COUNTRY_MAX_LENGTH} characters or fewer.`); continue;
      }
      fields[field] = trimmed;
    } else if (type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) { errors.push(`${field} must be a number.`); continue; }
      fields[field] = value;
    } else if (type === 'stringArray') {
      // Accepts a real array (the combobox's normal shape) or, for backward
      // compatibility with any caller still sending the pre-2026-09-03
      // single-value shape, a plain string wrapped into a one-item array.
      // Always stored as an array going forward.
      const raw = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : null);
      if (raw === null) { errors.push(`${field} must be a string or an array of strings.`); continue; }
      const seen = new Set();
      const cleaned = [];
      let invalid = false;
      for (const v of raw) {
        if (typeof v !== 'string') { invalid = true; break; }
        const trimmed = v.trim();
        if (!trimmed) continue;
        if (field === 'unit' && !validUnits.includes(trimmed)) { invalid = true; break; }
        const key = trimmed.toLowerCase();
        if (seen.has(key)) continue; // de-dupe silently — the UI already prevents this, this is just defense-in-depth
        seen.add(key);
        cleaned.push(trimmed);
      }
      if (invalid) {
        errors.push(field === 'unit'
          ? 'unit must only contain: ' + validUnits.join(', ')
          : `${field} must be an array of strings.`);
        continue;
      }
      fields[field] = cleaned;
    }
  }
  if (fields.type !== undefined && !VALID_PARTNERSHIP_TYPES.includes(fields.type)) {
    errors.push('type must be one of: ' + VALID_PARTNERSHIP_TYPES.join(', '));
  }
  if (fields.cat !== undefined && !VALID_PARTNERSHIP_CATEGORIES.includes(fields.cat)) {
    errors.push('cat must be one of: ' + VALID_PARTNERSHIP_CATEGORIES.join(', '));
  }
  if (fields.status !== undefined && !VALID_PARTNERSHIP_STATUSES.includes(fields.status)) {
    errors.push('status must be one of: ' + VALID_PARTNERSHIP_STATUSES.join(', '));
  }
  if (requireCore) {
    for (const field of REQUIRED_PARTNERSHIP_FIELDS) {
      const v = fields[field];
      const missing = Array.isArray(v) ? v.length === 0 : !v;
      if (missing) errors.push(`${field} is required.`);
    }
  }
  return { fields, errors };
}

// ── RESPONSIBLE UNITS (2026-11) ───────────────────────────────────────────────
// The Add/Edit Partnership form's "Responsible Unit" field used to be a closed set hardcoded in two places
// (VALID_PARTNERSHIP_UNITS above and registry-gridjs.init.js's own UNIT_OPTIONS) with no way for an
// Administrator/Staff user to add a legitimately-missing unit without a code change. Backed by its own
// collection now — same requireStaffAccess gate as /api/partnerships itself, since this field is only ever
// edited from that same Administrator/Staff-only form; no new, more permissive access was introduced.
app.get('/api/responsible-units', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const units = await db.collection('responsibleunits').find({}).sort({ name: 1 }).toArray();
    res.json(units);
  } catch (err) {
    console.error('❌ Responsible units list error:', err);
    res.status(500).json({ error: 'Unable to load responsible units right now. Please try again.' });
  }
});

const RESPONSIBLE_UNIT_MAX_LENGTH = 100;
// Letters/digits/spaces and a short list of punctuation real CSPC unit names actually use (CIRL's own full
// name has a comma-free ampersand-free style, but e.g. "College of Arts & Sciences" or "Office of the VP
// for Academic Affairs (OVPAA)" are realistic) — rejects anything that looks like markup/script content
// rather than a department name, the same spirit as filename sanitization elsewhere in this app.
const RESPONSIBLE_UNIT_NAME_RE = /^[A-Za-z0-9 .,&'()\/-]+$/;

// No announce() here deliberately — that middleware's 'partnership' topic reads body.partnership to build
// its realtime broadcast, which this response doesn't have; reusing it would publish a misleading
// partnership.updated event with no real id attached. Adding a Responsible Unit isn't a collaborative
// live-edit scenario the way a partnership record is, so no realtime event is needed for it at all.
app.post('/api/responsible-units', requireStaffAccess, async (req, res) => {
  try {
    const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
    if (!name) return res.status(400).json({ error: 'Unit name is required.' });
    if (name.length > RESPONSIBLE_UNIT_MAX_LENGTH) {
      return res.status(400).json({ error: `Unit name must be ${RESPONSIBLE_UNIT_MAX_LENGTH} characters or fewer.` });
    }
    if (!RESPONSIBLE_UNIT_NAME_RE.test(name)) {
      return res.status(400).json({ error: 'Unit name may only contain letters, numbers, spaces, and basic punctuation.' });
    }
    const db = getDb();
    // Case-insensitive duplicate check (buildExactCaseInsensitiveMatch/escapeRegexLiteral — the exact same
    // helpers the Custom Report Builder's Country matching already uses for this identical "same value,
    // different casing" problem) — "CIRL" existing must block "cirl", "Cirl", etc., not just an exact
    // byte-for-byte match.
    const existing = await db.collection('responsibleunits').findOne({ name: buildExactCaseInsensitiveMatch(name) });
    if (existing) return res.status(409).json({ error: `"${existing.name}" already exists as a Responsible Unit.` });

    const unit = await insertWithNextId(db.collection('responsibleunits'), (id) => (
      { id, name, createdAt: new Date().toISOString(), createdByEmail: req.session.user.email }
    ));
    res.json({ success: true, unit });
  } catch (err) {
    // A unique-index race (two simultaneous adds of the same name) surfaces as a duplicate-key error here —
    // reported as the same friendly "already exists" message a sequential duplicate gets, not a raw DB error.
    if (err && err.code === 11000) {
      return res.status(409).json({ error: 'That Responsible Unit already exists.' });
    }
    console.error('❌ Create Responsible Unit error:', err);
    res.status(500).json({ error: 'Unable to create the Responsible Unit right now. Please try again.' });
  }
});

// Registry CRUD — Administrator and Staff share full authority (2026-08-27
// full-parity revision); every other role stays read-only or unauthenticated.
//
// `sourceRequestId` (optional, 2026-09-04): set when this save is the
// completion of the "Approve a Partnership Request" flow — Approve no
// longer flips the request straight to Approved (see PATCH /api/requests/:id
// history above); instead it opens this same Add New Partnership form,
// pre-filled, and the request is only marked Approved/linked once the
// reviewer actually saves a partnership here. This keeps ONE creation path
// (this endpoint) for both a manually-added partnership and a
// request-approval conversion — no second Registry-writing code path.
app.post('/api/partnerships', requireStaffAccess, announce('partnership'), async (req, res) => {
  try {
    const { sourceRequestId, ...partnershipBody } = req.body;
    const unknown = Object.keys(partnershipBody).filter(k => !(k in PARTNERSHIP_FIELDS));
    if (unknown.length) {
      console.warn('⚠️ Partnership create rejected — unknown field(s):', unknown.join(', '));
      return res.status(400).json({ error: 'Some of the submitted information could not be processed. Please refresh the page and try again.' });
    }
    const db = getDb();
    const { fields, errors } = sanitizePartnershipFields(partnershipBody, { requireCore: true, validUnits: await validPartnershipUnitNames(db) });
    if (errors.length) {
      return res.status(400).json({ error: errors.join(' ') });
    }

    // ── Approved-Request → Registry conversion ──────────────────────────────
    // Resolved before the insert so a request that was already converted
    // (a duplicate Approve click, a re-opened tab, a retry after the
    // request-side update below failed) never creates a second partnership —
    // the existing one is simply returned instead. Checked by BOTH the
    // request's own linkedPartnershipId AND a reverse lookup by
    // sourceRequestId on `partnerships`, so this stays idempotent even if a
    // previous attempt inserted the partnership but crashed before the
    // request could be updated.
    let sourceRequest = null;
    if (sourceRequestId !== undefined && sourceRequestId !== null && sourceRequestId !== '') {
      const reqId = parseInt(sourceRequestId, 10);
      sourceRequest = await db.collection('requests').findOne({ id: reqId });
      if (!sourceRequest) {
        return res.status(404).json({ error: 'Source partnership request not found.' });
      }
      let existingPartnership = null;
      if (sourceRequest.linkedPartnershipId) {
        existingPartnership = await db.collection('partnerships').findOne({ id: sourceRequest.linkedPartnershipId });
      }
      if (!existingPartnership) {
        existingPartnership = await db.collection('partnerships').findOne({ sourceRequestId: reqId });
      }
      if (existingPartnership) {
        if (sourceRequest.status !== 'Approved' || sourceRequest.linkedPartnershipId !== existingPartnership.id) {
          await db.collection('requests').updateOne(
            { id: reqId },
            { $set: { status: 'Approved', linkedPartnershipId: existingPartnership.id, decidedBy: req.session.user.name, updatedAt: new Date().toISOString() } }
          );
        }
        return res.json({ success: true, partnership: existingPartnership, alreadyConverted: true });
      }
      if (!UNDECIDED_REQUEST_STATUSES.includes(sourceRequest.status)) {
        return res.status(409).json({ error: `This request is no longer available for conversion (current status: ${sourceRequest.status}).` });
      }
    }

    // Map location (2026-09-19): resolved from the PARTNER institution +
    // country, server-side, after the duplicate-conversion check above so an
    // already-converted request never triggers a lookup. Never throws and is
    // time-bounded — a geocoding problem degrades to a country-level or
    // unresolved location, it can never fail or stall the save. Clients cannot
    // supply lat/lng/location* themselves (not in PARTNERSHIP_FIELDS).
    const location = geocoding.buildLocationUpdate(
      await geocoding.resolveLocation({ institution: fields.inst, country: fields.country })
    );

    const entry = await insertWithNextId(db.collection('partnerships'), (nextId) => {
      const candidate = { id: nextId, ...fields, ...location.set };
      if (sourceRequest) candidate.sourceRequestId = sourceRequest.id;
      return candidate;
    });
    await logActivity(db, req.session.user, 'ADD', `Partnership added: ${entry.inst || 'Record #' + entry.id} (${entry.type || ''})`, { category: 'Partnership', status: 'success' });

    if (sourceRequest) {
      await db.collection('requests').updateOne(
        { id: sourceRequest.id },
        { $set: { status: 'Approved', linkedPartnershipId: entry.id, decidedBy: req.session.user.name, updatedAt: new Date().toISOString() } }
      );
      await logActivity(db, req.session.user, 'APPROVE',
        `Partnership request approved and converted to Registry: ${sourceRequest.institution} (Record #${entry.id})`, { category: 'Partnership Request', status: 'success' });
      if (sourceRequest.submittedByEmail) {
        const submitter = await db.collection('users').findOne({ email: sourceRequest.submittedByEmail });
        await notifyUsers(db, [sourceRequest.submittedByEmail], sourceRequest.isCollegeReport
          ? {
            module: 'request',
            tag: 'College Partnership Report',
            icon: 'ri-checkbox-circle-line',
            color: 'success',
            title: `Partnership recorded by CIRL: ${sourceRequest.institution}`,
            desc: `CIRL recorded your college's ${sourceRequest.type || 'agreement'} with ${sourceRequest.institution} in the Partnership Registry.`,
            link: prLinkForRole(submitter && submitter.role, sourceRequest.id)
          }
          : {
            module: 'request',
            tag: sourceRequest.isRenewal ? 'Renewal Request' : 'Partnership Request',
            icon: 'ri-checkbox-circle-line',
            color: 'success',
            title: `Partnership Request Approved: ${sourceRequest.institution}`,
            desc: `Your partnership request for ${sourceRequest.institution} has been approved and added to the Partnership Registry.`,
            link: prLinkForRole(submitter && submitter.role, sourceRequest.id)
          });
      }
    }

    res.json({ success: true, partnership: entry });
  } catch (err) {
    console.error('❌ Partnership create error:', err);
    res.status(500).json({ error: 'Unable to create the partnership right now. Please try again.' });
  }
});

app.patch('/api/partnerships/:id', requireStaffAccess, announce('partnership', { prior: priorPartnership }), async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const unknown = Object.keys(req.body).filter(k => !(k in PARTNERSHIP_FIELDS));
    if (unknown.length) {
      console.warn('⚠️ Partnership update rejected — unknown field(s):', unknown.join(', '));
      return res.status(400).json({ error: 'Some of the submitted information could not be processed. Please refresh the page and try again.' });
    }
    const db = getDb();
    const { fields, errors } = sanitizePartnershipFields(req.body, { requireCore: false, validUnits: await validPartnershipUnitNames(db) });
    if (errors.length) {
      return res.status(400).json({ error: errors.join(' ') });
    }
    if (Object.keys(fields).length === 0) {
      return res.status(400).json({ error: 'No valid fields to update.' });
    }

    const existing = await db.collection('partnerships').findOne({ id });
    if (!existing) return res.status(404).json({ error: 'The partnership record you are trying to update could not be found.' });

    // Re-evaluate the map location ONLY when the institution or country
    // actually changed (see resolveForUpdate) — so an edit never leaves
    // coordinates that belong to the previous institution/country, while any
    // other edit leaves the record's existing location (legacy included)
    // exactly as it was.
    const location = await geocoding.resolveForUpdate(existing, fields);
    const update = { $set: { ...fields, ...(location ? location.set : {}) } };
    if (location && location.unset.length) {
      update.$unset = Object.fromEntries(location.unset.map(k => [k, '']));
    }
    await db.collection('partnerships').updateOne({ id }, update);
    const updated = await db.collection('partnerships').findOne({ id });
    if (!updated) return res.status(404).json({ error: 'The partnership record you are trying to update could not be found.' });
    await logActivity(db, req.session.user, 'EDIT', `Partnership updated: ${updated.inst || 'Record #' + id} (${updated.type || ''})`, { category: 'Partnership', status: 'success' });
    res.json({ success: true, partnership: updated });
  } catch (err) {
    console.error('❌ Partnership update error:', err);
    res.status(500).json({ error: 'Unable to update the partnership right now. Please try again.' });
  }
});

// Map-location preview for the Add/Edit Partnership form: tells the person
// what location a save would produce (exact / approximate / unresolved)
// BEFORE they save. Read-only — writes nothing to partnerships — and uses the
// exact same resolver (and cache) as the save itself, so the preview and the
// saved result agree. Administrator + Staff only, like the routes it serves.
// Callers must invoke this on commit (institution picked / field left), not
// per keystroke — the provider's usage policy forbids autocomplete-style use.
app.post('/api/geocode/preview', requireStaffAccess, geocodePreviewLimiter, async (req, res) => {
  const body = req.body || {};
  const institution = typeof body.institution === 'string' ? body.institution.trim().slice(0, 200) : '';
  const country = typeof body.country === 'string' ? body.country.trim().slice(0, 100) : '';
  const location = await geocoding.resolveLocation({ institution, country });
  res.json(geocoding.toPublicLocation(location));
});

app.delete('/api/partnerships/:id', requireStaffAccess, announce('partnership', { prior: priorPartnership }), async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const target = await db.collection('partnerships').findOne({ id });
    await db.collection('partnerships').deleteOne({ id });
    await logActivity(db, req.session.user, 'DELETE', `Partnership deleted: ${target ? (target.inst || 'Record #' + id) : 'Record #' + id}`, { category: 'Partnership', status: 'success' });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Partnership delete error:', err);
    res.status(500).json({ error: 'Unable to delete the partnership right now. Please try again.' });
  }
});

// ── PARTNERSHIP STATS (for Reports DSS) ──────────────────────────────────────
app.get('/api/partnerships/stats', requireAuth, async (req, res) => {
  try {
    const db = getDb();
    const all = await db.collection('partnerships').find({}).toArray();
    // Recompute status live from each record's own end date — the same
    // authoritative computeStatusFromEnd() the Reports & Analytics engine
    // uses — rather than trusting the stored `status` field, which is only
    // refreshed by the hourly lifecycle job and can be stale by up to an
    // hour. Without this, the Reports page's own quick-export cards (Active
    // Partnerships List, Expiring Soon List, etc.) could show a live count
    // here that disagreed with what clicking that same card's PDF/Excel
    // button actually exports.
    all.forEach(p => {
      const calcStatus = computeStatusFromEnd(p.end);
      if (calcStatus) p.status = calcStatus;
    });
    const total = all.length;
    const active = all.filter(p => p.status === 'Active').length;
    const expiring = all.filter(p => p.status === 'Expiring Soon').length;
    const expired = all.filter(p => p.status === 'Expired').length;
    const byType = {};
    const byRegion = {};
    const byUnit = {};
    const byInstitutionCounts = {};
    const byCountryCounts = {};
    all.forEach(p => {
      byType[p.type] = (byType[p.type] || 0) + 1;
      byRegion[p.region] = (byRegion[p.region] || 0) + 1;
      // unit is an array on records created since the 2026-09-03 multi-unit
      // combobox (legacy records still hold a single string) — a partnership
      // with multiple responsible units counts toward each unit's tally.
      const units = Array.isArray(p.unit) ? p.unit : (p.unit ? [p.unit] : []);
      units.forEach(u => { byUnit[u] = (byUnit[u] || 0) + 1; });
      if (p.inst) byInstitutionCounts[p.inst] = (byInstitutionCounts[p.inst] || 0) + 1;
      // A blank/whitespace-only country is excluded entirely — same
      // "skip rather than fabricate a bucket" handling byInstitution already
      // uses for a missing `inst` — so the Dashboard's "Partnership by
      // Country" widget's percentages are always of records that actually
      // name a country, never silently diluted by an "Unspecified" slice.
      const country = (typeof p.country === 'string' ? p.country : '').trim();
      if (country) byCountryCounts[country] = (byCountryCounts[country] || 0) + 1;
    });
    // Top 8 institutions by count — an institution-by-institution breakdown can
    // have far more distinct values than the small, fixed set of CSPC units, so
    // this caps the chart the same way "Top Partner Countries" already does.
    const byInstitution = Object.fromEntries(
      Object.entries(byInstitutionCounts).sort((a, b) => b[1] - a[1]).slice(0, 8)
    );
    // byCountry is intentionally NOT capped (unlike byInstitution above) — the
    // Dashboard's "Partnership by Country" widget shows a percentage
    // distribution, which is only meaningful if it accounts for every country
    // on record; a small set of distinct countries is expected here anyway
    // (unlike the much larger, uncapped set of partner institutions).
    const byCountry = Object.fromEntries(
      Object.entries(byCountryCounts).sort((a, b) => b[1] - a[1])
    );
    res.json({ total, active, expiring, expired, byType, byRegion, byUnit, byInstitution, byCountry });
  } catch (err) {
    console.error('❌ Partnership stats error:', err);
    res.status(500).json({ error: 'Unable to load partnership statistics right now. Please try again.' });
  }
});

// ── REPORT EXPORTS (real PDF/Excel generation) ────────────────────────────────

function safeFilename(title) {
  return title.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '') || 'report';
}

// Shared NoSQL-operator-injection guard (2026-11 audit fix) for any single req.query value headed into a
// Mongo filter. Express's query parser turns bracket/dot-notation input (e.g. ?status[$ne]=Approved) into
// a nested object rather than a string, so requiring `typeof value === 'string'` rejects every
// MongoDB-operator-injection shape in one check — there's no pattern to blacklist, because anything that
// isn't a plain string is simply never looked at. `allowedValues`, when given, additionally restricts the
// result to a known-safe set (still just an equality value, never an operator) — omit it for fields with
// no practical fixed vocabulary (e.g. free-form document type names).
function safeQueryString(value, allowedValues) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (allowedValues && !allowedValues.includes(value)) return undefined;
  return value;
}

// Only these five fields are ever filterable, and only as plain equality
// matches on a plain string — see safeQueryString above for the injection
// guard every field here goes through. Unknown field names (not in this
// list) are likewise never read from `query` at all, injection-shaped or not.
const PARTNERSHIP_FILTER_FIELDS = ['status', 'type', 'cat', 'region', 'unit'];

function buildPartnershipFilter(query) {
  const filter = {};
  for (const field of PARTNERSHIP_FILTER_FIELDS) {
    const value = safeQueryString(query[field]);
    if (value) filter[field] = value;
  }
  return filter;
}

/**
 * Parses a date input into a Date object representing the beginning or end of
 * that calendar day in local time, avoiding UTC timestamp shifts.
 * Handles bare "YYYY-MM-DD" date strings, Date instances, and formatted
 * display strings (e.g. "Sep 26, 2023" or "September 26, 2023").
 */
function parseLocalDate(input, isEndOfDay = false) {
  if (!input) return null;
  if (input instanceof Date) {
    if (isNaN(input.getTime())) return null;
    return isEndOfDay
      ? new Date(input.getFullYear(), input.getMonth(), input.getDate(), 23, 59, 59, 999)
      : new Date(input.getFullYear(), input.getMonth(), input.getDate(), 0, 0, 0, 0);
  }
  const str = String(input).trim();
  const isoMatch = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    const m = parseInt(isoMatch[2], 10) - 1;
    const d = parseInt(isoMatch[3], 10);
    return isEndOfDay
      ? new Date(y, m, d, 23, 59, 59, 999)
      : new Date(y, m, d, 0, 0, 0, 0);
  }
  const parsed = new Date(str);
  if (isNaN(parsed.getTime())) return null;
  return isEndOfDay
    ? new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 23, 59, 59, 999)
    : new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 0, 0, 0, 0);
}

/**
 * Returns the relevant partnership date string for filtering purposes.
 * For expiration-centric report types / statuses (e.g. 'Expired Partnerships',
 * 'Expired List', 'Expiration', 'Expiring Soon'), the expiration date (end) is the primary relevant date.
 * For all other reports (e.g. 'Active Partnerships', 'Summary', etc.), the
 * date of signing/establishment (start) is the authoritative relevant date.
 * Falls back to the other date field if the primary is missing.
 */
function getRelevantPartnershipDate(doc, options = {}) {
  const reportType = options.reportType || '';
  const status = options.status || '';
  const isExpiryCentric = [
    'Expired Partnerships', 'Expired List', 'Expiration', 'Expiring Soon'
  ].includes(reportType) || ['Expired', 'Expiring Soon'].includes(status);

  if (isExpiryCentric) {
    return doc.end || doc.endDate || doc.start || doc.startDate || null;
  }
  return doc.start || doc.startDate || doc.end || doc.endDate || null;
}

/**
 * Custom Report Builder Date Range Filter:
 * Strict inclusive boundary filtering on the partnership's relevant date.
 *
 * 1. Date From only:
 *    - Include only partnerships whose relevant date falls ON or AFTER Date From (>= dateFrom).
 *    - Exclude anything before Date From.
 * 2. Date To only:
 *    - Include only partnerships whose relevant date falls ON or BEFORE Date To (<= dateTo).
 *    - Exclude anything after Date To.
 * 3. Date From + Date To:
 *    - Include ONLY partnerships whose relevant date falls between Date From and Date To, inclusive.
 *    - Exclude anything before Date From or after Date To.
 *
 * Boundaries are inclusive. Local calendar date semantics are strictly preserved.
 */
function filterByDateRange(docs, dateFrom, dateTo, options = {}) {
  if (!dateFrom && !dateTo) return docs;
  const from = dateFrom ? parseLocalDate(dateFrom, false) : null;
  const to = dateTo ? parseLocalDate(dateTo, true) : null;

  return docs.filter(d => {
    const rawDate = getRelevantPartnershipDate(d, options);
    if (!rawDate) return false;
    const targetDate = parseLocalDate(rawDate, false);
    if (!targetDate) return false;

    if (from && targetDate < from) return false;
    if (to && targetDate > to) return false;
    return true;
  });
}

// Mid-Year/Yearly Output Report ONLY — unlike filterByDateRange() above
// (deliberately an overlap filter: a partnership whose [start,end] range
// merely touches the window is included, correct for "what was active during
// X"), these two reports need "what was actually established/signed during
// X", so this checks only the partnership's own signing date (`start` — the
// same authoritative field Target Tracker's computeTargetAccomplishment()
// already uses for identical "was this partnership established in period Y"
// semantics). Using the overlap filter here was the bug: any still-active
// multi-year partnership signed long before the report's window overlaps
// every year in between and would otherwise leak into every Mid-Year/Yearly
// report for as long as it stays active.
function filterByStartDateInRange(docs, from, to) {
  return docs.filter(d => {
    const start = new Date(d.start);
    if (isNaN(start)) return false;
    return start >= from && start <= to;
  });
}

/**
 * Streams a simple paginated table as a landscape PDF — shared by every
 * PDF export route so pagination/header drawing isn't duplicated per report.
 */
// `summaryLine` is optional and additive — existing callers that don't pass it get the exact same output as
// before. Deliberately a single pre-built STRING, not a data object this function would have to interpret:
// renderTablePdf() is shared/generic by design (title/columns/rows only), so computing what a summary means
// stays the caller's own business logic, not something duplicated or guessed at in here.
// ── Official CIRL letterhead + footer for generated PDF reports (2026-12-07) ──
// Copies CIRL's own document template ("Rankings, Ratings and Accreditations"): centred CSPC logo, school
// name, campus, office name, then a blue-and-yellow rule; the footer repeats the contact line above a
// yellow-and-blue rule, the quality logos and the motto. Pages using it need CIRL_PDF_FOOTER_SPACE as
// their bottom margin so content stops above the footer.
const CIRL_PDF_BLUE = '#1565c0';
const CIRL_PDF_YELLOW = '#f5b800';
const CIRL_PDF_FOOTER_SPACE = 100;
function drawCirlLetterhead(doc) {
  const left = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.right - left;
  const top = doc.page.margins.top;
  const LOGO = 44;
  try { doc.image(path.join(__dirname, 'public', 'images', 'cspc.PNG'), left + (width - LOGO) / 2, top, { width: LOGO, height: LOGO }); } catch (e) { /* optional */ }
  doc.font('Helvetica-Bold').fontSize(11).fillColor('#000')
    .text('CAMARINES SUR POLYTECHNIC COLLEGES', left, top + LOGO + 5, { width, align: 'center' });
  doc.font('Helvetica').fontSize(9.5).fillColor('#000').text('Nabua, Camarines Sur', left, doc.y, { width, align: 'center' });
  doc.font('Helvetica-Bold').fontSize(9.5).text('CENTER FOR INTERNATIONAL RELATIONS AND LINKAGES', left, doc.y + 9, { width, align: 'center' });
  const ruleY = doc.y + 5;
  doc.rect(left, ruleY, width * 0.7, 3.5).fill(CIRL_PDF_BLUE);
  doc.rect(left + width * 0.7, ruleY, width * 0.3, 3.5).fill(CIRL_PDF_YELLOW);
  doc.fillColor('#000').strokeColor('#000').lineWidth(1);
  doc.x = left;
  doc.y = ruleY + 14;
  return doc.y;
}
// First page + every page added later (like the template, each page carries the letterhead). The new page's
// top margin moves below the letterhead, so code that starts a page at doc.page.margins.top lands under it.
function startCirlLetterhead(doc) {
  drawCirlLetterhead(doc);
  doc.on('pageAdded', () => {
    drawCirlLetterhead(doc);
    doc.page.margins.top = doc.y - 4;
  });
  return doc.y;
}
function drawCirlFooter(doc, pageNo, pageCount) {
  const savedBottom = doc.page.margins.bottom;
  doc.page.margins.bottom = 0; // writing below the printable area must not trigger an automatic new page
  const left = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.right - left;
  const y = doc.page.height - CIRL_PDF_FOOTER_SPACE + 18;
  doc.font('Helvetica').fontSize(8.5).fillColor('#000')
    .text('Telephone No. (054) 288-4421 to 23 local 206/', left, y, { width: width / 2, lineBreak: false })
    .text('Email: cspcinternational@cspc.edu.ph', left + width / 2, y, { width: width / 2, align: 'right', lineBreak: false });
  const ruleY = y + 13;
  doc.rect(left, ruleY, width * 0.3, 3.5).fill(CIRL_PDF_YELLOW);
  doc.rect(left + width * 0.3, ruleY, width * 0.7, 3.5).fill(CIRL_PDF_BLUE);
  const LOGO_H = 26, GAP = 8;
  const logos = ['PQA.JPG', 'TUV.png', 'QS.png'];
  let x = left + (width - (logos.length * LOGO_H + (logos.length - 1) * GAP)) / 2;
  logos.forEach((f) => {
    try { doc.image(path.join(__dirname, 'public', 'images', f), x, ruleY + 8, { fit: [LOGO_H, LOGO_H], align: 'center', valign: 'center' }); } catch (e) { /* optional */ }
    x += LOGO_H + GAP;
  });
  const mottoY = ruleY + 8 + LOGO_H + 5;
  doc.font('Times-Italic').fontSize(9).fillColor('#333')
    .text('Bridging Excellence, Engaging the World, Transforming Lives.', left, mottoY, { width, align: 'center', lineBreak: false });
  if (pageCount > 1) {
    doc.font('Helvetica').fontSize(7.5).fillColor('#888')
      .text(`Page ${pageNo} of ${pageCount}`, left, mottoY + 1, { width, align: 'right', lineBreak: false });
  }
  doc.fillColor('#000');
  doc.page.margins.bottom = savedBottom;
}

function renderTablePdf(res, { title, filename, subtitle, columns, rows, summaryLine }) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.pdf"`);

  const doc = new PDFDocument({ margins: { top: 40, left: 40, right: 40, bottom: CIRL_PDF_FOOTER_SPACE }, size: 'A4', layout: 'landscape', bufferPages: true });
  // A mid-stream failure (PDFKit internal error, or the client disconnecting
  // before the download finishes) fires as an 'error' event on these streams,
  // not a thrown exception — uncaught, that crashes the process. Closes S14
  // (Roadmap v2 Phase G5, docs/SYSTEM_AUDIT_2026-07-16.md).
  doc.on('error', (err) => {
    console.error('❌ PDF generation error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Unable to generate the PDF right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  });
  res.on('error', (err) => {
    console.error('❌ PDF response stream error:', err);
  });
  // A client disconnecting mid-download fires 'close' on the response, not
  // 'error' — confirmed empirically during this fix's own verification (a
  // throttled-then-aborted curl download produced no 'error' event, only
  // 'close'). writableEnded is false only when the stream was cut off before
  // res.end() was reached normally.
  res.on('close', () => {
    if (!res.writableEnded) console.error('❌ PDF download interrupted (client disconnected before completion)');
  });
  doc.pipe(res);

  // ── Full CSPC-CIRL Letterhead (matching the official template design) ──
  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const contentWidth = right - left;
  startCirlLetterhead(doc);

  doc.fontSize(14).font('Helvetica-Bold').fillColor('#000').text(title, { align: 'center' });
  doc.moveDown(0.3);
  doc.fontSize(9).font('Helvetica').fillColor('#666')
    .text(subtitle, { align: 'center' });
  if (summaryLine) {
    doc.moveDown(0.3);
    doc.fontSize(8.5).font('Helvetica-Bold').fillColor('#444').text(summaryLine, { align: 'center' });
  }
  // Fixed gap before the table's own column-header bar (drawHeader(), below) — same subtitle/header-overlap
  // fix as renderPartnershipReportPdf's drawLetterhead(); see pdfTableHelper.sectionGap's comment.
  pdfTableHelper.sectionGap(doc);
  doc.fillColor('#000');

  const startX = doc.page.margins.left;
  const pageTop = doc.page.margins.top;
  const pageBottom = doc.page.height - doc.page.margins.bottom;

  // Bordered grid table (same style as the List of Activities export): columns scaled to the full content
  // width, every label/cell drawn at a fixed row top (never doc.y-relative, so headers can't stagger), each
  // row measured at the SAME inner width it is drawn at (so text can't overflow its row and spill pages).
  const PAD_X = 4, PAD_Y = 4, MAX_LINES = 5;
  const totalW = columns.reduce((s, c) => s + c.width, 0);
  const cols = columns.map(c => ({ ...c, w: (c.width / totalW) * contentWidth }));
  const BODY_FONT = 7.5, HEAD_FONT = 8;

  function drawColumnLines(y, h, color) {
    let x = startX;
    doc.lineWidth(0.5).strokeColor(color);
    cols.forEach((c, i) => {
      if (i > 0) doc.moveTo(x, y).lineTo(x, y + h).stroke();
      x += c.w;
    });
    doc.rect(startX, y, contentWidth, h).stroke();
  }

  function drawHeader() {
    doc.font('Helvetica-Bold').fontSize(HEAD_FONT);
    const hH = Math.max(18, ...cols.map(c => doc.heightOfString(c.label, { width: c.w - PAD_X * 2 }))) + PAD_Y * 2;
    const y = doc.y;
    doc.rect(startX, y, contentWidth, hH).fillColor('#0a58ca').fill();
    let x = startX;
    doc.fillColor('#ffffff');
    cols.forEach(c => {
      const th = doc.heightOfString(c.label, { width: c.w - PAD_X * 2 });
      doc.text(c.label, x + PAD_X, y + (hH - th) / 2, { width: c.w - PAD_X * 2, align: c.align || 'left' });
      x += c.w;
    });
    drawColumnLines(y, hH, '#0a58ca');
    doc.y = y + hH;
    doc.font('Helvetica').fontSize(BODY_FONT).fillColor('#000');
  }

  if (!rows.length) {
    drawHeader();
    doc.text('No records match this report.', startX, doc.y + 6);
  } else {
    drawHeader();
    doc.font('Helvetica').fontSize(BODY_FONT);
    const lineH = doc.heightOfString('Mg', { width: 1000 });
    const cap = lineH * MAX_LINES;
    rows.forEach((row, idx) => {
      const texts = cols.map(c => {
        const v = row[c.key];
        return String(v == null || v === '' ? '—' : v);
      });
      const heights = texts.map((t, i) => Math.min(doc.heightOfString(t, { width: cols[i].w - PAD_X * 2 }), cap));
      const h = Math.max(16, ...heights) + PAD_Y * 2;
      if (doc.y + h > pageBottom) {
        doc.addPage();
        doc.y = doc.page.margins.top; // below the repeated letterhead
        drawHeader();
      }
      const y = doc.y;
      if (idx % 2 === 1) doc.rect(startX, y, contentWidth, h).fillColor('#f4f6fb').fill();
      doc.fillColor('#000');
      let x = startX;
      texts.forEach((t, i) => {
        const c = cols[i];
        const innerW = c.w - PAD_X * 2;
        const natural = doc.heightOfString(t, { width: innerW });
        const opts = { width: innerW, align: c.align || 'left' };
        if (natural > cap + 0.5) { opts.height = cap; opts.ellipsis = true; }
        doc.text(t, x + PAD_X, y + PAD_Y, opts);
        x += c.w;
      });
      drawColumnLines(y, h, '#c9d2e3');
      doc.y = y + h;
    });
  }

  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    drawCirlFooter(doc, i - range.start + 1, range.count);
  }
  doc.end();
}

/**
 * Streams the official CSPC-F-CIRL-04 "Documents Request Form" as a portrait
 * PDF, mirroring views/print/document_request_print.ejs field-for-field so
 * the browser print view and the downloaded PDF never drift apart.
 */
async function renderDocumentRequestPdf(res, r) {
  const filename = `Document_Request_${r.id}`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.pdf"`);

  const doc = new PDFDocument({ margin: 40, size: 'A4' });
  doc.on('error', (err) => {
    console.error('❌ Document Request PDF generation error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Unable to generate the PDF right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  });
  res.on('error', (err) => console.error('❌ Document Request PDF response stream error:', err));
  doc.pipe(res);

  const { dateTimeStr, documentItems, fmtDate, isFulfilled, approverName, approvedDateStr, approverSignature } = await drFormFields(r);
  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const contentWidth = right - left;
  const cspcLogoPath2 = path.join(__dirname, 'public', 'images', 'cspc.PNG');

  // ── Full CSPC Letterhead ──
  const DR_LOGO_SIZE = 50;
  let headerTop = doc.y;
  // Left: CSPC logo only
  try { doc.image(cspcLogoPath2, left, headerTop, { width: DR_LOGO_SIZE, height: DR_LOGO_SIZE }); } catch (e) { /* optional */ }
  // Right: PQA, TUV, QS accreditation logos
  const drRightLogoSize = 30;
  const drRightLogoX = right - (drRightLogoSize * 3 + 8);
  try { doc.image(pqaLogoPath2, drRightLogoX, headerTop + 10, { width: drRightLogoSize, height: drRightLogoSize }); } catch (e) { /* optional */ }
  try { doc.image(tuvLogoPath2, drRightLogoX + drRightLogoSize + 4, headerTop + 10, { width: drRightLogoSize, height: drRightLogoSize }); } catch (e) { /* optional */ }
  try { doc.image(qsLogoPath2, drRightLogoX + (drRightLogoSize + 4) * 2, headerTop + 10, { width: drRightLogoSize, height: drRightLogoSize }); } catch (e) { /* optional */ }
  doc.font('Helvetica-Bold').fontSize(8).fillColor('#0a58ca').text('CSPC-F-CIRL-04', right - 100, headerTop, { width: 100, align: 'right' });
  // Center text block
  const drCenterX = left + DR_LOGO_SIZE + 8;
  const drCenterW = drRightLogoX - drCenterX - 8;
  doc.font('Helvetica-Bold').fontSize(12).fillColor('#000')
    .text('CAMARINES SUR POLYTECHNIC COLLEGES', drCenterX, headerTop, { width: drCenterW, align: 'center' });
  doc.font('Helvetica').fontSize(8.5)
    .text('Nabua, Camarines Sur', drCenterX, doc.y, { width: drCenterW, align: 'center' });
  doc.font('Helvetica').fontSize(8)
    .text('Telephone No. (054) 288-4421 to 23 local 206', drCenterX, doc.y, { width: drCenterW, align: 'center' });
  doc.font('Helvetica').fontSize(8).fillColor('#0a58ca')
    .text('cspcinternational@cspc.edu.ph', drCenterX, doc.y, { width: drCenterW, align: 'center' });
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#000')
    .text('CENTER FOR INTERNATIONAL RELATIONS AND LINKAGES', drCenterX, doc.y, { width: drCenterW, align: 'center' });
  doc.fillColor('#000');

  doc.y = Math.max(doc.y, headerTop + DR_LOGO_SIZE) + 8;
  doc.moveTo(left, doc.y).lineTo(right, doc.y).lineWidth(2.5).strokeColor('#0a58ca').stroke();
  doc.lineWidth(1).strokeColor('#000');
  doc.moveDown(0.6);

  doc.font('Helvetica-Bold').fontSize(13).text('DOCUMENTS REQUEST FORM', left, doc.y, { width: contentWidth, align: 'center' });
  doc.moveDown(0.8);

  // ── Form table ──
  const labelW = 190;
  const valueW = contentWidth - labelW;
  let y = doc.y;

  function row(label, renderValue, height) {
    const rowTop = y;
    doc.rect(left, rowTop, labelW, height).stroke();
    doc.rect(left + labelW, rowTop, valueW, height).stroke();
    doc.font('Helvetica-Bold').fontSize(9.5).text(label, left + 6, rowTop + 6, { width: labelW - 12 });
    doc.font('Helvetica').fontSize(9.5);
    renderValue(left + labelW + 8, rowTop + 6, valueW - 16);
    y = rowTop + height;
  }

  // A plain-text row grows with its value (never shorter than `minHeight`, the
  // height the form has always used). Fixed-height boxes let a long institution
  // name, purpose or e-mail wrap past the bottom border and print over the next
  // row — the same measured-height approach the document list row below uses.
  const textRow = (label, value, minHeight) => {
    const v = String(value == null || value === '' ? '—' : value);
    doc.font('Helvetica').fontSize(9.5);
    const height = Math.max(minHeight, doc.heightOfString(v, { width: valueW - 16 }) + 12);
    row(label, (x, top, w) => doc.text(v, x, top, { width: w }), height);
  };

  textRow('Name of Requestor', r.requestedBy, 26);
  textRow('Office / College / Institution', r.institution, 26);
  textRow('Date / Time Submitted', dateTimeStr, 26);
  textRow('Contact No.', r.contactNumber, 26);

  // Document list can hold any number of free-form entries, some quite long,
  // so its row height (and each line's vertical position) is measured with
  // doc.heightOfString rather than assumed — a fixed-height row would let
  // wrapped/long items overlap the next row.
  doc.font('Helvetica').fontSize(9.5);
  const docItemLabels = documentItems.length > 1
    ? documentItems.map((item, i) => `${i + 1}. ${item}`)
    : [documentItems[0] || '—'];
  let docItemsHeight = 12;
  docItemLabels.forEach(label => { docItemsHeight += doc.heightOfString(label, { width: valueW - 16 }) + 3; });
  docItemsHeight = Math.max(40, docItemsHeight);
  row('Document/s to be Requested', (x, top, w) => {
    let cy = top;
    docItemLabels.forEach(label => {
      doc.text(label, x, cy, { width: w });
      cy += doc.heightOfString(label, { width: w }) + 3;
    });
  }, docItemsHeight);

  textRow('Purpose', r.notes, 48);
  row('Document Form', (x, top) => {
    const printedChecked = r.documentForm === 'Printed Copy';
    const digitalChecked = r.documentForm === 'Digital Copy';
    doc.rect(x, top + 1, 10, 10).stroke();
    if (printedChecked) doc.fontSize(8).text('X', x + 1.5, top + 1.5);
    doc.fontSize(9.5).text('Printed Copy', x + 16, top);
    const digitalX = x + 130;
    doc.rect(digitalX, top + 1, 10, 10).stroke();
    if (digitalChecked) doc.fontSize(8).text('X', digitalX + 1.5, top + 1.5);
    doc.fontSize(9.5).text('Digital Copy', digitalX + 16, top);
  }, 26);
  textRow('Email Address', r.requestedByEmail, 26);

  doc.y = y + 30;

  // ── Signature block ── Approved By is the fixed CIRL Head signatory
  // (never the processing Staff/Administrator); Released By/Received By are
  // populated dynamically from the actual fulfillment (see the PATCH
  // handler above) and only appear once the request is truly Fulfilled.
  const colW = contentWidth / 3;
  const sigCols = [
    { label: 'Approved By:', name: approverName, date: approvedDateStr },
    { label: 'Released By:', name: r.releasedBy, date: fmtDate(r.releasedAt) },
    { label: 'Received By:', name: r.receivedBy, date: fmtDate(r.receivedAt) }
  ];
  // Layout per column (mirrors the browser print view): label, the signatory's
  // NAME sitting above the signature line, then the DATE under the line — all
  // three columns use the exact same name/line/date positions, whether or not
  // that column has a signature image. The signature (Approved By, Completed
  // only) is drawn with absolute coordinates derived from the fixed nameY, so
  // adding or removing it never shifts the name, line, or date of ANY column.
  const sigTop = doc.y;
  const sigW = colW - 20;
  const sigLineY = sigTop + 50;
  const dateY = sigTop + 58;
  sigCols.forEach((col, i) => {
    const x = left + i * colW;
    doc.font('Helvetica').fontSize(9).text(col.label, x, sigTop, { width: sigW });

    let name = col.name || ' ';
    let nameSize = 10;
    doc.font('Helvetica-Bold');
    while (nameSize > 7 && doc.fontSize(nameSize).widthOfString(name) > sigW) nameSize -= 0.5;
    doc.fontSize(nameSize);
    while (name.length > 1 && doc.widthOfString(name) > sigW) name = name.slice(0, -2) + '…';
    const nameY = sigTop + 34 + (10 - nameSize);

    // The Head's actual e-signature (2026-11) only ever applies to the Approved By column, and only once
    // drFormFields has already confirmed the request is Completed and its snapshot exists in MongoDB
    // (see services/signatureService.js). Positioned entirely from nameY, with its bottom edge
    // overlapping the top of the name slightly, like a real signature sitting just above its printed
    // caption. PDFKit's .image() accepts a Buffer directly — no temp file needed.
    if (i === 0 && approverSignature) {
      try {
        const imgH = 45; // 40-50px tall per spec; width follows the image's own aspect ratio (fit)
        doc.image(approverSignature.buffer, x, nameY - imgH + 6, { fit: [sigW, imgH], align: 'center', valign: 'bottom' });
      } catch (e) {
        // Corrupt/unreadable image data — print the form with no signature rather than fail the whole PDF.
        console.error('❌ Document Request PDF signature image error:', e);
      }
    }

    doc.font('Helvetica-Bold').fontSize(nameSize).text(name, x, nameY, { width: sigW, align: 'center', lineBreak: false });
    doc.moveTo(x, sigLineY).lineTo(x + sigW, sigLineY).stroke();
    doc.font('Helvetica').fontSize(8).text('DATE: ' + (col.date || ''), x, dateY, { width: sigW, align: 'center' });
  });

  // ── Footer ──
  const footerY = doc.page.height - doc.page.margins.bottom - 30;
  doc.moveTo(left, footerY).lineTo(right, footerY).lineWidth(2).strokeColor('#0a58ca').stroke();
  doc.lineWidth(1).strokeColor('#000');
  doc.font('Helvetica').fontSize(8).fillColor('#000')
    .text('Effectivity Date: February 2023', left, footerY + 6, { width: contentWidth / 3 })
    .text('Rev. 1', left + contentWidth / 3, footerY + 6, { width: contentWidth / 3, align: 'center' })
    .text('Page 1 of 1', left + (2 * contentWidth) / 3, footerY + 6, { width: contentWidth / 3, align: 'right' });

  doc.end();
}

const PARTNERSHIP_COLUMNS = [
  { key: 'inst', label: 'Institution', width: 150 },
  { key: 'country', label: 'Country', width: 85 },
  { key: 'type', label: 'Type', width: 40 },
  { key: 'cat', label: 'Category', width: 75 },
  { key: 'unit', label: 'Unit', width: 45 },
  { key: 'start', label: 'Start', width: 70 },
  { key: 'end', label: 'End', width: 70 },
  { key: 'status', label: 'Status', width: 80 }
];

// Columns actually printed in the official-style report — Category is dropped
// here because records are already grouped by Category (see groupPartnershipDocs
// below), so repeating it in every row would be redundant.
// Primary Custom Report PDF/Excel template — column structure mirrors the
// official CIRL "List of Active International Partners" reference document
// (No. | Name of Schools | Address/Country | Date of Signing | Date of
// Expiration) exactly; only the structure is templated — every value below
// is read live from the partnerships collection, nothing is hardcoded.
// Report PDF summary line — "Total · Active · Expiring Soon · Expired · Inactive" — with each status's count in its
// own color (green Active, orange Expiring Soon, red Expired, grey Inactive; shared statusColors mapping), centered.
function drawStatusSummaryLine(doc, s, left, width) {
  const parts = [
    ['Total: ' + s.totalCount, '#444444'],
    ['Active: ' + s.activeCount, statusColors.hex('Active')],
    ['Expiring Soon: ' + s.expiringSoonCount, statusColors.hex('Expiring Soon')],
    ['Expired: ' + s.expiredCount, statusColors.hex('Expired')],
    ['Inactive: ' + s.inactiveCount, statusColors.hex('Inactive')]
  ];
  const sep = '   ·   ';
  doc.font('Helvetica-Bold').fontSize(8.5);
  const total = parts.reduce((w, [t], i) => w + doc.widthOfString(t) + (i ? doc.widthOfString(sep) : 0), 0);
  let x = left + Math.max(0, (width - total) / 2);
  const y = doc.y;
  parts.forEach(([t, color], i) => {
    if (i) { doc.fillColor('#999999').text(sep, x, y, { lineBreak: false }); x += doc.widthOfString(sep); }
    doc.fillColor(color).text(t, x, y, { lineBreak: false });
    x += doc.widthOfString(t);
  });
  doc.fillColor('#000');
  doc.x = left;
  doc.y = y + doc.currentLineHeight(true);
}

const PARTNERSHIP_REPORT_COLUMNS = [
  { key: 'inst', label: 'Name of Schools/Institutions', width: 180 },
  { key: 'country', label: 'Address/Country', width: 170 },
  { key: 'start', label: 'Date of Signing', width: 70 },
  { key: 'end', label: 'Date of Expiration', width: 75 }
];
const PARTNERSHIP_REPORT_NO_COL_WIDTH = 28;

/**
 * Groups partnership docs by Category (International/Local/etc.) for the
 * report's section headers — but only when the export actually spans more
 * than one category. A `cat` filter already narrows the export to a single
 * category, so grouping in that case would just produce one redundant
 * section header; skip it and print a flat list instead.
 */
function groupPartnershipDocs(docs) {
  const cats = [...new Set(docs.map(d => d.cat || 'Uncategorized'))];
  if (cats.length <= 1) return [{ label: null, docs }];
  const order = ['International', 'Local'];
  cats.sort((a, b) => {
    const ai = order.indexOf(a), bi = order.indexOf(b);
    if (ai === -1 && bi === -1) return a.localeCompare(b);
    if (ai === -1) return 1;
    if (bi === -1) return -1;
    return ai - bi;
  });
  return cats.map(cat => ({ label: cat, docs: docs.filter(d => (d.cat || 'Uncategorized') === cat) }));
}

/**
 * Renders the official-style "Partnership Registry Report" PDF: CIRL
 * letterhead, report period/generation meta, a summary strip, records grouped
 * by Category with shaded group headers and alternating row bands, repeating
 * column headers across pages (buffered so "Page X of Y" can be written once
 * the true page count is known), and a Prepared/Reviewed/Approved By
 * signature block after the last row.
 */
// Shared by renderPartnershipReportPdf and renderMultiComparisonReportPdf — both consume the exact same
// `filters` shape computeCustomReportData() already returns (reportType/category/dateFrom/dateTo/unit/
// agreementType/country/status/compareBy/groupBy), so this builds the one line of PDF filter context both
// need from a single implementation rather than two near-duplicates.
function buildPartnershipFilterSummary(filters) {
  if (!filters) return null;
  const parts = [];
  if (filters.category && filters.category !== 'All') parts.push(`Category: ${filters.category}`);
  if (filters.unit && filters.unit !== 'All') parts.push(`Unit: ${filters.unit}`);
  if (filters.agreementType && filters.agreementType !== 'All') parts.push(`Agreement Type: ${filters.agreementType}`);
  if (filters.country && filters.country !== 'All') parts.push(`Country: ${filters.country}`);
  if (filters.status && filters.status !== 'All') parts.push(`Status: ${filters.status}`);
  if (filters.yearSigned) parts.push(`Year Signed: ${filters.yearSigned}`);
  if (filters.yearExpiry) parts.push(`Year of Expiry: ${filters.yearExpiry}`);
  if (filters.groupBy && filters.groupBy !== 'None') parts.push(`Grouped by: ${filters.groupBy}`);
  return parts.length ? `Filters: ${parts.join('  ·  ')}` : 'Filters: None — all records';
}

function renderPartnershipReportPdf(res, { title, docs, periodLabel, generatedBy, customReportData, showFilters = false }) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFilename(title)}.pdf"`);

  const doc = new PDFDocument({ margins: { top: 36, left: 36, right: 36, bottom: CIRL_PDF_FOOTER_SPACE }, size: 'A4', bufferPages: true });
  doc.on('error', (err) => {
    console.error('❌ Partnership report PDF generation error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Unable to generate the PDF right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  });
  res.on('error', (err) => console.error('❌ Partnership report PDF response stream error:', err));
  doc.pipe(res);

  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const contentWidth = right - left;
  const now = new Date();
  const generatedStr = now.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

  // Logo paths for the full letterhead
  const cspcLogoPath = path.join(__dirname, 'public', 'images', 'cspc.PNG');
  const pqaLogoPath = path.join(__dirname, 'public', 'images', 'PQA.JPG');
  const tuvLogoPath = path.join(__dirname, 'public', 'images', 'TUV.png');
  const qsLogoPath = path.join(__dirname, 'public', 'images', 'QS.png');

  function drawLetterhead() {
    const top = doc.page.margins.top;
    doc.y = top;
    startCirlLetterhead(doc);

    doc.font('Helvetica-Bold').fontSize(15).text(title.toUpperCase(), left, doc.y, { width: contentWidth, align: 'center' });
    doc.moveDown(0.4);

    doc.font('Helvetica').fontSize(9).fillColor('#444')
      .text(periodLabel, left, doc.y, { width: contentWidth, align: 'center' })
      .text(`Generated ${generatedStr} by ${generatedBy}`, left, doc.y, { width: contentWidth, align: 'center' });
    // Makes explicit whether this is every record or a filtered subset — dateFrom/dateTo are deliberately
    // excluded here (already shown above via periodLabel; repeating them would just be noise), and only
    // filters actually narrowing the result (not left at their "All"/"None" default) are listed, so an
    // unfiltered report shows a clean "All records" line instead of a wall of "All, All, All...".
    // "Filters: ..." line — shown only for Custom Report Builder exports (fixed report cards omit it).
    if (showFilters) {
      const filterLine = buildPartnershipFilterSummary(customReportData && customReportData.filters);
      if (filterLine) {
        doc.font('Helvetica-Oblique').fontSize(8).fillColor('#666')
          .text(filterLine, left, doc.y, { width: contentWidth, align: 'center' });
      }
    }
    doc.fillColor('#000');
    // Fixed gap before the table's column-header bar is drawn right after this function returns — see
    // pdfTableHelper.sectionGap's own comment for why this replaced `doc.moveDown(0.8)` (the reported
    // subtitle/table-header overlap).
    pdfTableHelper.sectionGap(doc);
  }

  // Vertical divider lines between the table's columns (No. + PARTNERSHIP_REPORT_COLUMNS), drawn for the
  // header bar and every row so each value clearly sits in its own column.
  const flatColWidths = [PARTNERSHIP_REPORT_NO_COL_WIDTH, ...PARTNERSHIP_REPORT_COLUMNS.map(c => c.width)];
  function drawColumnDividers(y, h, color) {
    let x = left;
    doc.save().lineWidth(0.5).strokeColor(color);
    flatColWidths.forEach((w, i) => {
      if (i > 0) doc.moveTo(x, y).lineTo(x, y + h).stroke();
      x += w;
    });
    doc.restore();
  }
  function drawColumnHeader() {
    const y = doc.y;
    const labels = ['No.', ...PARTNERSHIP_REPORT_COLUMNS.map(c => c.label)];
    doc.font('Helvetica-Bold').fontSize(8.5);
    // Header height fits the tallest wrapped label (e.g. "Date of Expiration" wraps to 2 lines) instead of
    // a fixed 18pt bar that clipped the second line.
    const labelHeights = labels.map((l, i) => doc.heightOfString(l, { width: flatColWidths[i] - 8 }));
    const hH = Math.max(18, Math.max(...labelHeights) + 10);
    doc.rect(left, y, contentWidth, hH).fillAndStroke('#0a58ca', '#0a58ca');
    doc.fillColor('#fff');
    let x = left;
    labels.forEach((label, i) => {
      doc.text(label, x + 4, y + (hH - labelHeights[i]) / 2, { width: flatColWidths[i] - 8 });
      x += flatColWidths[i];
    });
    drawColumnDividers(y, hH, '#5b8fe0');
    doc.fillColor('#000');
    doc.y = y + hH;
    doc.font('Helvetica').fontSize(8); // reset from the header's own Helvetica-Bold — this now also fires on
    // every page-break redraw (drawTable calls this same function), not just the first call, so a row's
    // measured height must never be taken with the header's bold/larger font still active.
  }

  function drawGroupHeader(label, count) {
    const y = doc.y;
    doc.rect(left, y, contentWidth, 16).fillAndStroke('#dbe6fb', '#c9d6ea');
    doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#0a3d91')
      .text(`${label} (${count})`, left + 6, y + 4, { width: contentWidth - 12 });
    doc.fillColor('#000');
    doc.font('Helvetica').fontSize(8); // reset so the rows below aren't drawn in the group header's bold font
    doc.y = y + 16;
  }

  function ensureSpace(neededHeight) {
    if (doc.y + neededHeight > doc.page.height - doc.page.margins.bottom) {
      doc.addPage();
      doc.y = doc.page.margins.top;
      drawColumnHeader();
    }
  }

  drawLetterhead();

  // Grouped reports (Group By / legacy "By [Dimension]" reportTypes, e.g. the
  // "Partnership by Country" fixed tile) render the SAME comparisonData
  // computed by computeCustomReportData — never a second, PDF-only
  // calculation — as a Group/Count/% table instead of the flat per-record
  // list below, exactly mirroring what Preview already shows for this same
  // report data.
  if (customReportData && customReportData.isComparison) {
    const rows = customReportData.comparisonData || [];
    const metrics = customReportData.metrics || [];
    const colWidth = contentWidth / metrics.length;

    function drawGroupedHeader() {
      const y = doc.y;
      doc.rect(left, y, contentWidth, 18).fillAndStroke('#0a58ca', '#0a58ca');
      doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#fff');
      metrics.forEach((label, i) => {
        const colX = left + i * colWidth + 4;
        // A small color swatch — not the column header's own text/background color — for any metric column
        // that is one of the four real statuses (Active/Expiring Soon/Expired/Inactive): the header bar's
        // existing blue background stays as-is (unchanged branding, and keeps the white label text readable),
        // the swatch is a quick visual key matching the same shared status-color mapping the on-screen
        // preview and the Multi-Configuration Comparison PDF's Status column both use. Non-status columns
        // (Total, %, or the compared dimension's own name e.g. a country) get no swatch — this is deliberately
        // NOT applied to "unrelated metrics merely because the report is a comparison".
        let textX = colX;
        if (statusColors.isKnownStatus(label)) {
          doc.rect(colX, y + 6, 6, 6).fill(statusColors.hex(label));
          doc.fillColor('#fff');
          textX = colX + 10;
        }
        doc.text(label, textX, y + 5, { width: colWidth - (textX - colX) - 4, lineBreak: false });
      });
      doc.fillColor('#000');
      doc.y = y + 18;
      doc.font('Helvetica').fontSize(8.5); // same font-reset reasoning as drawColumnHeader above — this also
      // now fires on every page-break redraw, not just the first call.
    }

    function ensureGroupedSpace(neededHeight) {
      if (doc.y + neededHeight > doc.page.height - doc.page.margins.bottom) {
        doc.addPage();
        doc.y = doc.page.margins.top;
        drawGroupedHeader();
      }
    }

    drawGroupedHeader();
    doc.font('Helvetica').fontSize(8.5);
    if (!rows.length) {
      ensureGroupedSpace(16);
      doc.font('Helvetica-Oblique').fillColor('#888')
        .text('No records found matching the selected filters.', left + 6, doc.y + 3, { width: contentWidth - 12 });
      doc.fillColor('#000');
      doc.y += 16;
    } else {
      pdfTableHelper.drawTable(doc, {
        columns: metrics.map(() => ({ width: colWidth })),
        rows,
        // `group` (the dimension value, e.g. a country name) can be an array for College/Unit's multi-unit
        // case — join for display, same as the original inline logic this replaces.
        cellValues: (row) => metrics.map((label) => (Array.isArray(row[label]) ? row[label].join(', ') : row[label])),
        left,
        pageTop: doc.page.margins.top,
        pageBottom: doc.page.height - doc.page.margins.bottom,
        drawHeader: drawGroupedHeader,
        rowStyle: (d, idx, x, y, w, h) => {
          if (idx % 2 === 1) d.rect(x, y, w, h).fillAndStroke('#f5f7fa', '#f5f7fa');
          d.strokeColor('#e3e6eb').rect(x, y, w, h).stroke();
          d.strokeColor('#000').fillColor('#000');
        }
      });
    }
    // Fixed gap before the summary line — same font-independent fix as the letterhead/table-header gap above.
    pdfTableHelper.sectionGap(doc);
    // Same summary object the flat path (and the Excel export) already use — this used to show only the
    // raw total, with no status breakdown, even though computeCustomReportData already computes one.
    if (customReportData.summary) {
      const s = customReportData.summary;
      drawStatusSummaryLine(doc, s, left, contentWidth);
    } else {
      doc.font('Helvetica').fontSize(8.5).fillColor('#444')
        .text(`Total Partnerships in Report: ${customReportData.totalRecords}`, left, doc.y, { width: contentWidth, align: 'center' });
    }
    doc.fillColor('#000');

    ensureGroupedSpace(90);
    doc.moveDown(1.2);
    const sigColW2 = contentWidth / 2;
    const sigTop2 = doc.y;
    [
      { label: 'Prepared by:', name: generatedBy },
      { label: 'Noted by:', name: '' }
    ].forEach((col, i) => {
      const x = left + i * sigColW2;
      doc.font('Helvetica').fontSize(8.5).fillColor('#000').text(col.label, x, sigTop2, { width: sigColW2 - 20 });
      doc.font('Helvetica-Bold').fontSize(10).text(col.name || ' ', x, sigTop2 + 32, { width: sigColW2 - 20, align: 'center' });
      doc.moveTo(x, sigTop2 + 48).lineTo(x + sigColW2 - 20, sigTop2 + 48).stroke();
      doc.font('Helvetica').fontSize(7.5).fillColor('#666')
        .text('Name / Signature over Printed Name', x, sigTop2 + 51, { width: sigColW2 - 20, align: 'center' });
    });
    doc.fillColor('#000');

    const range2 = doc.bufferedPageRange();
    const savedBM2 = doc.page.margins.bottom;
    for (let i = range2.start; i < range2.start + range2.count; i++) {
      doc.switchToPage(i);
      drawCirlFooter(doc, i - range2.start + 1, range2.count);
      doc.page.margins.bottom = savedBM2;
    }
    doc.end();
    return;
  }

  const groups = groupPartnershipDocs(docs);
  drawColumnHeader();

  doc.font('Helvetica').fontSize(8);
  const flatColumns = [{ width: PARTNERSHIP_REPORT_NO_COL_WIDTH }, ...PARTNERSHIP_REPORT_COLUMNS.map(c => ({ width: c.width }))];
  let rowIndex = 0;
  groups.forEach(group => {
    if (group.label) {
      ensureSpace(16 + 16);
      drawGroupHeader(group.label, group.docs.length);
    }
    if (!group.docs.length) {
      ensureSpace(16);
      doc.font('Helvetica-Oblique').fontSize(8).fillColor('#888')
        .text('No records in this category.', left + 6, doc.y + 3, { width: contentWidth - 12 });
      doc.fillColor('#000').font('Helvetica').fontSize(8);
      doc.y += 16;
      return;
    }
    // Row numbering and zebra-striping continue across group boundaries (never reset to 1/even at the start
    // of a new category) — groupStartIndex is captured once per group so both stay correct without the
    // timing hazard of incrementing a shared counter from inside a callback the helper also calls per-row.
    const groupStartIndex = rowIndex;
    pdfTableHelper.drawTable(doc, {
      columns: flatColumns,
      rows: group.docs,
      cellValues: (p, localIdx) => [
        String(groupStartIndex + localIdx + 1),
        ...PARTNERSHIP_REPORT_COLUMNS.map((col) => p[col.key])
      ],
      left,
      pageTop: doc.page.margins.top,
      pageBottom: doc.page.height - doc.page.margins.bottom,
      drawHeader: drawColumnHeader,
      rowStyle: (d, localIdx, x, y, w, h) => {
        const globalIdx = groupStartIndex + localIdx;
        if (globalIdx % 2 === 1) d.rect(x, y, w, h).fillAndStroke('#f5f7fa', '#f5f7fa');
        d.lineWidth(0.5).strokeColor('#c9d2e3').rect(x, y, w, h).stroke();
        drawColumnDividers(y, h, '#c9d2e3');
        d.lineWidth(1).strokeColor('#000').fillColor('#000');
      }
    });
    rowIndex += group.docs.length;
  });

  // ── Summary — reuses computeCustomReportData's own summary object (the SAME counts Preview and the
  // Excel export already show; never a second, PDF-only calculation) so the three export formats can never
  // disagree with each other. Addresses "the flat (non-grouped) report currently shows no status breakdown
  // at all" — the grouped path already had a (now also expanded, see below) total line; this format had none.
  if (customReportData && customReportData.summary) {
    ensureSpace(20);
    // Fixed gap before the summary line — same font-independent fix as the letterhead/table-header gap above.
    pdfTableHelper.sectionGap(doc, 10);
    const s = customReportData.summary;
    drawStatusSummaryLine(doc, s, left, contentWidth);
    doc.fillColor('#000');
  }

  // ── Signature block — matches the reference document's two-column
  // "Prepared by / Noted by" footer. Prepared by is dynamically the
  // exporting Administrator; Noted by is left blank for a wet signature. ──
  ensureSpace(90);
  doc.moveDown(1.2);
  const sigColW = contentWidth / 2;
  const sigTop = doc.y;
  [
    { label: 'Prepared by:', name: generatedBy },
    { label: 'Noted by:', name: '' }
  ].forEach((col, i) => {
    const x = left + i * sigColW;
    doc.font('Helvetica').fontSize(8.5).fillColor('#000').text(col.label, x, sigTop, { width: sigColW - 20 });
    doc.font('Helvetica-Bold').fontSize(10).text(col.name || ' ', x, sigTop + 32, { width: sigColW - 20, align: 'center' });
    doc.moveTo(x, sigTop + 48).lineTo(x + sigColW - 20, sigTop + 48).stroke();
    doc.font('Helvetica').fontSize(7.5).fillColor('#666')
      .text('Name / Signature over Printed Name', x, sigTop + 51, { width: sigColW - 20, align: 'center' });
  });
  doc.fillColor('#000');

  // ── Page numbering — written after all content so the true total is known.
  // Writing below the printable area normally makes pdfkit auto-insert a new
  // page mid-write (caught live: it was silently doubling the page count) —
  // the standard workaround is to zero the bottom margin just for this write
  // so text() doesn't treat the footer position as an overflow. ──
  const range = doc.bufferedPageRange();
  const savedBottomMargin = doc.page.margins.bottom;
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    drawCirlFooter(doc, i - range.start + 1, range.count);
    doc.page.margins.bottom = savedBottomMargin;
  }

  doc.end();
}

/**
 * Custom Report & Comparison Data Engine (Administrator DSS Analytics)
 */
// Shared by the report/comparison engines below whenever a free-text filter
// (institution name) needs to become a safe, case-insensitive partial match
// instead of a literal regex injection.
function escapeRegexLiteral(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Country is a free-text field (unlike Region/Unit/Category/Agreement Type,
// which are fixed dropdowns already matching the DB's exact casing) — real
// data in this collection is entered with inconsistent casing, so a plain
// `filter.country = country` exact-string match silently returned zero
// results whenever the admin's typed casing didn't byte-for-byte match what
// was stored (e.g. "japan" vs "Japan"). This still requires the WHOLE field
// to match (unlike Institution's intentional partial search) — only the
// casing requirement is relaxed. Shared by both report engines so Country
// matching can never diverge between the Custom Report Builder and Compare.
function buildExactCaseInsensitiveMatch(value) {
  return { $regex: '^' + escapeRegexLiteral(value) + '$', $options: 'i' };
}

// The Report Builder's Report Type dropdown (e.g. "Active Partnerships")
// implies a status even though it is a separate control from the Status
// filter — used by BOTH computeCustomReportData (so Preview/PDF/Excel never
// silently include a status the Report Type didn't ask for) AND
// computeComparisonReport (so a comparison's "original report" — Group A —
// stays the exact same record set the admin was just looking at in Preview,
// rather than silently reverting to every status once Compare is opened).
const REPORT_TYPE_IMPLIED_STATUS = {
  'Active Partnerships': 'Active',
  'Active List': 'Active',
  'Inactive Partnerships': 'Inactive',
  'Expired Partnerships': 'Expired',
  'Expired List': 'Expired',
  'Expiring Soon': 'Expiring Soon'
};

// Report Types that already encode a specific partnership status in their name.
// When one of these is selected the implied status is AUTHORITATIVE — a
// client-supplied status filter (stale DOM value, bookmarked URL, or a
// manipulated query string) is ignored so it can never create a contradictory
// result (e.g. reportType=Active Partnerships & status=Expired returning
// zero records with a confusing "Active Partnerships" title).
// For Summary (and any other type not in this set) the explicit status filter
// is fully respected — the user controls which status subset to show.
const STATUS_TYPED_REPORT_TYPES = new Set(Object.keys(REPORT_TYPE_IMPLIED_STATUS));

async function computeCustomReportData(db, query, user) {
  const reportType = query.reportType || query.type || 'Summary';
  const cat = query.cat || '';
  const dateFrom = query.dateFrom || '';
  const dateTo = query.dateTo || '';
  const unit = query.unit || '';
  const agtype = query.agtype || query.typeFilter || query.type || '';
  const region = query.region || '';
  const statusFilter = query.status || '';
  const nature = query.nature || '';
  const country = query.country || '';
  const inst = query.inst || '';
  // Year Signed / Year of Expiry (2026-11-27) — sent by Monitoring's "Generate Report" so the report matches
  // its Yr Signed / Yr Expiry filters. Only a plain 4-digit year is accepted.
  const yearSigned = /^\d{4}$/.test(String(query.yearSigned || '')) ? Number(query.yearSigned) : null;
  const yearExpiry = /^\d{4}$/.test(String(query.yearExpiry || '')) ? Number(query.yearExpiry) : null;
  const compareByInput = query.compareBy || 'Country';
  // The Custom Report Builder's "Group By" dropdown (cr-groupby in
  // reports.ejs) — independent of `reportType`/`compareByInput` above, which
  // predate it and only ever drove the legacy, UI-unreachable "By Country"/
  // "Active vs Inactive"/etc. reportType values. `groupBy` lets any regular
  // report (e.g. "Active Partnerships", any status/date/unit filter) ALSO be
  // grouped by a dimension without hijacking the Report Type field to do it.
  const groupByInput = typeof query.groupBy === 'string' ? query.groupBy : '';
  const GROUPBY_FIELD_TO_LABEL = {
    country: 'Country', inst: 'Institution', unit: 'College / Unit', region: 'Region',
    type: 'Agreement Type', nature: 'Nature of Partnership', cat: 'Category'
  };

  // Build DB filter
  const filter = {};
  // typeof-guarded exactly like buildPartnershipFilter() elsewhere in this
  // file (2026-09-06 security hardening, Finding #5): Express's query
  // parser turns bracket-notation params like ?cat[$ne]=x into an object,
  // not a string — without this guard that object would be assigned
  // straight into the MongoDB filter as a live operator.
  if (typeof cat === 'string' && cat) filter.cat = cat;
  // `unit` can be stored as either a plain string (legacy records) or an
  // array of strings (multi-select Responsible Unit) — a plain equality
  // match here is intentional: MongoDB already treats `{unit: "CCS"}`
  // against an array field as "array contains CCS", so this one line is
  // backward-compatible with both shapes with no extra code.
  if (typeof unit === 'string' && unit) filter.unit = unit;
  if (agtype && ['MOA', 'MOU'].includes(agtype)) filter.type = agtype;
  if (typeof region === 'string' && region) filter.region = region;
  if (country) filter.country = buildExactCaseInsensitiveMatch(country);
  if (inst) filter.inst = { $regex: escapeRegexLiteral(inst), $options: 'i' };
  if (typeof nature === 'string' && nature) filter.nature = nature;

  let docs = await db.collection('partnerships').find(filter).sort({ id: 1 }).toArray();
  // Same year logic as the Monitoring table (stored startYear/endYear, else the year of start/end).
  const yearOf = (stored, date) => Number(stored) || (date ? new Date(date).getFullYear() : null);
  if (yearSigned) docs = docs.filter((d) => yearOf(d.startYear, d.start) === yearSigned);
  if (yearExpiry) docs = docs.filter((d) => yearOf(d.endYear, d.end) === yearExpiry);

  // Status resolution — two cases:
  // 1. Status-typed Report Type (Active Partnerships, Expired Partnerships, etc.):
  //    The implied status is AUTHORITATIVE. A client-supplied status value is
  //    ignored so a stale/manipulated filter cannot contradict the Report Type.
  // 2. Summary (or any non-status-typed type):
  //    The user's explicit Status filter is respected; no implied status exists.
  const effectiveStatusFilter = STATUS_TYPED_REPORT_TYPES.has(reportType)
    ? REPORT_TYPE_IMPLIED_STATUS[reportType]
    : (statusFilter || '');

  // Mid-Year/Yearly Output Report: strictly the CURRENT calendar year/half-
  // year, computed server-side from the server's own clock — a client-
  // supplied dateFrom/dateTo is intentionally ignored entirely for these two
  // report types (the Reports & Analytics tiles no longer send one at all;
  // see reports.ejs) so a manipulated query string can never smuggle in a
  // different year.
  let periodRangeLabel = null;
  if (reportType === 'Mid-Year' || reportType === 'Yearly') {
    const currentYear = new Date().getFullYear();
    const rangeStart = new Date(currentYear, 0, 1, 0, 0, 0);
    const rangeEnd = reportType === 'Mid-Year'
      ? new Date(currentYear, 5, 30, 23, 59, 59)
      : new Date(currentYear, 11, 31, 23, 59, 59);
    docs = filterByStartDateInRange(docs, rangeStart, rangeEnd);
    const fmt = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    periodRangeLabel = { dateFrom: fmt(rangeStart), dateTo: fmt(rangeEnd) };
  } else if (dateFrom || dateTo) {
    docs = filterByDateRange(docs, dateFrom, dateTo, { reportType, status: effectiveStatusFilter });
  }

  // Recompute & standardize status for each doc
  docs.forEach(p => {
    const calcStatus = computeStatusFromEnd(p.end);
    if (calcStatus) p.status = calcStatus;
    p.isRenewed = Boolean(p.isRenewed || p.renewed || (p.remarks && /renew/i.test(p.remarks)) || p.nature === 'Renewal');
  });

  // Apply Status filter if specified (explicitly, or implied by Report Type)
  if (effectiveStatusFilter) {
    docs = docs.filter(p => {
      if (effectiveStatusFilter === 'Active') return p.status === 'Active';
      if (effectiveStatusFilter === 'Expiring Soon') return p.status === 'Expiring Soon';
      if (effectiveStatusFilter === 'Expired') return p.status === 'Expired';
      if (effectiveStatusFilter === 'Inactive') return p.status === 'Expired' || p.status === 'Inactive' || p.status === 'Expiring Soon';
      return p.status === effectiveStatusFilter;
    });
  }

  // Determine comparison mode and compareBy key. `groupBy` (Custom Report
  // Builder's Group By dropdown) triggers the same grouped-table computation
  // as the legacy "By [Dimension]" reportType values, independent of
  // whichever reportType/status is actually selected.
  const isComparison = [
    'Active vs Inactive', 'Active vs Expired', 'Active vs Expiring Soon',
    'Renewed vs Non-Renewed', 'Custom Comparison', 'By Institution',
    'By College / Unit', 'By Country', 'By Region', 'By Agreement Type', 'By Nature of Partnership'
  ].includes(reportType) || !!GROUPBY_FIELD_TO_LABEL[groupByInput];

  let compareBy = compareByInput;
  if (reportType === 'By Institution') compareBy = 'Institution';
  else if (reportType === 'By College / Unit') compareBy = 'College / Unit';
  else if (reportType === 'By Country') compareBy = 'Country';
  else if (reportType === 'By Region') compareBy = 'Region';
  else if (reportType === 'By Agreement Type') compareBy = 'Agreement Type';
  else if (reportType === 'By Nature of Partnership') compareBy = 'Nature of Partnership';
  else if (GROUPBY_FIELD_TO_LABEL[groupByInput]) compareBy = GROUPBY_FIELD_TO_LABEL[groupByInput];

  // Determine metric groups for comparison
  let metricGroups = ['Active', 'Inactive'];
  if (reportType === 'Active vs Expired') metricGroups = ['Active', 'Expired'];
  else if (reportType === 'Active vs Expiring Soon') metricGroups = ['Active', 'Expiring Soon'];
  else if (reportType === 'Renewed vs Non-Renewed') metricGroups = ['Renewed', 'Non-Renewed'];
  else if (reportType === 'Custom Comparison') {
    let custom = query.customStatuses;
    if (typeof custom === 'string') custom = custom.split(',').map(s => s.trim()).filter(Boolean);
    if (Array.isArray(custom) && custom.length > 0) metricGroups = custom;
    else metricGroups = ['Active', 'Inactive', 'Expired'];
  }
  // The six "By [Dimension]" grouped reports below previously fell through to
  // the generic ['Active','Inactive'] default above. That default's
  // 'Inactive' matcher only counts status === 'Expired'/'Inactive', so an
  // "Expiring Soon" partnership was included in each group's Total but
  // matched neither metric column (Active + Inactive < Total). Giving these
  // report types their own explicit three-way breakdown makes
  // Active + Expiring Soon + Inactive reconcile to Total for every group,
  // without touching the shared default relied on by 'Active vs Inactive'.
  else if ([
    'By Institution', 'By College / Unit', 'By Country',
    'By Region', 'By Agreement Type', 'By Nature of Partnership'
  ].includes(reportType) || !!GROUPBY_FIELD_TO_LABEL[groupByInput]) {
    metricGroups = ['Active', 'Expiring Soon', 'Inactive'];
  }

  // College / Unit is the one dimension that can be an array (a partnership
  // may have multiple responsible units) — every other dimension is always a
  // plain string, so this returns an array only for that one key.
  // A malformed country value (e.g. whitespace-only, "   ") is truthy in JS
  // and would otherwise form its own confusing blank-looking group instead of
  // safely folding into "Unspecified" alongside a genuinely missing country —
  // trimming here never merges two differently-spelled real country names
  // (Philippines/philipines stay distinct, per the no-silent-normalization
  // requirement), it only catches pure whitespace.
  function normalizeCountryGroupVal(rawCountry) {
    const c = (typeof rawCountry === 'string' ? rawCountry : '').trim();
    return c || 'Unspecified';
  }
  function getGroupVal(p, key) {
    if (key === 'Country') return normalizeCountryGroupVal(p.country);
    if (key === 'Institution') return p.inst || 'Unspecified';
    if (key === 'College / Unit') {
      if (Array.isArray(p.unit)) return p.unit.length ? p.unit : 'Unspecified';
      return p.unit || 'Unspecified';
    }
    if (key === 'Region') return p.region || 'Unspecified';
    if (key === 'Agreement Type') return p.type || 'Unspecified';
    if (key === 'Nature of Partnership') {
      if (Array.isArray(p.nature)) return p.nature.length ? p.nature : 'Unspecified';
      return p.nature || 'Unspecified';
    }
    if (key === 'Category') return p.cat || 'Unspecified';
    if (key === 'Year') return p.startYear ? String(p.startYear) : (p.start ? String(new Date(p.start).getFullYear()) : 'Unspecified');
    return normalizeCountryGroupVal(p.country);
  }

  const groupsMap = {};
  docs.forEach(p => {
    const gVal = getGroupVal(p, compareBy);
    // A multi-unit partnership counts once toward EACH of its units' groups
    // (same semantics as the /stats byUnit breakdown above) rather than
    // forming one combined group keyed by the whole array.
    const gVals = Array.isArray(gVal) ? gVal : [gVal];
    gVals.forEach(v => {
      if (!groupsMap[v]) {
        // `group` is the canonical key existing tests/consumers already read
        // (res.body.comparisonData[i].group). `[compareBy]` is an alias to
        // the SAME value (e.g. row.Country === row.group when compareBy is
        // "Country") — every renderer that iterates the `metrics` array
        // (Preview's grouped table, the PDF/Excel grouped table) looks up
        // each column generically via row[metricName], and metrics[0] is
        // always compareBy itself; without this alias that first column
        // read row[compareBy], which never existed, and rendered blank.
        groupsMap[v] = { group: v, Total: 0 };
        groupsMap[v][compareBy] = v;
        metricGroups.forEach(m => groupsMap[v][m] = 0);
      }
      groupsMap[v].Total += 1;

      // DSS audit finding (2026-10-10): 'Inactive' must FOLD IN Expiring Soon
      // records only when nothing else is already tracking them separately —
      // otherwise they'd be counted in both columns (the six "By [Dimension]"
      // types above, and the 'Custom Comparison' default, each already give
      // Expiring Soon/Expired their own column). The only metricGroups shape
      // where Expiring Soon has nowhere else to go is the plain two-column
      // ['Active', 'Inactive'] default used by reportType 'Active vs
      // Inactive' — without folding it in there, a group's Active + Inactive
      // silently summed to less than Total whenever it contained an Expiring
      // Soon record, AND it disagreed with the dedicated Comparison feature's
      // own 'Active vs Inactive', which already treats Expiring Soon as
      // Inactive (computeComparisonReport's matchStatus, same file).
      const inactiveHasNoOtherBucket = !metricGroups.includes('Expiring Soon') && !metricGroups.includes('Expired');
      metricGroups.forEach(m => {
        let match = false;
        if (m === 'Active') match = (p.status === 'Active');
        else if (m === 'Inactive') match = (p.status === 'Expired' || p.status === 'Inactive' || (inactiveHasNoOtherBucket && p.status === 'Expiring Soon'));
        else if (m === 'Expired') match = (p.status === 'Expired');
        else if (m === 'Expiring Soon') match = (p.status === 'Expiring Soon');
        else if (m === 'Renewed') match = p.isRenewed;
        else if (m === 'Non-Renewed') match = !p.isRenewed;
        else match = (p.status === m);
        if (match) groupsMap[v][m] += 1;
      });
    });
  });

  const comparisonData = Object.values(groupsMap).sort((a, b) => b.Total - a.Total);
  const primaryMetric = metricGroups[0];
  // `${primaryMetric} %` (e.g. "Active %") is a PER-GROUP status ratio —
  // what fraction of THIS group's own records are Active — and predates this
  // change. `% of Total` is a different, additive metric: this group's share
  // of every record in the whole filtered report dataset (docs.length), the
  // actual "Country Percentage = country count / total partnerships in the
  // report" the Reports & Analytics Country distribution feature needs.
  // Computed from `docs.length` (the exact same filtered population Preview/
  // PDF/Excel all already share via this one function), so it always reflects
  // the report's active filters, and every row's percentage sums to ~100%.
  comparisonData.forEach(row => {
    const cnt = row[primaryMetric] || 0;
    const pct = row.Total > 0 ? ((cnt / row.Total) * 100).toFixed(1) : '0.0';
    row[`${primaryMetric} %`] = `${pct}%`;
    const distPct = docs.length > 0 ? ((row.Total / docs.length) * 100).toFixed(1) : '0.0';
    row['% of Total'] = `${distPct}%`;
  });

  const totalActive = docs.filter(p => p.status === 'Active').length;
  const totalExpiring = docs.filter(p => p.status === 'Expiring Soon').length;
  const totalExpired = docs.filter(p => p.status === 'Expired').length;
  const totalInactive = docs.filter(p => p.status === 'Expired' || p.status === 'Inactive').length;

  const now = new Date();
  const generatedDate = now.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const title = query.title || `${reportType} Report`;

  // Single authoritative period label — reused as-is by both the PDF and
  // Excel export routes below instead of each recomputing it from raw
  // req.query (which would go stale for Mid-Year/Yearly now that those two
  // report types no longer receive a dateFrom/dateTo query param at all).
  const periodLabel = periodRangeLabel
    ? `Report Period: ${periodRangeLabel.dateFrom} to ${periodRangeLabel.dateTo}`
    : (dateFrom || dateTo)
      ? `Report Period: ${dateFrom || 'earliest'} to ${dateTo || 'present'}`
      : 'Report Period: All Records';

  return {
    title,
    generatedDate,
    generatedBy: (user && user.name) || 'Administrator',
    periodLabel,
    totalRecords: docs.length,
    isComparison,
    compareBy,
    metricGroups,
    primaryMetric,
    metrics: [compareBy, ...metricGroups, 'Total', `${primaryMetric} %`, '% of Total'],
    groupBy: groupByInput || null,
    comparisonData,
    summary: {
      activeCount: totalActive,
      expiringSoonCount: totalExpiring,
      expiredCount: totalExpired,
      inactiveCount: totalInactive,
      totalCount: docs.length
    },
    // Region, Nature of Partnership and Institution are deliberately omitted
    // here — they are not fields the Custom Report Builder exposes, so
    // surfacing them in this report's own metadata (Preview badges / Excel
    // "Applied Filters" sheet) would only ever show a permanent, meaningless
    // "All". College/Unit WAS omitted for the same reason but the Builder
    // re-gained a real College/Unit filter (2026-09-04), so it is echoed
    // again here. The underlying MongoDB filter capability for
    // unit/region/nature/inst above is untouched and still used when those
    // query params are supplied directly (e.g. by the Compare workflow's
    // separate engine).
    filters: {
      reportType,
      category: cat || 'All',
      dateFrom: (periodRangeLabel && periodRangeLabel.dateFrom) || dateFrom || 'Earliest',
      dateTo: (periodRangeLabel && periodRangeLabel.dateTo) || dateTo || 'Present',
      unit: unit || 'All',
      agreementType: agtype || 'All',
      country: country || 'All',
      status: effectiveStatusFilter || 'All',
      ...(yearSigned ? { yearSigned } : {}),
      ...(yearExpiry ? { yearExpiry } : {}),
      compareBy,
      groupBy: GROUPBY_FIELD_TO_LABEL[groupByInput] || 'None'
    },
    records: docs
  };
}

// ── Custom Report Preview API (Administrator-only) ──────────────────────────
app.get('/api/reports/custom/preview', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const result = await computeCustomReportData(db, req.query, req.session.user);
    await logActivity(db, req.session.user, 'VIEW', `Generated Custom Report preview: ${result.title}`, { category: 'Report', status: 'success' });
    res.json(result);
  } catch (err) {
    console.error('❌ Custom Report Preview error:', err);
    res.status(500).json({ error: 'Unable to generate the report preview right now. Please try again.' });
  }
});

app.get('/api/reports/partnerships/pdf', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const reportData = await computeCustomReportData(db, req.query, req.session.user);
    await logActivity(db, req.session.user, 'VIEW', `Exported Custom Report PDF: ${reportData.title}`, { category: 'Report', status: 'success' });

    renderPartnershipReportPdf(res, {
      title: reportData.title,
      docs: reportData.records,
      periodLabel: reportData.periodLabel,
      generatedBy: reportData.generatedBy,
      customReportData: reportData,
      // Only the Custom Report Builder export prints the "Filters: ..." line; the fixed report cards don't.
      showFilters: req.query.source === 'builder'
    });
  } catch (err) {
    console.error('❌ Partnerships PDF export error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Unable to generate the PDF export right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  }
});

// Full-detail column set — used by the dedicated Comparison Excel export's
// per-group record sheets, where the extra attributes help cross-reference
// records between Group A and Group B.
const PARTNERSHIP_FULL_EXCEL_COLUMNS = [
  { header: 'Institution', key: 'inst', width: 32 },
  { header: 'Country', key: 'country', width: 18 },
  { header: 'Region', key: 'region', width: 14 },
  { header: 'Type', key: 'type', width: 8 },
  { header: 'Nature', key: 'nature', width: 18 },
  { header: 'Category', key: 'cat', width: 14 },
  { header: 'Unit', key: 'unit', width: 10 },
  { header: 'Coordinator', key: 'coordinator', width: 20 },
  { header: 'Start Date', key: 'start', width: 14 },
  { header: 'End Date', key: 'end', width: 14 },
  { header: 'Status', key: 'status', width: 16 },
  { header: 'Remarks', key: 'remarks', width: 30 }
];

// Primary Custom Report Excel template — mirrors the official CIRL "List of
// Active International Partners" reference document's column structure
// exactly (No. | Name of Schools | Address/Country | Date of Signing |
// Date of Expiration). "No." is a printed row index, not a stored field.
const INSTITUTIONAL_LIST_EXCEL_COLUMNS = [
  { header: 'No.', key: 'no', width: 6 },
  { header: 'Name of Schools/Institutions', key: 'inst', width: 38 },
  { header: 'Address/Country', key: 'country', width: 30 },
  { header: 'Date of Signing', key: 'start', width: 16 },
  { header: 'Date of Expiration', key: 'end', width: 18 }
];

function excelColLetter(index) {
  let n = index, s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

const THIN_BORDER = { style: 'thin', color: { argb: 'FFB7C0CC' } };
const CELL_BORDERS = { top: THIN_BORDER, left: THIN_BORDER, bottom: THIN_BORDER, right: THIN_BORDER };

function buildPartnershipExcel({ title, docs, periodLabel, generatedBy, customReportData }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'CIPRMS';
  workbook.created = new Date();

  // Sheet 1: Report Summary & Records
  const sheet1 = workbook.addWorksheet('Report Summary', {
    pageSetup: { orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0, margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 } }
  });

  // Grouped reports (Custom Report Builder's Group By, or a legacy "By
  // [Dimension]" reportType, e.g. the "Partnership by Country" fixed tile)
  // get a Group/Count/% table instead of the flat institutional-list table —
  // computed up front so the letterhead's merged banner width matches
  // whichever column count this export actually uses.
  const isGrouped = !!(customReportData && customReportData.isComparison);
  const metrics = isGrouped ? (customReportData.metrics || []) : [];
  const groupedRows = isGrouped ? (customReportData.comparisonData || []) : [];
  const colCount = isGrouped ? Math.max(metrics.length, 1) : INSTITUTIONAL_LIST_EXCEL_COLUMNS.length;
  const effectiveColCount = colCount;
  const lastCol = excelColLetter(colCount);
  sheet1.columns = isGrouped
    ? metrics.map((m, i) => ({ key: 'm' + i, width: 20 }))
    : INSTITUTIONAL_LIST_EXCEL_COLUMNS.map(c => ({ key: c.key, width: c.width }));

  function mergedRow(sheet, text, { bold = false, size = 11, color = 'FF000000', height = 18, align = 'center', endCol = lastCol } = {}) {
    const row = sheet.addRow([]);
    row.height = height;
    sheet.mergeCells(`A${row.number}:${endCol}${row.number}`);
    const cell = row.getCell(1);
    cell.value = text;
    cell.font = { bold, size, color: { argb: color } };
    cell.alignment = { horizontal: align, vertical: 'middle' };
    return row;
  }

  mergedRow(sheet1, 'Republic of the Philippines', { size: 9, color: 'FF444444' });
  mergedRow(sheet1, 'CAMARINES SUR POLYTECHNIC COLLEGES', { bold: true, size: 13 });
  mergedRow(sheet1, 'Nabua, Camarines Sur', { size: 9, color: 'FF444444' });
  mergedRow(sheet1, 'Telephone No. (054) 288-4421 to 23 local 206  |  cspcinternational@cspc.edu.ph', { size: 9, color: 'FF444444' });
  mergedRow(sheet1, 'CENTER FOR INTERNATIONAL RELATIONS AND LINKAGES', { bold: true, size: 11, color: 'FF0A3D91' });
  mergedRow(sheet1, title.toUpperCase(), { bold: true, size: 14, color: 'FF0A58CA', height: 22 });
  mergedRow(sheet1, periodLabel, { size: 9.5, color: 'FF444444' });
  const generatedRow = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  mergedRow(sheet1, `Generated ${generatedRow} by ${generatedBy}`, { size: 9.5, color: 'FF444444' });
  sheet1.addRow([]);

  if (customReportData && customReportData.summary) {
    const s = customReportData.summary;
    const sumRow = sheet1.addRow([
      `Total Records: ${s.totalCount}`,
      `Active: ${s.activeCount}`,
      `Inactive: ${s.inactiveCount}`,
      `Expiring Soon: ${s.expiringSoonCount}`,
      `Expired: ${s.expiredCount}`
    ]);
    sumRow.height = 18;
    sumRow.eachCell(c => {
      c.font = { bold: true, size: 9.5, color: { argb: 'FF0A3D91' } };
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDBE6FB' } };
      c.border = CELL_BORDERS;
      c.alignment = { horizontal: 'center', vertical: 'middle' };
    });
    sheet1.addRow([]);
  }

  // (isGrouped/metrics/groupedRows/effectiveColCount computed above, before
  // the letterhead, so the merged title banner's width already matches.)
  let headerRowNumber;

  if (isGrouped) {
    const headerRow = sheet1.addRow(metrics);
    headerRow.height = 20;
    headerRow.eachCell(cell => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A58CA' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = CELL_BORDERS;
    });
    headerRowNumber = headerRow.number;

    if (!groupedRows.length) {
      const emptyRow = sheet1.addRow(['No records found matching the selected filters.']);
      sheet1.mergeCells(emptyRow.number, 1, emptyRow.number, effectiveColCount);
      emptyRow.getCell(1).font = { italic: true, color: { argb: 'FF888888' } };
      emptyRow.getCell(1).alignment = { horizontal: 'center' };
    } else {
      groupedRows.forEach((row, idx) => {
        const values = metrics.map(m => {
          const raw = Array.isArray(row[m]) ? row[m].join(', ') : row[m];
          return (raw == null || raw === '') ? '—' : raw;
        });
        const excelRow = sheet1.addRow(values);
        const fill = idx % 2 === 1 ? 'FFF5F7FA' : 'FFFFFFFF';
        excelRow.eachCell({ includeEmpty: true }, cell => {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
          cell.border = CELL_BORDERS;
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
        });
      });
    }

    sheet1.columns.forEach((col, i) => {
      let max = String(metrics[i]).length;
      groupedRows.forEach(row => {
        const v = row[metrics[i]];
        if (v != null) max = Math.max(max, String(v).length);
      });
      col.width = Math.min(Math.max(max + 2, 14), 40);
    });
  } else {
    const groups = groupPartnershipDocs(docs);

    const headerRow = sheet1.addRow(INSTITUTIONAL_LIST_EXCEL_COLUMNS.map(c => c.header));
    headerRow.height = 20;
    headerRow.eachCell(cell => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A58CA' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = CELL_BORDERS;
    });
    headerRowNumber = headerRow.number;

    let rowIndex = 0;
    groups.forEach(group => {
      if (group.label) {
        const gRow = mergedRow(sheet1, `${group.label} (${group.docs.length})`, { bold: true, size: 10, color: 'FF0A3D91', align: 'left', height: 16 });
        gRow.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDBE6FB' } };
      }
      group.docs.forEach(p => {
        const rowValues = INSTITUTIONAL_LIST_EXCEL_COLUMNS.reduce((acc, c) => {
          acc[c.key] = c.key === 'no' ? (rowIndex + 1) : p[c.key];
          return acc;
        }, {});
        const row = sheet1.addRow(rowValues);
        const fill = rowIndex % 2 === 1 ? 'FFF5F7FA' : 'FFFFFFFF';
        row.eachCell({ includeEmpty: true }, cell => {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
          cell.border = CELL_BORDERS;
          cell.alignment = { vertical: 'middle' };
        });
        row.getCell('no').alignment = { vertical: 'middle', horizontal: 'center' };
        rowIndex++;
      });
    });

    sheet1.columns.forEach((col, i) => {
      const header = INSTITUTIONAL_LIST_EXCEL_COLUMNS[i].header;
      let max = header.length;
      docs.forEach(p => {
        const v = INSTITUTIONAL_LIST_EXCEL_COLUMNS[i].key === 'no' ? null : p[INSTITUTIONAL_LIST_EXCEL_COLUMNS[i].key];
        if (v != null) max = Math.max(max, String(v).length);
      });
      col.width = Math.min(Math.max(max + 2, INSTITUTIONAL_LIST_EXCEL_COLUMNS[i].width), 45);
    });
  }

  // Long-text wrapping for whichever columns can realistically hold a long value in this export: the flat
  // list's Institution/Country, or the grouped table's first (dimension) column — e.g. an institution name
  // when grouped by Institution. sheet1.views (freeze panes) a few lines below already existed before this
  // change for this specific export; applyLongTextWrap() also adds the auto-filter, which did not.
  excelFormatHelper.applyLongTextWrap(sheet1, {
    wrapColumnKeys: isGrouped ? ['m0'] : ['inst', 'country'],
    firstDataRow: headerRowNumber + 1,
    lastDataRow: sheet1.rowCount,
    headerRowNumber
  });

  sheet1.addRow([]);
  const sigRow = sheet1.addRow([]);
  sigRow.height = 16;
  const half = Math.max(1, Math.floor(effectiveColCount / 2));
  const sigCols = [
    { label: 'Prepared by:', name: generatedBy, start: 1 },
    { label: 'Noted by:', name: '', start: half + 1 }
  ];
  sigCols.forEach(sc => {
    const end = Math.min(sc.start + half - 1, effectiveColCount);
    if (end > sc.start) sheet1.mergeCells(sigRow.number, sc.start, sigRow.number, end);
    const cell = sigRow.getCell(sc.start);
    cell.value = sc.label;
    cell.font = { bold: true, size: 9.5 };
  });
  const sigNameRow = sheet1.addRow([]);
  sigNameRow.height = 16;
  sigCols.forEach(sc => {
    const end = Math.min(sc.start + half - 1, effectiveColCount);
    if (end > sc.start) sheet1.mergeCells(sigNameRow.number, sc.start, sigNameRow.number, end);
    const cell = sigNameRow.getCell(sc.start);
    cell.value = sc.name || ' ';
    cell.font = { size: 10 };
    cell.alignment = { horizontal: 'center' };
    cell.border = { bottom: THIN_BORDER };
  });

  sheet1.views = [{ state: 'frozen', ySplit: headerRowNumber }];
  sheet1.pageSetup.printTitlesRow = `${headerRowNumber}:${headerRowNumber}`;

  // Sheet 2 — Applied Filters (the dedicated comparison-only "Comparison
  // Results" sheet was removed — comparison is now a separate, dedicated
  // export reachable only via Preview → Compare, per the Reports & Analytics
  // Round 2 requirements)
  const sheet3 = workbook.addWorksheet('Applied Filters');
  mergedRow(sheet3, 'APPLIED REPORT FILTERS & PARAMETERS', { bold: true, size: 12, color: 'FF0A3D91', endCol: 'B' });
  sheet3.addRow([]);

  const filterHeaderRow = sheet3.addRow(['Filter Parameter', 'Applied Value']);
  filterHeaderRow.height = 20;
  filterHeaderRow.eachCell(cell => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A58CA' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = CELL_BORDERS;
  });

  const filterObj = (customReportData && customReportData.filters) || {};
  // Mirrors the Custom Report Builder's actual filter set exactly — Region
  // and Nature of Partnership are not builder fields, so they're omitted
  // here. College/Unit was re-added to the Builder (2026-09-04) and Country
  // was previously missing here even though it IS a real, still-applied
  // builder filter (a genuine metadata gap: the sheet could show "Country:
  // All" for a report that was actually filtered to a single country).
  const filterLabels = {
    reportType: 'Report Type',
    category: 'Category',
    dateFrom: 'Date From',
    dateTo: 'Date To',
    unit: 'College / Unit',
    agreementType: 'Agreement Type',
    status: 'Status',
    country: 'Country'
  };

  Object.entries(filterLabels).forEach(([key, label], idx) => {
    const val = filterObj[key] || 'All';
    const row = sheet3.addRow([label, val]);
    const fill = idx % 2 === 1 ? 'FFF5F7FA' : 'FFFFFFFF';
    row.eachCell((cell, cIdx) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
      cell.border = CELL_BORDERS;
      cell.alignment = { horizontal: cIdx === 1 ? 'left' : 'center', vertical: 'middle' };
    });
  });

  sheet3.getColumn(1).width = 25;
  sheet3.getColumn(2).width = 35;

  return workbook;
}

app.get('/api/reports/partnerships/excel', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const reportData = await computeCustomReportData(db, req.query, req.session.user);
    await logActivity(db, req.session.user, 'VIEW', `Exported Custom Report Excel: ${reportData.title}`, { category: 'Report', status: 'success' });

    const workbook = buildPartnershipExcel({
      title: reportData.title,
      docs: reportData.records,
      periodLabel: reportData.periodLabel,
      generatedBy: reportData.generatedBy,
      customReportData: reportData
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename(reportData.title)}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('❌ Partnerships Excel export error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Unable to generate the Excel export right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  }
});

// ── Comparison Report Endpoints (Separate Section, Administrator-only) ──────
// These power the "Comparison Reports" cards and the Comparison Builder panel.
// They reuse computeCustomReportData() for all DB queries and status logic,
// then render a dedicated two-group comparison PDF and a 3-sheet Excel.

/**
 * Render a dedicated Comparison Report PDF with:
 *   - CSPC letterhead
 *   - Comparison Summary block (Group A vs Group B: count, difference, % diff)
 *   - Detailed records table for each group side-by-side
 */
function renderComparisonReportPdf(res, { title, groupA, groupB, groupADocs, groupBDocs, periodLabel, generatedBy, filters }) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFilename(title)}.pdf"`);

  const doc = new PDFDocument({ margins: { top: 36, left: 36, right: 36, bottom: CIRL_PDF_FOOTER_SPACE }, size: 'A4', layout: 'landscape', bufferPages: true });
  doc.on('error', (err) => {
    console.error('❌ Comparison Report PDF error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Unable to generate the comparison PDF right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  });
  res.on('error', (err) => console.error('❌ Comparison Report PDF response stream error:', err));
  doc.pipe(res);

  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const contentWidth = right - left;
  const now = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

  const cspcLogoPath = path.join(__dirname, 'public', 'images', 'cspc.PNG');
  const pqaLogoPath = path.join(__dirname, 'public', 'images', 'PQA.JPG');
  const tuvLogoPath = path.join(__dirname, 'public', 'images', 'TUV.png');
  const qsLogoPath = path.join(__dirname, 'public', 'images', 'QS.png');

  // ── Letterhead ──
  startCirlLetterhead(doc);

  doc.font('Helvetica-Bold').fontSize(14).fillColor('#000').text(title.toUpperCase(), left, doc.y, { width: contentWidth, align: 'center' });
  doc.moveDown(0.3);
  doc.font('Helvetica').fontSize(8.5).fillColor('#444')
    .text(periodLabel, left, doc.y, { width: contentWidth, align: 'center' })
    .text(`Generated ${now} by ${generatedBy}`, left, doc.y, { width: contentWidth, align: 'center' });
  doc.fillColor('#000');
  doc.moveDown(0.8);

  // ── Comparison Summary Box ──
  const boxTop = doc.y;
  const boxH = 74;
  doc.rect(left, boxTop, contentWidth, boxH).fill('#EBF2FF').stroke('#0a58ca');
  doc.fill('#000');

  const totalA = groupADocs.length;
  const totalB = groupBDocs.length;
  const diff = Math.abs(totalA - totalB);
  const totalBoth = totalA + totalB;
  const pctA = totalBoth > 0 ? ((totalA / totalBoth) * 100).toFixed(1) : '0.0';
  const pctB = totalBoth > 0 ? ((totalB / totalBoth) * 100).toFixed(1) : '0.0';
  const pctDiff = totalBoth > 0 ? (Math.abs((totalA - totalB) / totalBoth) * 100).toFixed(1) : '0.0';

  const halfW = contentWidth / 2 - 8;

  // Group A column
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#0a3d91')
    .text(groupA.toUpperCase(), left + 10, boxTop + 8, { width: halfW });
  doc.font('Helvetica-Bold').fontSize(28).fillColor('#0a3d91')
    .text(String(totalA), left + 10, boxTop + 22, { width: halfW });
  doc.font('Helvetica').fontSize(9).fillColor('#333')
    .text(`${pctA}% of compared records`, left + 10, boxTop + 54, { width: halfW });

  // Group B column
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#b91c1c')
    .text(groupB.toUpperCase(), left + contentWidth / 2 + 4, boxTop + 8, { width: halfW });
  doc.font('Helvetica-Bold').fontSize(28).fillColor('#b91c1c')
    .text(String(totalB), left + contentWidth / 2 + 4, boxTop + 22, { width: halfW });
  doc.font('Helvetica').fontSize(9).fillColor('#333')
    .text(`${pctB}% of compared records`, left + contentWidth / 2 + 4, boxTop + 54, { width: halfW });

  // Center divider line
  doc.moveTo(left + contentWidth / 2, boxTop + 6).lineTo(left + contentWidth / 2, boxTop + boxH - 6)
    .lineWidth(1).strokeColor('#0a58ca').stroke();
  doc.lineWidth(1).strokeColor('#000');

  doc.y = boxTop + boxH + 6;

  // Difference + % diff line
  doc.font('Helvetica').fontSize(9).fillColor('#444')
    .text(`Difference: ${diff} record${diff !== 1 ? 's' : ''} (${pctDiff}% gap)  |  Total compared: ${totalBoth}`,
      left, doc.y, { width: contentWidth, align: 'center' });
  doc.fillColor('#000');
  doc.moveDown(0.8);

  // Applied Filters (compact)
  if (filters && Object.keys(filters).length > 0) {
    const fParts = Object.entries(filters)
      .filter(([, v]) => v && v !== 'All' && v !== 'All Units' && v !== 'Earliest' && v !== 'Present' && v !== 'All Natures')
      .map(([k, v]) => `${k}: ${v}`);
    if (fParts.length > 0) {
      doc.font('Helvetica').fontSize(8).fillColor('#666')
        .text('Filters applied: ' + fParts.join('  ·  '), left, doc.y, { width: contentWidth });
      doc.fillColor('#000');
      doc.moveDown(0.6);
    }
  }

  // ── Records Tables ──
  const COL_DEFS = [
    { key: 'inst', label: 'Institution', width: 175 },
    { key: 'country', label: 'Country', width: 80 },
    { key: 'region', label: 'Region', width: 65 },
    { key: 'type', label: 'Type', width: 45 },
    { key: 'nature', label: 'Nature', width: 110 },
    { key: 'unit', label: 'Unit', width: 50 },
    { key: 'start', label: 'Start', width: 75 },
    { key: 'end', label: 'End', width: 75 },
    { key: 'status', label: 'Status', width: 85 }
  ];

  function drawTableSection(sectionTitle, sectionColor, sectionDocs) {
    if (doc.y + 60 > doc.page.height - doc.page.margins.bottom) {
      doc.addPage();
      doc.y = doc.page.margins.top;
    }
    // Section header
    const shY = doc.y;
    doc.rect(left, shY, contentWidth, 18).fillAndStroke(sectionColor, sectionColor);
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#fff')
      .text(sectionTitle + ` (${sectionDocs.length} record${sectionDocs.length !== 1 ? 's' : ''})`, left + 6, shY + 5, { width: contentWidth - 12 });
    doc.fillColor('#000');
    doc.y = shY + 18;

    if (sectionDocs.length === 0) {
      const emY = doc.y;
      doc.rect(left, emY, contentWidth, 16).stroke();
      doc.font('Helvetica').fontSize(8.5).fillColor('#888')
        .text('No records found for this group.', left + 4, emY + 4, { width: contentWidth - 8 });
      doc.fillColor('#000');
      doc.y = emY + 16;
      doc.moveDown(0.4);
      return;
    }

    // Column headers
    const chY = doc.y;
    doc.rect(left, chY, contentWidth, 16).fillAndStroke('#1a56c4', '#1a56c4');
    doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#fff');
    let cx = left;
    COL_DEFS.forEach(col => {
      doc.text(col.label, cx + 3, chY + 4, { width: col.width - 6, lineBreak: false });
      cx += col.width;
    });
    doc.fillColor('#000');
    doc.y = chY + 16;

    sectionDocs.forEach((p, idx) => {
      if (doc.y + 16 > doc.page.height - doc.page.margins.bottom) {
        doc.addPage();
        doc.y = doc.page.margins.top;
        // Re-draw col headers on new page
        const chY2 = doc.y;
        doc.rect(left, chY2, contentWidth, 16).fillAndStroke('#1a56c4', '#1a56c4');
        doc.font('Helvetica-Bold').fontSize(7.5).fillColor('#fff');
        let cx2 = left;
        COL_DEFS.forEach(col => {
          doc.text(col.label, cx2 + 3, chY2 + 4, { width: col.width - 6, lineBreak: false });
          cx2 += col.width;
        });
        doc.fillColor('#000');
        doc.y = chY2 + 16;
      }
      const rowY = doc.y;
      const fill = idx % 2 === 0 ? '#FFFFFF' : '#F5F7FA';
      doc.rect(left, rowY, contentWidth, 16).fill(fill).stroke('#ddd');
      doc.font('Helvetica').fontSize(7.5).fillColor('#222');
      let rx = left;
      COL_DEFS.forEach(col => {
        // 'unit' can be an array (multi-unit partnerships) — join for display
        // rather than let PDFKit stringify the array's default comma-join.
        const raw = Array.isArray(p[col.key]) ? p[col.key].join(', ') : p[col.key];
        const val = String(raw == null || raw === '' ? '—' : raw);
        doc.text(val, rx + 3, rowY + 4, { width: col.width - 6, lineBreak: false, ellipsis: true });
        rx += col.width;
      });
      doc.strokeColor('#000');
      doc.y = rowY + 16;
    });
    doc.moveDown(0.6);
  }

  drawTableSection(`Group A: ${groupA}`, '#0a3d91', groupADocs);
  drawTableSection(`Group B: ${groupB}`, '#991B1B', groupBDocs);

  // ── Signature block ──
  if (doc.y + 90 > doc.page.height - doc.page.margins.bottom) { doc.addPage(); doc.y = doc.page.margins.top; }
  doc.moveDown(1);
  const sigColW = contentWidth / 3;
  const sigTop = doc.y;
  [{ label: 'Prepared By:', name: generatedBy }, { label: 'Reviewed By:', name: '' }, { label: 'Approved By:', name: '' }]
    .forEach((col, i) => {
      const x = left + i * sigColW;
      doc.font('Helvetica').fontSize(8.5).fillColor('#000').text(col.label, x, sigTop, { width: sigColW - 20 });
      doc.font('Helvetica-Bold').fontSize(10).text(col.name || ' ', x, sigTop + 32, { width: sigColW - 20, align: 'center' });
      doc.moveTo(x, sigTop + 48).lineTo(x + sigColW - 20, sigTop + 48).stroke();
      doc.font('Helvetica').fontSize(7.5).fillColor('#666')
        .text('Name / Signature over Printed Name', x, sigTop + 51, { width: sigColW - 20, align: 'center' });
    });
  doc.fillColor('#000');

  // ── Page numbering ──
  const range = doc.bufferedPageRange();
  const savedBM = doc.page.margins.bottom;
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    drawCirlFooter(doc, i - range.start + 1, range.count);
    doc.page.margins.bottom = savedBM;
  }
  doc.end();
}

/**
 * Build a dedicated 3-sheet Comparison Report Excel workbook.
 *   Sheet 1 — Comparison Summary: header + summary table (group A vs B)
 *   Sheet 2 — Group A Records: full partnership columns
 *   Sheet 3 — Group B Records: full partnership columns
 */
function buildComparisonExcel({ title, groupA, groupB, groupADocs, groupBDocs, periodLabel, generatedBy, filters }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'CIPRMS';
  workbook.created = new Date();

  const totalA = groupADocs.length;
  const totalB = groupBDocs.length;
  const diff = Math.abs(totalA - totalB);
  const totalBoth = totalA + totalB;
  const pctA = totalBoth > 0 ? ((totalA / totalBoth) * 100).toFixed(1) : '0.0';
  const pctB = totalBoth > 0 ? ((totalB / totalBoth) * 100).toFixed(1) : '0.0';
  const pctDiff = totalBoth > 0 ? (Math.abs((totalA - totalB) / totalBoth) * 100).toFixed(1) : '0.0';
  const generatedStr = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

  // ── Sheet 1: Comparison Summary ──
  const s1 = workbook.addWorksheet('Comparison Summary');
  s1.columns = [{ width: 30 }, { width: 20 }, { width: 20 }, { width: 20 }];

  function s1MergedRow(text, opts = {}) {
    const row = s1.addRow([]);
    row.height = opts.height || 18;
    s1.mergeCells(`A${row.number}:D${row.number}`);
    const cell = row.getCell(1);
    cell.value = text;
    cell.font = { bold: opts.bold || false, size: opts.size || 10, color: { argb: opts.color || 'FF000000' } };
    cell.alignment = { horizontal: opts.align || 'center', vertical: 'middle' };
    return row;
  }

  s1MergedRow('Republic of the Philippines', { size: 9, color: 'FF444444' });
  s1MergedRow('CAMARINES SUR POLYTECHNIC COLLEGES', { bold: true, size: 13 });
  s1MergedRow('Nabua, Camarines Sur', { size: 9, color: 'FF444444' });
  s1MergedRow('CENTER FOR INTERNATIONAL RELATIONS AND LINKAGES', { bold: true, size: 10, color: 'FF0A3D91' });
  s1MergedRow(title.toUpperCase(), { bold: true, size: 14, color: 'FF0A58CA', height: 22 });
  s1MergedRow(periodLabel, { size: 9, color: 'FF444444' });
  s1MergedRow(`Generated ${generatedStr} by ${generatedBy}`, { size: 9, color: 'FF444444' });
  s1.addRow([]);

  // Summary table
  const sumHeaderRow = s1.addRow(['', 'Count', '% of Total Compared', '']);
  sumHeaderRow.height = 18;
  ['A', 'B', 'C', 'D'].forEach((col, i) => {
    const cell = sumHeaderRow.getCell(i + 1);
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A58CA' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = CELL_BORDERS;
  });

  const groupARow = s1.addRow([`Group A: ${groupA}`, totalA, `${pctA}%`, '']);
  groupARow.height = 18;
  groupARow.getCell(1).font = { bold: true, color: { argb: 'FF0A3D91' } };
  groupARow.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDBE6FB' } };
  groupARow.eachCell(c => { c.border = CELL_BORDERS; c.alignment = { horizontal: 'center', vertical: 'middle' }; });
  groupARow.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };

  const groupBRow = s1.addRow([`Group B: ${groupB}`, totalB, `${pctB}%`, '']);
  groupBRow.height = 18;
  groupBRow.getCell(1).font = { bold: true, color: { argb: 'FF991B1B' } };
  groupBRow.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
  groupBRow.eachCell(c => { c.border = CELL_BORDERS; c.alignment = { horizontal: 'center', vertical: 'middle' }; });
  groupBRow.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };

  const diffRow = s1.addRow([`Difference`, diff, `${pctDiff}% gap`, '']);
  diffRow.height = 18;
  diffRow.getCell(1).font = { bold: true };
  diffRow.eachCell(c => { c.border = CELL_BORDERS; c.alignment = { horizontal: 'center', vertical: 'middle' }; });
  diffRow.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };

  const totalRow = s1.addRow([`Total Compared`, totalBoth, '100%', '']);
  totalRow.height = 18;
  totalRow.getCell(1).font = { bold: true };
  totalRow.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F6F9' } };
  totalRow.eachCell(c => { c.border = CELL_BORDERS; c.alignment = { horizontal: 'center', vertical: 'middle' }; });
  totalRow.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };

  s1.addRow([]);
  if (filters) {
    const fRow = s1.addRow(['Applied Filters']);
    fRow.getCell(1).font = { bold: true, size: 10 };
    Object.entries(filters).forEach(([k, v]) => {
      if (v && v !== 'All' && v !== 'All Units' && v !== 'Earliest' && v !== 'Present' && v !== 'All Natures') {
        s1.addRow([k, v]);
      }
    });
  }

  // ── Sheet 2: Group A Records ──
  function buildRecordSheet(name, groupName, docList) {
    const sh = workbook.addWorksheet(name);
    sh.columns = PARTNERSHIP_FULL_EXCEL_COLUMNS.map(c => ({ key: c.key, width: c.width }));

    const hdr1 = sh.addRow([]);
    sh.mergeCells(`A${hdr1.number}:L${hdr1.number}`);
    const hdr1Cell = hdr1.getCell(1);
    hdr1Cell.value = `${title.toUpperCase()} — ${groupName.toUpperCase()}`;
    hdr1Cell.font = { bold: true, size: 12, color: { argb: 'FF0A3D91' } };
    hdr1Cell.alignment = { horizontal: 'center', vertical: 'middle' };
    hdr1.height = 20;

    const hdr2 = sh.addRow([]);
    sh.mergeCells(`A${hdr2.number}:L${hdr2.number}`);
    hdr2.getCell(1).value = `${docList.length} record${docList.length !== 1 ? 's' : ''}  |  ${generatedStr}  |  Prepared by: ${generatedBy}`;
    hdr2.getCell(1).font = { size: 9, color: { argb: 'FF444444' } };
    hdr2.getCell(1).alignment = { horizontal: 'center', vertical: 'middle' };
    hdr2.height = 15;
    sh.addRow([]);

    const headerRow = sh.addRow(PARTNERSHIP_FULL_EXCEL_COLUMNS.map(c => c.header));
    headerRow.height = 20;
    headerRow.eachCell(cell => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A58CA' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = CELL_BORDERS;
    });

    docList.forEach((p, idx) => {
      // 'unit' can be an array (multi-unit partnerships) — ExcelJS cell
      // values must be primitives, so join for display rather than pass the
      // array through.
      const row = sh.addRow(PARTNERSHIP_FULL_EXCEL_COLUMNS.reduce((acc, c) => {
        const v = p[c.key];
        acc[c.key] = Array.isArray(v) ? v.join(', ') : v;
        return acc;
      }, {}));
      const fill = idx % 2 === 1 ? 'FFF5F7FA' : 'FFFFFFFF';
      row.eachCell({ includeEmpty: true }, cell => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
        cell.border = CELL_BORDERS;
        cell.alignment = { vertical: 'middle' };
      });
    });

    sh.columns.forEach((col, i) => {
      const header = PARTNERSHIP_FULL_EXCEL_COLUMNS[i].header;
      let max = header.length;
      docList.forEach(p => {
        const v = p[PARTNERSHIP_FULL_EXCEL_COLUMNS[i].key];
        if (v != null) max = Math.max(max, String(v).length);
      });
      col.width = Math.min(Math.max(max + 2, PARTNERSHIP_FULL_EXCEL_COLUMNS[i].width), 45);
    });
  }

  buildRecordSheet('Group A Records', `Group A: ${groupA}`, groupADocs);
  buildRecordSheet('Group B Records', `Group B: ${groupB}`, groupBDocs);

  return workbook;
}

/**
 * Shared helper: parse comparison query params, pull docs from DB, split into
 * two groups (A and B), and return all data needed for PDF/Excel/JSON.
 */
async function computeComparisonReport(db, query, user) {
  const compType = query.compType || 'Active vs Inactive';
  const reportType = query.reportType || '';
  const dateFrom = query.dateFrom || '';
  const dateTo = query.dateTo || '';
  const unit = query.unit || '';
  const agtype = query.agtype || '';
  const nature = query.nature || '';
  const region = query.region || '';
  const country = query.country || '';
  const inst = query.inst || '';
  const cat = query.cat || '';
  const statusQ = query.status || '';
  const statusA = query.statusA || '';
  const statusB = query.statusB || '';

  // Build MongoDB base filter (indexed fields)
  // typeof-guarded exactly like buildPartnershipFilter() / the identical fix
  // in computeCustomReportData above (2026-09-06 security hardening,
  // Finding #5) — see that function's comment for why this is needed.
  const filter = {};
  if (typeof unit === 'string' && unit) filter.unit = unit;
  if (agtype && ['MOA', 'MOU'].includes(agtype)) filter.type = agtype;
  if (typeof nature === 'string' && nature) filter.nature = nature;
  if (typeof region === 'string' && region) filter.region = region;
  if (country) filter.country = buildExactCaseInsensitiveMatch(country);
  if (typeof cat === 'string' && cat) filter.cat = cat;
  if (inst) filter.inst = { $regex: escapeRegexLiteral(inst), $options: 'i' };

  let docs = await db.collection('partnerships').find(filter).sort({ id: 1 }).toArray();

  // Explicit Status filter always wins; otherwise fall back to whatever
  // status the ORIGINAL report's Report Type implied — this is what keeps
  // Group A (the "original, preserved report") identical to what Preview
  // just showed, instead of silently reverting to every status the moment
  // Compare is opened (see REPORT_TYPE_IMPLIED_STATUS).
  const effectiveStatusQ = statusQ || REPORT_TYPE_IMPLIED_STATUS[reportType] || '';

  // Date range filter
  if (dateFrom || dateTo) {
    docs = filterByDateRange(docs, dateFrom, dateTo, { reportType, status: effectiveStatusQ });
  }

  // Recompute status using lifecycle logic for every doc
  docs.forEach(p => {
    const calcStatus = computeStatusFromEnd(p.end);
    if (calcStatus) p.status = calcStatus;
    p.isRenewed = Boolean(p.isRenewed || p.renewed || (p.remarks && /renew/i.test(p.remarks)) || p.nature === 'Renewal');
  });

  // Optional single-status pre-filter (for narrowing scope before comparison)
  if (effectiveStatusQ) {
    docs = docs.filter(p => {
      if (effectiveStatusQ === 'Active') return p.status === 'Active';
      if (effectiveStatusQ === 'Expiring Soon') return p.status === 'Expiring Soon';
      if (effectiveStatusQ === 'Expired') return p.status === 'Expired';
      if (effectiveStatusQ === 'Inactive') return p.status === 'Expired' || p.status === 'Inactive';
      return p.status === effectiveStatusQ;
    });
  }

  // Determine the two groups
  let groupALabel, groupBLabel;
  let groupADocs, groupBDocs;

  function matchStatus(p, label) {
    if (label === 'Active') return p.status === 'Active';
    if (label === 'Inactive') return p.status === 'Expired' || p.status === 'Inactive' || p.status === 'Expiring Soon';
    if (label === 'Expired') return p.status === 'Expired';
    if (label === 'Expiring Soon') return p.status === 'Expiring Soon';
    if (label === 'Renewed') return p.isRenewed === true;
    if (label === 'Non-Renewed') return p.isRenewed === false;
    return p.status === label;
  }

  if (compType === 'Active vs Inactive') {
    groupALabel = 'Active'; groupBLabel = 'Inactive';
    groupADocs = docs.filter(p => matchStatus(p, 'Active'));
    groupBDocs = docs.filter(p => matchStatus(p, 'Inactive'));

  } else if (compType === 'Active vs Expired') {
    groupALabel = 'Active'; groupBLabel = 'Expired';
    groupADocs = docs.filter(p => matchStatus(p, 'Active'));
    groupBDocs = docs.filter(p => matchStatus(p, 'Expired'));

  } else if (compType === 'New vs Renewed') {
    groupALabel = 'New (Non-Renewed)'; groupBLabel = 'Renewed';
    groupADocs = docs.filter(p => !p.isRenewed);
    groupBDocs = docs.filter(p => p.isRenewed);

  } else if (compType === 'Custom Status Comparison') {
    // statusA and statusB from the form
    const sA = statusA || 'Active';
    const sB = statusB || 'Inactive';
    groupALabel = sA; groupBLabel = sB;
    groupADocs = docs.filter(p => matchStatus(p, sA));
    groupBDocs = docs.filter(p => matchStatus(p, sB));

  } else if (compType === 'Compare Against') {
    // Dimension-override comparison — the ONLY mode reachable from the
    // Custom Report Builder's Preview → Compare button. Group A is the
    // ORIGINAL report exactly as already filtered above ("docs"), never
    // rebuilt or narrowed — it is preserved verbatim, per the requirement
    // that the admin's original report must never be replaced or destroyed.
    // Group B re-runs the SAME base filters with exactly one dimension
    // overridden to the chosen comparison value.
    const dimFieldMap = { country: 'country', inst: 'inst', unit: 'unit', region: 'region', type: 'type', nature: 'nature', cat: 'cat' };
    const dimLabelMap = {
      country: 'Country', inst: 'Institution', unit: 'College / Unit', region: 'Region',
      type: 'Agreement Type', nature: 'Nature of Partnership', cat: 'Category',
      year: 'Year', status: 'Partnership Status'
    };
    const dimField = query.compareField || 'country';
    const dimValue = (query.compareValue || '').trim();
    const dimLabel = dimLabelMap[dimField] || dimField;

    groupALabel = query.title || 'Original Report';
    groupBLabel = dimValue ? `${dimLabel}: ${dimValue}` : 'No comparison value selected';
    groupADocs = docs;

    async function fetchOverrideGroup(overrideFilter, statusOverride) {
      let odocs = await db.collection('partnerships').find(overrideFilter).sort({ id: 1 }).toArray();
      if (dateFrom || dateTo) odocs = filterByDateRange(odocs, dateFrom, dateTo, { reportType, status: statusOverride || effectiveStatusQ });
      odocs.forEach(p => {
        const calcStatus = computeStatusFromEnd(p.end);
        if (calcStatus) p.status = calcStatus;
        p.isRenewed = Boolean(p.isRenewed || p.renewed || (p.remarks && /renew/i.test(p.remarks)) || p.nature === 'Renewal');
      });
      if (statusOverride) odocs = odocs.filter(p => matchStatus(p, statusOverride));
      return odocs;
    }

    if (!dimValue) {
      groupBDocs = [];
    } else if (dimField === 'year') {
      groupBDocs = (await fetchOverrideGroup(filter, effectiveStatusQ)).filter(p => {
        const y = p.startYear || (p.start ? new Date(p.start).getFullYear() : null);
        return String(y) === dimValue;
      });
    } else if (dimField === 'status') {
      groupBDocs = await fetchOverrideGroup(filter, dimValue);
    } else if (dimField === 'inst') {
      groupBDocs = await fetchOverrideGroup({ ...filter, inst: { $regex: escapeRegexLiteral(dimValue), $options: 'i' } }, effectiveStatusQ);
    } else if (dimField === 'country') {
      groupBDocs = await fetchOverrideGroup({ ...filter, country: buildExactCaseInsensitiveMatch(dimValue) }, effectiveStatusQ);
    } else if (dimFieldMap[dimField]) {
      groupBDocs = await fetchOverrideGroup({ ...filter, [dimFieldMap[dimField]]: dimValue }, effectiveStatusQ);
    } else {
      groupBDocs = [];
    }

  } else {
    // Fallback to Active vs Inactive
    groupALabel = 'Active'; groupBLabel = 'Inactive';
    groupADocs = docs.filter(p => matchStatus(p, 'Active'));
    groupBDocs = docs.filter(p => matchStatus(p, 'Inactive'));
  }

  const title = `${groupALabel} vs ${groupBLabel} Comparison Report`;
  const periodLabel = (dateFrom || dateTo)
    ? `Report Period: ${dateFrom || 'Earliest'} to ${dateTo || 'Present'}`
    : 'Report Period: All Records';

  const filters = {
    'Comparison Type': compType,
    'Category': cat || 'All',
    'Date From': dateFrom || 'Earliest',
    'Date To': dateTo || 'Present',
    'College / Unit': unit || 'All',
    'Agreement Type': agtype || 'All',
    'Nature': nature || 'All',
    'Region': region || 'All',
    'Country': country || 'All',
    'Institution': inst || 'All',
    'Status Filter': effectiveStatusQ || 'All'
  };

  return {
    title,
    groupA: groupALabel,
    groupB: groupBLabel,
    groupADocs,
    groupBDocs,
    totalA: groupADocs.length,
    totalB: groupBDocs.length,
    totalBoth: groupADocs.length + groupBDocs.length,
    diff: Math.abs(groupADocs.length - groupBDocs.length),
    periodLabel,
    generatedBy: (user && user.name) || 'Administrator',
    generatedDate: new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }),
    filters
  };
}

// Distinct real values for a given comparison dimension — powers the
// "Compare Against" picker in the Preview → Compare step. Never hardcoded;
// always read live from the partnerships collection.
const COMPARE_DIMENSION_DB_FIELDS = { country: 'country', inst: 'inst', unit: 'unit', region: 'region', type: 'type', nature: 'nature', cat: 'cat' };
app.get('/api/reports/dimension-values', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const field = req.query.field || 'country';
    if (field === 'status') {
      return res.json({ field, values: ['Active', 'Expiring Soon', 'Expired', 'Inactive'] });
    }
    if (field === 'year') {
      const docs = await db.collection('partnerships').find({}, { projection: { start: 1, startYear: 1 } }).toArray();
      const years = new Set();
      docs.forEach(p => {
        const y = p.startYear || (p.start ? new Date(p.start).getFullYear() : null);
        if (y) years.add(String(y));
      });
      return res.json({ field, values: Array.from(years).sort().reverse() });
    }
    const dbField = COMPARE_DIMENSION_DB_FIELDS[field];
    if (!dbField) return res.status(400).json({ error: 'That comparison option is not available. Please choose a different one.' });
    let values = await db.collection('partnerships').distinct(dbField);
    values = values.filter(Boolean).sort();
    res.json({ field, values });
  } catch (err) {
    console.error('❌ Dimension values error:', err);
    res.status(500).json({ error: 'Unable to load comparison values right now. Please try again.' });
  }
});

// Comparison Report: JSON preview
app.get('/api/reports/comparison/preview', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const data = await computeComparisonReport(db, req.query, req.session.user);
    await logActivity(db, req.session.user, 'VIEW', `Generated Comparison Report preview: ${data.title}`, { category: 'Report', status: 'success' });
    // Return JSON-serializable summary (omit full doc arrays for perf, just counts)
    res.json({
      title: data.title,
      groupA: data.groupA,
      groupB: data.groupB,
      totalA: data.totalA,
      totalB: data.totalB,
      totalBoth: data.totalBoth,
      diff: data.diff,
      periodLabel: data.periodLabel,
      generatedBy: data.generatedBy,
      generatedDate: data.generatedDate,
      filters: data.filters,
      // Include limited records for the preview table (max 100 per group)
      groupARecords: data.groupADocs.slice(0, 100),
      groupBRecords: data.groupBDocs.slice(0, 100)
    });
  } catch (err) {
    console.error('❌ Comparison Report preview error:', err);
    res.status(500).json({ error: 'Unable to generate the comparison report preview right now. Please try again.' });
  }
});

// Comparison Report: PDF
app.get('/api/reports/comparison/pdf', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const data = await computeComparisonReport(db, req.query, req.session.user);
    await logActivity(db, req.session.user, 'VIEW', `Exported Comparison Report PDF: ${data.title}`, { category: 'Report', status: 'success' });
    renderComparisonReportPdf(res, data);
  } catch (err) {
    console.error('❌ Comparison Report PDF error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Unable to generate the comparison report PDF right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  }
});

// Comparison Report: Excel
app.get('/api/reports/comparison/excel', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const data = await computeComparisonReport(db, req.query, req.session.user);
    await logActivity(db, req.session.user, 'VIEW', `Exported Comparison Report Excel: ${data.title}`, { category: 'Report', status: 'success' });

    const workbook = buildComparisonExcel(data);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename(data.title)}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('❌ Comparison Report Excel error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Unable to generate the comparison report Excel export right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  }
});

// ── Multi-Configuration Comparison (2026-09-18) ──────────────────────────────
// The original Compare workflow above (computeComparisonReport) is hardcoded
// to exactly two groups (Group A / Group B) — kept fully intact above for
// backward compatibility (its own dedicated routes/tests are untouched). This
// section adds N-way comparison (2 to MAX_COMPARISON_CONFIGS configurations)
// as an ADDITIVE capability, not a parallel reporting system: each
// configuration is executed through the exact same computeCustomReportData()
// pipeline a single Custom Report Builder report already uses — same filter
// building, same status/date-range semantics, same Country/Unit/etc.
// handling — so no comparison-specific filter logic is duplicated per
// configuration. Configurations are a plain array, iterated over; there is no
// report1/report2-style hardcoding anywhere in this section.
const MAX_COMPARISON_CONFIGS = 5;

/**
 * Runs an array of independent report configurations (each the same shape
 * buildReportQueryParams() sends for a single Custom Report Builder report)
 * through computeCustomReportData(), then derives each configuration's share
 * of the combined total. Configurations never share state — each is passed
 * to computeCustomReportData as its own isolated object.
 */
async function computeMultiComparisonReport(db, configs, user) {
  if (!Array.isArray(configs) || configs.length === 0) {
    throw Object.assign(new Error('At least one comparison configuration is required.'), { status: 400 });
  }
  if (configs.length > MAX_COMPARISON_CONFIGS) {
    throw Object.assign(new Error(`A maximum of ${MAX_COMPARISON_CONFIGS} comparison configurations is supported.`), { status: 400 });
  }

  const results = await Promise.all(configs.map(async (config, idx) => {
    const safeConfig = (config && typeof config === 'object' && !Array.isArray(config)) ? config : {};
    const label = (typeof safeConfig.label === 'string' && safeConfig.label.trim()) || `Comparison ${idx + 1}`;
    const reportResult = await computeCustomReportData(db, safeConfig, user);
    return {
      id: idx,
      label,
      filters: reportResult.filters,
      count: reportResult.totalRecords,
      records: reportResult.records
    };
  }));

  const grandTotal = results.reduce((sum, r) => sum + r.count, 0);
  results.forEach(r => {
    r.percentage = grandTotal > 0 ? Number(((r.count / grandTotal) * 100).toFixed(1)) : 0;
  });

  return {
    title: 'Multi-Configuration Comparison Report',
    generatedBy: (user && user.name) || 'Administrator',
    generatedDate: new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }),
    grandTotal,
    results
  };
}

/**
 * Parses the `configs` query param (a JSON-encoded array, matching the
 * simple window.open(...) GET-request pattern every other report export in
 * this file already uses) into a safe array of plain-object configurations.
 * Never trusts the parsed shape — a non-array, or a non-object entry, is
 * normalized away rather than allowed to reach computeCustomReportData's
 * query destructuring.
 */
function parseComparisonConfigs(req) {
  let raw = req.query.configs;
  if (typeof raw !== 'string' || !raw) {
    const err = new Error('A configs array is required.');
    err.status = 400;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    const err = new Error('Invalid comparison configuration payload — configs must be valid JSON.');
    err.status = 400;
    throw err;
  }
  if (!Array.isArray(parsed)) {
    const err = new Error('configs must be an array of comparison configurations.');
    err.status = 400;
    throw err;
  }
  return parsed.map(c => (c && typeof c === 'object' && !Array.isArray(c)) ? c : {});
}

// Distinct, cycling color per comparison slot — used by both the multi PDF
// and the frontend chart so a given comparison's color is visually
// consistent-looking across the feature, without hardcoding exactly two.
// Reserved for a comparison that is NOT restricted to one specific status
// (e.g. compared by Unit, Country or date range) — see multiComparisonColor().
const MULTI_COMPARISON_COLORS = ['#0a3d91', '#6d28d9', '#0891b2', '#c026d3', '#4f46e5'];   // navy, purple, cyan, magenta, indigo — never a status color (grey/red/orange/green)

// Root cause of the panel-reported "Active is red in one comparison, blue in another" bug: color used to be
// assigned purely by the result's ARRAY POSITION (idx % MULTI_COMPARISON_COLORS.length), so the same status
// got a different color depending only on which slot it happened to occupy. A comparison configuration
// restricted to exactly one real status (filters.status is not 'All' — see computeCustomReportData's
// effectiveStatusFilter) now always gets that status's own semantic color (statusColors — the same mapping
// every status badge elsewhere in the app already uses), regardless of slot order. Only a comparison that is
// NOT status-restricted (compared by Unit/Country/date range/etc.) falls back to the fixed, position-based
// palette above, which is exactly what "assign a fixed, distinct palette to each comparison slot" means for
// that case. Shared by the frontend chart (an identical copy lives in reports.ejs, since the browser has no
// require()) and both PDF color sites below, so preview/chart/legend/tooltip/PDF can never disagree.
function multiComparisonColor(r, idx) {
  const status = r.filters && r.filters.status;
  if (status && status !== 'All' && statusColors.isKnownStatus(status)) return statusColors.hex(status);
  // A slice/row whose own label IS a status (e.g. compared by Status) always gets that status's color too:
  // green Active, orange Expiring Soon, red Expired, grey Inactive — never a position-based palette color.
  if (r && statusColors.isKnownStatus(r.label)) return statusColors.hex(r.label);
  return MULTI_COMPARISON_COLORS[idx % MULTI_COMPARISON_COLORS.length];
}

function renderMultiComparisonReportPdf(res, { title, results, periodLabel, generatedBy }) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${safeFilename(title)}.pdf"`);

  const doc = new PDFDocument({ margins: { top: 36, left: 36, right: 36, bottom: CIRL_PDF_FOOTER_SPACE }, size: 'A4', layout: 'landscape', bufferPages: true });
  doc.on('error', (err) => {
    console.error('❌ Multi-comparison PDF error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Unable to generate the comparison PDF right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  });
  res.on('error', (err) => console.error('❌ Multi-comparison PDF response stream error:', err));
  doc.pipe(res);

  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const contentWidth = right - left;
  const now = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

  startCirlLetterhead(doc);

  doc.font('Helvetica-Bold').fontSize(14).fillColor('#000').text(title.toUpperCase(), left, doc.y, { width: contentWidth, align: 'center' });
  doc.moveDown(0.3);
  doc.font('Helvetica').fontSize(8.5).fillColor('#444')
    .text(periodLabel || 'Report Period: All Records', left, doc.y, { width: contentWidth, align: 'center' })
    .text(`Generated ${now} by ${generatedBy}`, left, doc.y, { width: contentWidth, align: 'center' });
  doc.fillColor('#000');
  // Fixed gap before the Comparison-summary table's own header bar — same subtitle/header-overlap fix as
  // renderPartnershipReportPdf's drawLetterhead(); see pdfTableHelper.sectionGap's comment.
  pdfTableHelper.sectionGap(doc);

  // ── Summary table: Comparison | Partnerships | Percentage — one row per
  // configuration, iterated dynamically (no fixed "Group A/Group B" columns).
  const summaryColW = [contentWidth * 0.5, contentWidth * 0.25, contentWidth * 0.25];
  const summaryHeaders = ['Comparison', 'Partnerships', 'Percentage'];
  const sumHeadY = doc.y;
  doc.rect(left, sumHeadY, contentWidth, 18).fillAndStroke('#0a58ca', '#0a58ca');
  doc.font('Helvetica-Bold').fontSize(9).fillColor('#fff');
  let sx = left;
  summaryHeaders.forEach((h, i) => { doc.text(h, sx + 4, sumHeadY + 5, { width: summaryColW[i] - 8 }); sx += summaryColW[i]; });
  doc.fillColor('#000');
  doc.y = sumHeadY + 18;

  results.forEach((r, idx) => {
    const rowY = doc.y;
    const fill = idx % 2 === 1 ? '#F5F7FA' : '#FFFFFF';
    doc.rect(left, rowY, contentWidth, 18).fill(fill).stroke('#ddd');
    const color = multiComparisonColor(r, idx);
    let rx = left;
    doc.font('Helvetica-Bold').fontSize(9).fillColor(color).text(r.label, rx + 4, rowY + 4, { width: summaryColW[0] - 8, lineBreak: false, ellipsis: true });
    rx += summaryColW[0];
    doc.font('Helvetica').fillColor('#000').text(String(r.count), rx + 4, rowY + 4, { width: summaryColW[1] - 8 });
    rx += summaryColW[1];
    doc.text(`${r.percentage}%`, rx + 4, rowY + 4, { width: summaryColW[2] - 8 });
    doc.strokeColor('#000');
    doc.y = rowY + 18;
  });

  // ── Pie chart of each configuration's share of the combined total (client request), with a legend.
  // Slice colors use multiComparisonColor(), the same color as the summary-table label and section header.
  {
    const grand = results.reduce((s, r) => s + r.count, 0);
    const radius = 70;
    const blockH = radius * 2 + 30;
    pdfTableHelper.sectionGap(doc);
    if (doc.y + blockH > doc.page.height - doc.page.margins.bottom) { doc.addPage(); doc.y = doc.page.margins.top; }
    const blockY = doc.y;
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#000')
      .text('Partnership Share by Comparison', left, blockY, { width: contentWidth, align: 'center' });
    const cx = left + contentWidth / 2 - 110;
    const cy = blockY + 22 + radius;
    if (grand <= 0) {
      doc.circle(cx, cy, radius).lineWidth(1).strokeColor('#c9d2e3').stroke();
      doc.font('Helvetica').fontSize(9).fillColor('#888').text('No data', cx - radius, cy - 5, { width: radius * 2, align: 'center' });
    } else {
      let angle = -Math.PI / 2; // start at 12 o'clock
      const slices = results.map((r, idx) => ({ r, idx, frac: r.count / grand })).filter(s => s.frac > 0);
      slices.forEach(s => {
        const color = multiComparisonColor(s.r, s.idx);
        if (s.frac >= 0.9999) {
          doc.circle(cx, cy, radius).fill(color);
        } else {
          const a0 = angle, a1 = angle + s.frac * Math.PI * 2;
          const x0 = cx + radius * Math.cos(a0), y0 = cy + radius * Math.sin(a0);
          const x1 = cx + radius * Math.cos(a1), y1 = cy + radius * Math.sin(a1);
          const large = (a1 - a0) > Math.PI ? 1 : 0;
          doc.path(`M ${cx} ${cy} L ${x0} ${y0} A ${radius} ${radius} 0 ${large} 1 ${x1} ${y1} Z`).fill(color);
          angle = a1;
        }
      });
      // White separators between slices
      if (slices.length > 1) {
        let a = -Math.PI / 2;
        doc.save().lineWidth(1.5).strokeColor('#fff');
        slices.forEach(s => {
          doc.moveTo(cx, cy).lineTo(cx + radius * Math.cos(a), cy + radius * Math.sin(a)).stroke();
          a += s.frac * Math.PI * 2;
        });
        doc.restore();
      }
      // Percentage labels inside slices big enough to hold them
      let labelAngle = -Math.PI / 2;
      slices.forEach(s => {
        const mid = labelAngle + s.frac * Math.PI;
        labelAngle += s.frac * Math.PI * 2;
        if (s.frac < 0.06) return;
        const px = cx + radius * 0.62 * Math.cos(mid), py = cy + radius * 0.62 * Math.sin(mid);
        doc.font('Helvetica-Bold').fontSize(9).fillColor('#fff')
          .text(`${s.r.percentage}%`, px - 25, py - 5, { width: 50, align: 'center', lineBreak: false });
      });
    }
    // Legend to the right of the pie
    let ly = cy - (results.length * 18) / 2;
    const lx = cx + radius + 40;
    results.forEach((r, idx) => {
      doc.rect(lx, ly + 1, 10, 10).fill(multiComparisonColor(r, idx));
      doc.font('Helvetica').fontSize(9).fillColor('#222')
        .text(`${r.label} — ${r.count} (${r.percentage}%)`, lx + 16, ly + 1, { width: 260, lineBreak: false, ellipsis: true });
      ly += 18;
    });
    doc.fillColor('#000').strokeColor('#000').lineWidth(1);
    doc.y = blockY + blockH;
  }

  // Fixed gap before the first per-configuration record table's own colored header bar — same fix as above.
  pdfTableHelper.sectionGap(doc);

  // ── Per-comparison record tables — one section per configuration.
  // Relative widths, scaled to the full landscape content width so the table spans the whole page (the
  // previous fixed widths summed to ~595pt of ~770pt, leaving a blank band and a cramped Unit column).
  const COL_DEFS = [
    { key: 'inst', label: 'Institution', width: 220 },
    { key: 'country', label: 'Country', width: 95 },
    { key: 'type', label: 'Type', width: 50 },
    { key: 'unit', label: 'Unit', width: 140 },
    { key: 'start', label: 'Start', width: 85 },
    { key: 'end', label: 'End', width: 85 },
    { key: 'status', label: 'Status', width: 95 }
  ];
  {
    const sum = COL_DEFS.reduce((a, c) => a + c.width, 0);
    COL_DEFS.forEach(c => { c.width = c.width * contentWidth / sum; });
  }
  function drawCompColumnLines(y, h, color) {
    let x = left;
    doc.save().lineWidth(0.5).strokeColor(color);
    COL_DEFS.forEach((c, i) => {
      if (i > 0) doc.moveTo(x, y).lineTo(x, y + h).stroke();
      x += c.width;
    });
    doc.restore();
  }

  results.forEach((r, idx) => {
    const color = multiComparisonColor(r, idx);
    if (doc.y + 75 > doc.page.height - doc.page.margins.bottom) { doc.addPage(); doc.y = doc.page.margins.top; }
    const shY = doc.y;
    doc.rect(left, shY, contentWidth, 18).fillAndStroke(color, color);
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#fff')
      .text(`${r.label} (${r.records.length} record${r.records.length !== 1 ? 's' : ''})`, left + 6, shY + 5, { width: contentWidth - 12 });
    doc.fillColor('#000');
    doc.y = shY + 18;

    // Per-configuration filter context — each configuration can have entirely different filters, so this is
    // what actually explains, e.g., why a configuration shows 0 records (a filter that matched nothing) —
    // shown even in that empty case, before the "no records" message, not just for non-empty configurations.
    const configFilterLine = buildPartnershipFilterSummary(r.filters);
    if (configFilterLine) {
      doc.font('Helvetica-Oblique').fontSize(7.5).fillColor('#666').text(configFilterLine, left + 2, doc.y + 2, { width: contentWidth - 4 });
      doc.fillColor('#000');
      doc.y += 12;
    }

    if (!r.records.length) {
      const emY = doc.y;
      doc.rect(left, emY, contentWidth, 16).stroke();
      doc.font('Helvetica').fontSize(8.5).fillColor('#888').text('No records found for this configuration.', left + 4, emY + 4, { width: contentWidth - 8 });
      doc.fillColor('#000');
      doc.y = emY + 16;
      doc.moveDown(0.4);
      return;
    }

    function drawCompColumnHeader() {
      const chY = doc.y;
      const hH = 18;
      doc.rect(left, chY, contentWidth, hH).fillAndStroke('#0a58ca', '#0a58ca');
      doc.font('Helvetica-Bold').fontSize(8).fillColor('#fff');
      let cx = left;
      COL_DEFS.forEach(col => { doc.text(col.label, cx + 4, chY + 5.5, { width: col.width - 8, lineBreak: false }); cx += col.width; });
      drawCompColumnLines(chY, hH, '#5b8fe0');
      doc.fillColor('#000');
      doc.y = chY + hH;
      // Reset from the header's bold font — this also runs on every page-break redraw (drawTable calls it),
      // so rows after a page break no longer come out bold.
      doc.font('Helvetica').fontSize(8);
    }

    drawCompColumnHeader();
    const statusColIdx = COL_DEFS.findIndex((c) => c.key === 'status');
    pdfTableHelper.drawTable(doc, {
      columns: COL_DEFS.map(c => ({ width: c.width })),
      rows: r.records,
      cellValues: (p) => COL_DEFS.map((col) => (Array.isArray(p[col.key]) ? p[col.key].join(', ') : p[col.key])),
      left,
      pageTop: doc.page.margins.top,
      pageBottom: doc.page.height - doc.page.margins.bottom,
      drawHeader: drawCompColumnHeader,
      rowStyle: (d, ridx, x, y, w, h) => {
        if (ridx % 2 === 1) d.rect(x, y, w, h).fill('#F5F7FA');
        d.lineWidth(0.5).strokeColor('#c9d2e3').rect(x, y, w, h).stroke();
        drawCompColumnLines(y, h, '#c9d2e3');
        d.lineWidth(1).strokeColor('#000').fillColor('#222');
      },
      // Colors the actual record's own Status value (Active/Expiring Soon/Expired/Inactive) — by the real
      // status name via the shared mapping, never by this row's position/index — so a given status always
      // prints in the same color here as it does in the on-screen preview's badges, regardless of which row
      // it happens to land on or how the underlying records were sorted/returned.
      cellColor: (colIdx, cellText) => (colIdx === statusColIdx ? statusColors.hex(cellText) : null),
      baseColor: '#222'
    });
    doc.moveDown(0.6);
  });

  const range = doc.bufferedPageRange();
  const savedBM = doc.page.margins.bottom;
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    drawCirlFooter(doc, i - range.start + 1, range.count);
    doc.page.margins.bottom = savedBM;
  }
  doc.end();
}

function buildMultiComparisonExcel({ title, results, periodLabel, generatedBy }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'CIPRMS';
  workbook.created = new Date();

  const summarySheet = workbook.addWorksheet('Comparison Summary');
  const mergedRow = (sheet, text, { bold = false, size = 11, color = 'FF000000', height = 18, endCol = 'C' } = {}) => {
    const row = sheet.addRow([]);
    row.height = height;
    sheet.mergeCells(`A${row.number}:${endCol}${row.number}`);
    const cell = row.getCell(1);
    cell.value = text;
    cell.font = { bold, size, color: { argb: color } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    return row;
  };
  mergedRow(summarySheet, 'CAMARINES SUR POLYTECHNIC COLLEGES', { bold: true, size: 13 });
  mergedRow(summarySheet, 'CENTER FOR INTERNATIONAL RELATIONS AND LINKAGES', { bold: true, size: 11, color: 'FF0A3D91' });
  mergedRow(summarySheet, title.toUpperCase(), { bold: true, size: 14, color: 'FF0A58CA', height: 22 });
  mergedRow(summarySheet, periodLabel || 'Report Period: All Records', { size: 9.5, color: 'FF444444' });
  const generatedRow = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  mergedRow(summarySheet, `Generated ${generatedRow} by ${generatedBy}`, { size: 9.5, color: 'FF444444' });
  summarySheet.addRow([]);

  const headerRow = summarySheet.addRow(['Comparison', 'Partnerships', 'Percentage']);
  headerRow.height = 20;
  headerRow.eachCell(cell => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A58CA' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = CELL_BORDERS;
  });
  results.forEach((r, idx) => {
    const row = summarySheet.addRow([r.label, r.count, `${r.percentage}%`]);
    const fill = idx % 2 === 1 ? 'FFF5F7FA' : 'FFFFFFFF';
    row.eachCell(cell => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
      cell.border = CELL_BORDERS;
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    });
  });
  summarySheet.addRow([]);
  summarySheet.getColumn(1).width = 30;
  summarySheet.getColumn(2).width = 16;
  summarySheet.getColumn(3).width = 16;

  // One dedicated records sheet per comparison configuration — iterated,
  // never hand-written per index, so a 3rd/4th/5th configuration gets a
  // sheet exactly like the 1st and 2nd.
  results.forEach((r, idx) => {
    const safeName = `Cfg ${idx + 1} Records`.slice(0, 31);
    const sheet = workbook.addWorksheet(safeName);
    sheet.columns = PARTNERSHIP_FULL_EXCEL_COLUMNS.map(c => ({ key: c.key, width: c.width }));
    mergedRow(sheet, `${r.label} — ${r.count} record${r.count !== 1 ? 's' : ''}`, { bold: true, size: 12, color: 'FF0A3D91', endCol: excelColLetter(PARTNERSHIP_FULL_EXCEL_COLUMNS.length) });
    sheet.addRow([]);
    const hRow = sheet.addRow(PARTNERSHIP_FULL_EXCEL_COLUMNS.map(c => c.header));
    hRow.eachCell(cell => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A58CA' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = CELL_BORDERS;
    });
    r.records.forEach((p, ridx) => {
      const rowValues = PARTNERSHIP_FULL_EXCEL_COLUMNS.reduce((acc, c) => {
        acc[c.key] = Array.isArray(p[c.key]) ? p[c.key].join(', ') : p[c.key];
        return acc;
      }, {});
      const row = sheet.addRow(rowValues);
      const fill = ridx % 2 === 1 ? 'FFF5F7FA' : 'FFFFFFFF';
      row.eachCell({ includeEmpty: true }, cell => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
        cell.border = CELL_BORDERS;
        cell.alignment = { vertical: 'middle' };
      });
    });

    // Institution and Remarks are the two columns realistically long enough to need wrapping here; freeze
    // panes + auto-filter were previously entirely absent from this export.
    if (r.records.length) {
      excelFormatHelper.applyLongTextWrap(sheet, {
        wrapColumnKeys: ['inst', 'remarks'],
        firstDataRow: hRow.number + 1,
        lastDataRow: sheet.rowCount,
        headerRowNumber: hRow.number
      });
    }
  });

  return workbook;
}

app.get('/api/reports/comparison/multi/preview', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const configs = parseComparisonConfigs(req);
    const data = await computeMultiComparisonReport(db, configs, req.session.user);
    await logActivity(db, req.session.user, 'VIEW', `Generated multi-comparison report (${data.results.length} configurations)`, { category: 'Report', status: 'success' });
    res.json({
      title: data.title,
      generatedBy: data.generatedBy,
      generatedDate: data.generatedDate,
      grandTotal: data.grandTotal,
      results: data.results.map(r => ({
        id: r.id, label: r.label, filters: r.filters, count: r.count, percentage: r.percentage,
        records: r.records.slice(0, 100)
      }))
    });
  } catch (err) {
    console.error('❌ Multi-comparison preview error:', err);
    // err.status === 400 only ever comes from parseComparisonConfigs()'s own deliberate validation
    // throws (see its definition) — those messages are safe and meaningful to show as-is. Anything else
    // is an unexpected failure and must not echo raw internals to the client.
    res.status(err.status || 500).json({ error: err.status ? err.message : 'Unable to generate the multi-comparison report right now. Please try again.' });
  }
});

app.get('/api/reports/comparison/multi/pdf', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const configs = parseComparisonConfigs(req);
    const data = await computeMultiComparisonReport(db, configs, req.session.user);
    await logActivity(db, req.session.user, 'VIEW', `Exported multi-comparison report PDF (${data.results.length} configurations)`, { category: 'Report', status: 'success' });
    renderMultiComparisonReportPdf(res, data);
  } catch (err) {
    console.error('❌ Multi-comparison PDF export error:', err);
    if (!res.headersSent) res.status(err.status || 500).json({ error: err.status ? err.message : 'Unable to generate the multi-comparison report PDF right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  }
});

app.get('/api/reports/comparison/multi/excel', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const configs = parseComparisonConfigs(req);
    const data = await computeMultiComparisonReport(db, configs, req.session.user);
    await logActivity(db, req.session.user, 'VIEW', `Exported multi-comparison report Excel (${data.results.length} configurations)`, { category: 'Report', status: 'success' });
    const workbook = buildMultiComparisonExcel(data);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename(data.title)}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('❌ Multi-comparison Excel export error:', err);
    if (!res.headersSent) res.status(err.status || 500).json({ error: err.status ? err.message : 'Unable to generate the multi-comparison Excel export right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  }
});

// ── MODULE REPORTS (2026-11-30): Document Library + each Requests tab ─────────────────────────────────────
// GET /api/reports/module/:kind/:format — kind: documents | pr (Partnership Requests) | dr (Document Requests) |
// cdr (College Requests); format: pdf | excel. Each report follows the filters the page is showing (sent as the
// same query params the page itself uses), with the same role scoping as the page's own list endpoint, on the
// CSPC-CIRL letterhead (renderTablePdf / sendTableExcel).

// Generic letterhead Excel table — the Excel twin of renderTablePdf().
async function sendTableExcel(res, { title, filename, subtitle, summaryLine, columns, rows, wrapKeys }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'CIPRMS';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet(String(title).slice(0, 31).replace(/[\\/?*[\]:]/g, ' '), {
    pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });
  const lastCol = sheet.getColumn(columns.length).letter;
  const merged = (text, { bold = false, size = 10, color = 'FF000000', height = 16 } = {}) => {
    const r = sheet.addRow([]);
    r.height = height;
    sheet.mergeCells(`A${r.number}:${lastCol}${r.number}`);
    const cell = r.getCell(1);
    cell.value = text;
    cell.font = { bold, size, color: { argb: color } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  };
  merged('Republic of the Philippines', { size: 9, color: 'FF444444' });
  merged('CAMARINES SUR POLYTECHNIC COLLEGES', { bold: true, size: 13 });
  merged('Nabua, Camarines Sur', { size: 9, color: 'FF444444' });
  merged('Telephone No. (054) 288-4421 to 23 local 206  |  cspcinternational@cspc.edu.ph', { size: 9, color: 'FF444444' });
  merged('CENTER FOR INTERNATIONAL RELATIONS AND LINKAGES', { bold: true, size: 11, color: 'FF0A3D91' });
  merged(String(title).toUpperCase(), { bold: true, size: 14, color: 'FF0A58CA', height: 20 });
  if (subtitle) merged(subtitle, { size: 9, color: 'FF444444' });
  if (summaryLine) merged(summaryLine, { bold: true, size: 9, color: 'FF444444', height: 28 });
  sheet.addRow([]);
  columns.forEach((c, i) => { sheet.getColumn(i + 1).width = c.xlsWidth || Math.max(10, Math.round(c.width / 5)); });
  const border = { top: { style: 'thin', color: { argb: 'FFB7C0CC' } }, left: { style: 'thin', color: { argb: 'FFB7C0CC' } }, bottom: { style: 'thin', color: { argb: 'FFB7C0CC' } }, right: { style: 'thin', color: { argb: 'FFB7C0CC' } } };
  const header = sheet.addRow(columns.map(c => c.label));
  header.height = 18;
  header.eachCell(cell => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A58CA' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = border;
  });
  rows.forEach((r, idx) => {
    const row = sheet.addRow(columns.map(c => (r[c.key] == null ? '' : r[c.key])));
    const fill = idx % 2 === 1 ? 'FFF5F7FA' : 'FFFFFFFF';
    row.eachCell({ includeEmpty: true }, cell => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
      cell.border = border;
      cell.alignment = { vertical: 'middle' };
    });
  });
  if (rows.length) {
    excelFormatHelper.applyLongTextWrap(sheet, {
      wrapColumnKeys: [],
      firstDataRow: header.number + 1,
      lastDataRow: sheet.rowCount,
      headerRowNumber: header.number
    });
    (wrapKeys || []).forEach((k) => {
      const i = columns.findIndex(c => c.key === k);
      if (i !== -1) sheet.getColumn(i + 1).eachCell((cell, n) => { if (n > header.number) cell.alignment = { vertical: 'top', wrapText: true }; });
    });
  }
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.xlsx"`);
  await workbook.xlsx.write(res);
  res.end();
}

function reportStatusSummary(rows, key = 'status') {
  const counts = {};
  rows.forEach((r) => { const s = r[key] || 'Unspecified'; counts[s] = (counts[s] || 0) + 1; });
  return `Total: ${rows.length}` + (rows.length ? '   ·   ' + Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s}: ${n}`).join('   ·   ') : '');
}
const reportDate = (v) => {
  if (!v) return '';
  const d = new Date(v);
  return isNaN(d) ? String(v) : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};
const reportFilterText = (pairs) => {
  const parts = pairs.filter(([, v]) => v && v !== 'All').map(([k, v]) => `${k}: ${v}`);
  return parts.length ? 'Filters — ' + parts.join(' · ') : 'All records';
};
const reportSearchRegex = (q) => q ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;

// Validity for the Document Library report: both dates in one format ("Mar 20, 2023 – Dec 23, 2024"), from the
// extracted start/end dates when they can be read; an unreadable date is shown as it was written, a missing end
// date as "No end date" (was "?").
function reportValidity(d) {
  const e = d.expiration || {};
  const fmt = (v) => { if (!v) return ''; const t = new Date(v); return isNaN(t) ? String(v) : t.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }); };
  if (e.startDate || e.endDate) return `${fmt(e.startDate) || 'No start date'} – ${fmt(e.endDate) || 'No end date'}`;
  return d.validity ? String(d.validity).replace(/–\s*\?$/, '– No end date') : '';
}

const MODULE_REPORTS = {
  // Document Library — same filter as the page (folder, type, nature, search, acknowledged duplicates).
  documents: async (db, user, q) => {
    const filter = documentLibraryListFilter(user, q);
    const docs = await db.collection('documents').aggregate([
      { $match: filter },
      { $addFields: { _sortUploaded: { $convert: { input: '$uploadedAt', to: 'date', onError: null, onNull: null } } } },
      { $sort: { _sortUploaded: -1, id: -1 } },
      { $project: { ocrText: 0, _sortUploaded: 0 } }
    ]).toArray();
    const folderLabel = q.folder === 'archived' ? 'Archived' : q.folder === 'unfiled' ? 'Unfiled' : (q.folder && q.folder !== 'all' ? 'Selected folder' : '');
    return {
      title: 'Document Library Report', filename: 'Document_Library_Report',
      cards: [
        { label: 'Total Documents', color: 'primary', count: (rows) => rows.length },
        { label: 'MOA', color: 'success', count: (rows) => rows.filter(x => x.type === 'MOA').length },
        { label: 'MOU', color: 'info', count: (rows) => rows.filter(x => x.type === 'MOU').length },
        { label: 'Other Documents', color: 'secondary', count: (rows) => rows.filter(x => x.type !== 'MOA' && x.type !== 'MOU').length }
      ],
      filters: [['Folder', folderLabel], ['Type', q.type], ['Nature', q.tag], ['Search', q.search], ['Acknowledged duplicates only', q.acknowledgedOnly === 'true' ? 'Yes' : '']],
      summaryKey: 'type',
      columns: [
        { key: 'n', label: '#', width: 22, align: 'center' },
        { key: 'title', label: 'Title', width: 190 },
        { key: 'type', label: 'Type', width: 70 },
        { key: 'partner', label: 'Institution / Partner', width: 130 },
        { key: 'nature', label: 'Nature', width: 70 },
        { key: 'country', label: 'Country', width: 60 },
        { key: 'validity', label: 'Validity', width: 90 },
        { key: 'status', label: 'Status', width: 60, align: 'center' },
        { key: 'uploadedBy', label: 'Uploaded By', width: 80 },
        { key: 'uploaded', label: 'Date Uploaded', width: 66, align: 'center' }
      ],
      rows: docs.map((d, i) => ({
        n: i + 1, title: d.title || d.originalFilename || '', type: d.type || '',
        partner: (d.partner && d.partner !== 'Unknown' ? d.partner : '') || d.institution || '',
        nature: (d.type === 'MOA' || d.type === 'MOU') ? (d.nature || 'Other') : (d.nature || ''),
        country: d.country || '', validity: reportValidity(d),
        status: d.archived ? 'Archived' : (d.status || ''), uploadedBy: d.uploadedBy || '', uploaded: reportDate(d.uploadedAt) || d.date || ''
      })),
      wrapKeys: ['title', 'partner']
    };
  },

  // Partnership Requests tab — same search (id, submitter, institution, country) and status filter as the page.
  pr: async (db, user, q) => {
    const scope = REQUEST_VIEW_ALL_ROLES.includes(user.role) ? {} : { submittedByEmail: user.email };
    let rows = await db.collection('requests').find({ ...scope, status: { $ne: 'Draft' } }).sort({ id: -1 }).toArray();
    const s = String(q.q || '').trim().toLowerCase();
    if (s) rows = rows.filter(r => [r.id, r.requestedBy || r.by || r.requestor, r.institution || r.inst, r.country].join(' ').toLowerCase().includes(s));
    if (q.status) rows = rows.filter(r => r.status === q.status);
    const kindOf = (r) => r.isCollegeReport ? 'College Partnership Report' : r.isRenewal ? 'Renewal' : r.isSubmission ? 'MOA/MOU Submission' : (r.initiatedBy === 'institution' ? 'Institution-initiated' : 'New Partnership');
    return {
      title: 'Partnership Requests Report', filename: 'Partnership_Requests_Report',
      cards: [
        { label: 'Total Requests', color: 'primary', count: (rows) => rows.length },
        { label: 'Pending', color: 'warning', count: (rows) => rows.filter(x => x.status === 'Pending').length },
        { label: 'Under Review', color: 'info', count: (rows) => rows.filter(x => x.status === 'Under Review').length },
        { label: 'Approved', color: 'success', count: (rows) => rows.filter(x => x.status === 'Approved').length }
      ],
      filters: [['Status', q.status], ['Search', q.q]],
      columns: [
        { key: 'n', label: '#', width: 22, align: 'center' },
        { key: 'id', label: 'Request ID', width: 50, align: 'center' },
        { key: 'by', label: 'Submitted By', width: 110 },
        { key: 'inst', label: 'Institution', width: 160 },
        { key: 'country', label: 'Country', width: 70 },
        { key: 'type', label: 'Agreement Type', width: 80 },
        { key: 'kind', label: 'Request Kind', width: 90 },
        { key: 'date', label: 'Date Submitted', width: 70, align: 'center' },
        { key: 'status', label: 'Status', width: 70, align: 'center' }
      ],
      rows: rows.map((r, i) => ({
        n: i + 1, id: r.id, by: r.requestedBy || r.by || r.requestor || '', inst: r.institution || r.inst || '',
        country: r.country || '', type: r.type || '', kind: kindOf(r), date: r.date || reportDate(r.createdAt), status: r.status || ''
      })),
      wrapKeys: ['inst']
    };
  },

  // Document Requests tab — same search (institution, requester) and workflow-status filter as the page.
  dr: async (db, user, q) => {
    let rows = withDrCanonicalStatus(await db.collection('documentrequests').find({}).sort({ id: -1 }).toArray());
    const s = String(q.q || '').trim().toLowerCase();
    if (s) rows = rows.filter(r => [r.institution || '', r.requestedBy || ''].join(' ').toLowerCase().includes(s));
    if (q.status) rows = rows.filter(r => (r.canonicalStatus || r.status) === q.status);
    return {
      title: 'Document Requests Report', filename: 'Document_Requests_Report',
      cards: [
        { label: 'Total Requests', color: 'primary', count: (rows) => rows.length },
        { label: 'In Progress', color: 'warning', count: (rows) => rows.filter(x => ['Received', 'Preparing', 'Awaiting for Approval'].includes(x.status)).length },
        { label: 'Approved / Release', color: 'info', count: (rows) => rows.filter(x => x.status === 'Approved' || x.status === 'Release').length },
        { label: 'Completed', color: 'success', count: (rows) => rows.filter(x => x.status === 'Completed').length }
      ],
      filters: [['Status', q.status], ['Search', q.q]],
      columns: [
        { key: 'n', label: '#', width: 22, align: 'center' },
        { key: 'inst', label: 'Institution', width: 130 },
        { key: 'docs', label: 'Document(s) Requested', width: 200 },
        { key: 'form', label: 'Form', width: 60, align: 'center' },
        { key: 'notes', label: 'Notes', width: 130 },
        { key: 'by', label: 'Requested By', width: 100 },
        { key: 'date', label: 'Date', width: 66, align: 'center' },
        { key: 'status', label: 'Status', width: 80, align: 'center' }
      ],
      rows: rows.map((r, i) => ({
        n: i + 1, inst: r.institution || '',
        docs: (Array.isArray(r.documentTypes) && r.documentTypes.length ? r.documentTypes : [r.documentType].filter(Boolean)).join('; '),
        form: r.documentForm || '', notes: r.notes || '', by: r.requestedBy || '', date: r.date || reportDate(r.createdAt), status: r.canonicalStatus || r.status || ''
      })),
      wrapKeys: ['docs', 'notes']
    };
  },

  // Accreditation tab (Monitoring) — same search, Scope, Status and tile filters as the page.
  accreditation: async (db, user, q) => {
    const now = new Date();
    let rows = (await db.collection('accreditations').find(q.archived === 'true' ? { archived: true } : { archived: { $ne: true } })
      .sort({ validUntil: 1, createdAt: -1 }).toArray()).map(a => accreditationView(a, now));
    const s = String(q.q || '').trim().toLowerCase();
    if (s) rows = rows.filter(r => [r.body, r.program, r.unit, r.level, r.highlights, r.notes, r.nextStep].join(' ').toLowerCase().includes(s));
    if (q.scope) rows = rows.filter(r => (r.scope || 'International') === q.scope);
    if (q.rtype) rows = rows.filter(r => r.type === q.rtype);
    if (q.status) rows = rows.filter(r => r.displayStatus === normalizeAccreditationStatus(q.status));
    const IN_PROGRESS = ['Planned', 'Applied', 'Under Assessment'];
    const TILES = {
      accredited: ['Granted / Active (valid)', r => r.displayStatus === ACCREDITATION_GRANTED || r.displayStatus === 'Expiring Soon'],
      progress: ['In progress', r => IN_PROGRESS.includes(r.displayStatus)],
      expiring: ['Expiring ≤ 90 days', r => r.displayStatus === 'Expiring Soon'],
      expired: ['Expired', r => r.displayStatus === 'Expired']
    };
    if (TILES[q.tile]) rows = rows.filter(TILES[q.tile][1]);
    return {
      title: 'Rankings, Ratings & Accreditations Report', filename: 'Rankings_Ratings_Accreditations_Report',
      filters: [['Records', q.archived === 'true' ? 'Archived' : 'Active'], ['Type', q.rtype], ['Scope', q.scope], ['Status', q.status], ['Showing', TILES[q.tile] ? TILES[q.tile][0] : ''], ['Search', q.q]],
      cards: [
        { label: 'Total Records', color: 'primary', count: (rr) => rr.length },
        { label: 'Granted / Active (valid)', color: 'success', count: (rr) => rr.filter(x => x.status === ACCREDITATION_GRANTED || x.status === 'Expiring Soon').length },
        { label: 'In Progress', color: 'info', count: (rr) => rr.filter(x => IN_PROGRESS.includes(x.status)).length },
        { label: 'Expiring / Expired', color: 'danger', count: (rr) => rr.filter(x => x.status === 'Expiring Soon' || x.status === 'Expired').length }
      ],
      columns: [
        { key: 'n', label: '#', width: 22, align: 'center' },
        { key: 'body', label: 'Awarding Body / System', width: 120 },
        { key: 'rtype', label: 'Type', width: 70 },
        { key: 'title', label: 'Program / Scope', width: 130 },
        { key: 'unit', label: 'College / Unit', width: 90 },
        { key: 'scope', label: 'Scope', width: 60, align: 'center' },
        { key: 'level', label: 'Standing / Rating', width: 90 },
        { key: 'highlights', label: 'Key Highlights', width: 170 },
        { key: 'status', label: 'Status', width: 70, align: 'center' },
        { key: 'validUntil', label: 'Valid Until', width: 66, align: 'center' },
        { key: 'daysLeft', label: 'Days Left', width: 46, align: 'center' },
        { key: 'nextStep', label: 'Next Step', width: 120 }
      ],
      rows: rows.map((r, i) => ({
        n: i + 1, body: r.body || '', rtype: r.type || '', title: r.program || '', unit: r.unit || '', scope: r.scope || 'International', level: r.level || '', highlights: r.highlights || '',
        status: r.displayStatus || '', validUntil: reportDate(r.validUntil), daysLeft: r.daysLeft == null ? '' : r.daysLeft, nextStep: r.nextStep || ''
      })),
      wrapKeys: ['title', 'highlights', 'nextStep']
    };
  },

  // College Activities tab (Monitoring) — same search, College, Type, Status and tile filters as the page.
  activities: async (db, user, q) => {
    let rows = (await db.collection('collegeactivities').find({ status: { $ne: 'Draft' } }).sort({ submittedAt: -1, startDate: -1 }).toArray()).map(collegeActivityView);
    const s = String(q.q || '').trim().toLowerCase();
    if (s) rows = rows.filter(r => [r.title, r.activityType, r.unit, r.createdBy, r.partnerInstitution, r.country].join(' ').toLowerCase().includes(s));
    if (q.unit) rows = rows.filter(r => r.unit === q.unit);
    if (q.atype) rows = rows.filter(r => r.activityType === q.atype);
    if (q.status) rows = rows.filter(r => r.status === q.status);
    rows.sort((a, b) => (a.status === 'Pending' ? 0 : 1) - (b.status === 'Pending' ? 0 : 1) || String(b.submittedAt || '').localeCompare(String(a.submittedAt || '')));
    const dates = (a) => reportDate(a.startDate) + (a.endDate && a.endDate !== a.startDate ? ' – ' + reportDate(a.endDate) : '');
    return {
      title: 'College Activities Report', filename: 'College_Activities_Report',
      filters: [['College', q.unit], ['Type', q.atype], ['Status', q.status], ['Search', q.q]],
      cards: [
        { label: 'Total Activities', color: 'primary', count: (rr) => rr.length },
        { label: 'Waiting for Review', color: 'warning', count: (rr) => rr.filter(x => x.status === 'Pending').length },
        { label: 'Returned', color: 'danger', count: (rr) => rr.filter(x => x.status === 'Returned').length },
        { label: 'Approved', color: 'success', count: (rr) => rr.filter(x => x.status === 'Approved').length }
      ],
      columns: [
        { key: 'n', label: '#', width: 22, align: 'center' },
        { key: 'title', label: 'Activity', width: 160 },
        { key: 'type', label: 'Type', width: 100 },
        { key: 'unit', label: 'College', width: 100 },
        { key: 'by', label: 'Submitted By', width: 80 },
        { key: 'dates', label: 'Date', width: 80, align: 'center' },
        { key: 'mode', label: 'Mode', width: 56, align: 'center' },
        { key: 'partner', label: 'Partner Institution', width: 110 },
        { key: 'country', label: 'Country', width: 60 },
        { key: 'docs', label: 'Required Docs', width: 50, align: 'center' },
        { key: 'status', label: 'Status', width: 60, align: 'center' }
      ],
      rows: rows.map((a, i) => ({
        n: i + 1, title: a.title || '', type: a.activityType || '', unit: a.unit || '', by: a.createdBy || '', dates: dates(a), mode: a.mode || '',
        partner: a.partnerInstitution || '', country: a.country || '', docs: `${a.completedCount} of ${a.requiredCount}`, status: a.status || ''
      })),
      wrapKeys: ['title', 'partner']
    };
  },

  // College Requests tab — same status filter and search (title, type, Dean name/college) as the page.
  cdr: async (db, user, q) => {
    const filter = {};
    const st = safeQueryString(q.status, CDR_STATUSES);
    if (st) filter.status = st;
    const rx = reportSearchRegex(String(q.q || '').trim().slice(0, 100));
    if (rx) filter.$or = [{ title: rx }, { requestType: rx }, { assignedDeanName: rx }, { assignedCollege: rx }, { 'assignedDeans.name': rx }, { 'assignedDeans.college': rx }];
    const rows = await db.collection('collegedeanrequests').find(filter).sort({ id: -1 }).toArray();
    const deansOf = (r) => (Array.isArray(r.assignedDeans) && r.assignedDeans.length) ? r.assignedDeans : (r.assignedDeanName ? [{ name: r.assignedDeanName, college: r.assignedCollege || '' }] : []);
    return {
      title: 'College Requests Report', filename: 'College_Requests_Report',
      cards: [
        { label: 'Total Requests', color: 'primary', count: (rows) => rows.length },
        { label: 'Pending', color: 'warning', count: (rows) => rows.filter(x => x.status === 'Pending').length },
        { label: 'Submitted', color: 'info', count: (rows) => rows.filter(x => x.status === 'Submitted' || x.status === 'Returned for Revision').length },
        { label: 'Completed', color: 'success', count: (rows) => rows.filter(x => x.status === 'Completed').length }
      ],
      filters: [['Status', st], ['Search', q.q]],
      columns: [
        { key: 'n', label: '#', width: 22, align: 'center' },
        { key: 'title', label: 'Title', width: 170 },
        { key: 'type', label: 'Type', width: 80 },
        { key: 'deans', label: 'College Dean(s)', width: 130 },
        { key: 'college', label: 'College', width: 110 },
        { key: 'deadline', label: 'Deadline', width: 66, align: 'center' },
        { key: 'created', label: 'Date Created', width: 66, align: 'center' },
        { key: 'status', label: 'Status', width: 80, align: 'center' }
      ],
      rows: rows.map((r, i) => {
        const d = deansOf(r);
        return {
          n: i + 1, title: r.title || '', type: (r.requestType || '') + (r.nature ? ' – ' + r.nature : ''), deans: d.map(x => x.name).join(', '),
          college: d.map(x => x.college).filter(Boolean).join(', '), deadline: reportDate(r.deadline), created: reportDate(r.createdAt), status: r.status || ''
        };
      }),
      wrapKeys: ['title', 'deans']
    };
  }
};

app.get('/api/reports/module/:kind/:format', requireStaffAccess, async (req, res) => {
  const build = MODULE_REPORTS[req.params.kind];
  const format = req.params.format;
  if (!build || !['pdf', 'excel', 'preview'].includes(format)) return res.status(404).json({ error: 'Unknown report.' });
  const q = {};
  for (const k of ['folder', 'type', 'tag', 'search', 'acknowledgedOnly', 'status', 'q', 'scope', 'tile', 'unit', 'atype', 'rtype', 'archived']) {
    const v = safeQueryString(req.query[k]);
    if (v) q[k] = v.slice(0, 200);
  }
  try {
    const db = getDb();
    const r = await build(db, req.session.user, q);
    const now = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    const subtitle = `Generated ${now} by ${req.session.user.name} · ${reportFilterText(r.filters)}`;
    const summaryLine = reportStatusSummary(r.rows, r.summaryKey || 'status');
    // Preview (2026-11-30): the same report as JSON for the in-page preview window — like Monitoring's Generate
    // Report — before the user exports it. Not logged; only an actual export is.
    if (format === 'preview') {
      const countBy = (key) => r.rows.reduce((m, row) => { const v = row[key] || 'Unspecified'; m[v] = (m[v] || 0) + 1; return m; }, {});
      return res.json({
        title: r.title, generatedDate: now, generatedBy: req.session.user.name, totalRecords: r.rows.length,
        filters: r.filters.map(([label, value]) => ({ label, value: value || '' })),
        cards: (r.cards || []).map((c) => ({ ...c, value: c.count(r.rows) })).map(({ count, ...c }) => c),
        breakdown: countBy(r.summaryKey || 'status'),
        columns: r.columns.map((c) => ({ key: c.key, label: c.label, align: c.align || '' })),
        rows: r.rows
      });
    }
    await logActivity(db, req.session.user, 'EXPORT', `${r.title} generated (${format === 'pdf' ? 'PDF' : 'Excel'}, ${r.rows.length} records)`, { category: 'Report', status: 'success' });
    if (format === 'pdf') {
      renderTablePdf(res, { title: r.title, filename: r.filename, subtitle, summaryLine, columns: r.columns, rows: r.rows });
    } else {
      await sendTableExcel(res, { title: r.title, filename: r.filename, subtitle, summaryLine, columns: r.columns, rows: r.rows, wrapKeys: r.wrapKeys });
    }
  } catch (err) {
    console.error('❌ Module report error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Unable to generate the report right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  }
});

app.get('/api/reports/activitylog/pdf', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const logs = (await db.collection('activitylogs').find(activityLogFilterFor(req.session.user)).sort({ id: -1 }).toArray()).map(withAuditDefaults);
    const now = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    const isOwnTrailOnly = req.session.user && req.session.user.role === 'Staff';
    // Breakdown by `action` (ADD/UPDATE/DELETE/VIEW/LOGIN_SUCCESS/...) — chosen over `category`/`status`
    // because every log entry has an action, while category/status are only populated on newer (mostly
    // auth-related) entries; a summary built from those would misleadingly undercount older entries rather
    // than reflect the real total. Computed from the exact same `logs` array the detailed table below
    // renders — never a second query — so the summary and the full list can never disagree. Additive only:
    // the complete entry-by-entry list still follows immediately after, unchanged.
    const actionCounts = {};
    logs.forEach((l) => { const a = l.action || 'Other'; actionCounts[a] = (actionCounts[a] || 0) + 1; });
    const summaryLine = `Total: ${logs.length}   ·   ` + Object.entries(actionCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([action, count]) => `${action}: ${count}`)
      .join('   ·   ');
    renderTablePdf(res, {
      title: isOwnTrailOnly ? 'My Activity Trail' : 'Activity / Audit Trail', filename: 'Activity_Audit_Log',
      subtitle: `Generated ${now} · ${logs.length} entries`,
      summaryLine: logs.length ? summaryLine : null,
      columns: [
        { key: 'action', label: 'Action', width: 112 },
        { key: 'category', label: 'Category', width: 66 },
        { key: 'status', label: 'Status', width: 50, align: 'center' },
        { key: 'record', label: 'Record / Details', width: 210 },
        { key: 'by', label: 'Performed By', width: 82 },
        { key: 'role', label: 'Role', width: 70 },
        { key: 'ip', label: 'IP Address', width: 72 },
        { key: 'date', label: 'Date & Time', width: 100, align: 'center' }
      ],
      rows: logs.map(l => ({ ...l, role: formatRole(l.role), record: displayRoleText(l.record) }))
    });
  } catch (err) {
    console.error('❌ Activity log PDF export error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Unable to generate the audit trail PDF right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  }
});

app.get('/api/reports/activitylog/excel', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const logs = (await db.collection('activitylogs').find(activityLogFilterFor(req.session.user)).sort({ id: -1 }).toArray()).map(withAuditDefaults);
    const isOwnTrailOnly = req.session.user && req.session.user.role === 'Staff';

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'CIPRMS';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('Audit Trail', {
      pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
    });
    const auditCols = 8;
    const auditLastCol = 'H';
    function auditMergedRow(text, { bold = false, size = 10, color = 'FF000000', height = 16, align = 'center' } = {}) {
      const r = sheet.addRow([]);
      r.height = height;
      sheet.mergeCells(`A${r.number}:${auditLastCol}${r.number}`);
      const cell = r.getCell(1);
      cell.value = text;
      cell.font = { bold, size, color: { argb: color } };
      cell.alignment = { horizontal: align, vertical: 'middle' };
      return r;
    }
    auditMergedRow('Republic of the Philippines', { size: 9, color: 'FF444444' });
    auditMergedRow('CAMARINES SUR POLYTECHNIC COLLEGES', { bold: true, size: 13 });
    auditMergedRow('Nabua, Camarines Sur', { size: 9, color: 'FF444444' });
    auditMergedRow('Telephone No. (054) 288-4421 to 23 local 206  |  cspcinternational@cspc.edu.ph', { size: 9, color: 'FF444444' });
    auditMergedRow('CENTER FOR INTERNATIONAL RELATIONS AND LINKAGES', { bold: true, size: 11, color: 'FF0A3D91' });
    auditMergedRow(isOwnTrailOnly ? 'MY ACTIVITY TRAIL' : 'ACTIVITY / AUDIT TRAIL', { bold: true, size: 14, color: 'FF0A58CA', height: 20 });
    const auditNow = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    auditMergedRow(`Generated ${auditNow}  ·  ${logs.length} entries`, { size: 9, color: 'FF444444' });
    sheet.addRow([]);
    sheet.columns = [
      { header: 'Action', key: 'action', width: 14 },
      { header: 'Category', key: 'category', width: 16 },
      { header: 'Status', key: 'status', width: 10 },
      { header: 'Record / Details', key: 'record', width: 48 },
      { header: 'Performed By', key: 'by', width: 20 },
      { header: 'Role', key: 'role', width: 16 },
      { header: 'IP Address', key: 'ip', width: 16 },
      { header: 'Date & Time', key: 'date', width: 20 }
    ];
    // Re-add merged header rows since setting sheet.columns resets row structure;
    // instead, manually set the column header row after the letterhead rows.
    const auditHeaderRow = sheet.addRow(['Action', 'Category', 'Status', 'Record / Details', 'Performed By', 'Role', 'IP Address', 'Date & Time']);
    auditHeaderRow.height = 18;
    auditHeaderRow.eachCell(cell => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0A58CA' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = { top: { style: 'thin', color: { argb: 'FFB7C0CC' } }, left: { style: 'thin', color: { argb: 'FFB7C0CC' } }, bottom: { style: 'thin', color: { argb: 'FFB7C0CC' } }, right: { style: 'thin', color: { argb: 'FFB7C0CC' } } };
    });
    // 2026-10-21: category/status/ip are absent on every pre-existing record — `|| ''` keeps those cells
    // blank (ExcelJS already renders an undefined cell value as blank) rather than printing the literal
    // string "undefined", exactly as every other optional field in this export already behaves.
    const auditDataKeys = ['action', 'category', 'status', 'record', 'by', 'role', 'ip', 'date'];
    logs.forEach((l, idx) => {
      const row = sheet.addRow(auditDataKeys.map(k => k === 'role' ? formatRole(l[k]) : k === 'record' ? displayRoleText(l[k]) : (l[k] || '')));
      const fill = idx % 2 === 1 ? 'FFF5F7FA' : 'FFFFFFFF';
      row.eachCell({ includeEmpty: true }, cell => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
        cell.border = { top: { style: 'thin', color: { argb: 'FFB7C0CC' } }, left: { style: 'thin', color: { argb: 'FFB7C0CC' } }, bottom: { style: 'thin', color: { argb: 'FFB7C0CC' } }, right: { style: 'thin', color: { argb: 'FFB7C0CC' } } };
        cell.alignment = { vertical: 'middle' };
      });
    });

    // "Record / Details" (width 48) is the one column realistically long enough to need wrapping; freeze
    // panes + auto-filter were previously entirely absent from this export.
    if (logs.length) {
      excelFormatHelper.applyLongTextWrap(sheet, {
        wrapColumnKeys: ['record'],
        firstDataRow: auditHeaderRow.number + 1,
        lastDataRow: sheet.rowCount,
        headerRowNumber: auditHeaderRow.number
      });
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="Activity_Audit_Log.xlsx"');
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('❌ Activity log Excel export error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Unable to generate the audit trail Excel export right now. Please try again.' });
    else if (!res.writableEnded) res.end();
  }
});

// ── USERS ─────────────────────────────────────────────────────────────────────
// Administrator and Staff share full User Management CRUD (2026-08-27
// full-parity revision) — GET/POST/PATCH/DELETE /api/users are all
// requireStaffAccess. The one preserved boundary: Staff can never
// create/edit/delete an Administrator account or grant the Administrator
// role (see the explicit checks inside POST/PATCH/DELETE below) — a
// deliberate privilege-escalation guard, not an oversight.
app.get('/api/users', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    // Newest account first by default. `createdAt` does exist on this
    // collection, but it's a locale-formatted display string (e.g. "Sep 8,
    // 2026", day-only granularity) set once at account creation in
    // POST /api/users — sorting on it as a string would be chronologically
    // wrong across months/years (e.g. "Dec 1, 2025" would sort after
    // "Jan 1, 2026"). `id` is the auto-incrementing field actually assigned
    // in creation order (same `nextId` pattern as POST /api/users) and is
    // never included in PATCH /api/users/:id's update payload — editing a
    // profile can never move a user in this ordering, only creating a new
    // account can. This also drives users.ejs's User Management table
    // (Administrator + Staff, shared page) and calendar.ejs's recipient
    // picker; the latter had no defined order before this change either, so
    // this only replaces an incidental order with a deterministic one there.
    const docs = await db.collection('users').find({}, { projection: { password: 0 } }).sort({ id: -1 }).toArray();
    // Attach a resolved avatar URL for each user (uploaded → Google → default)
    docs.forEach(d => { d.displayAvatar = avatarUrlFor(d); });
    res.json(docs);
  } catch (err) {
    console.error('❌ Users list error:', err);
    res.status(500).json({ error: 'Unable to load users right now. Please try again.' });
  }
});

// Minimal partner picker for the "Request Partnership" modal (2026-11 Admin/Staff-initiated flow) — the
// general GET /api/users above returns every field on every account (email, unit, login history, status,
// etc., everything but password) to any Staff caller, which is far more than a target-partner selector
// needs. This returns only {id, name} for active potential_partner accounts, so the selector's own network
// response can't leak the rest of the user directory. Does not change GET /api/users itself.
app.get('/api/users/partner-options', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const docs = await db.collection('users')
      .find({ role: 'potential_partner', status: { $ne: 'Inactive' } }, { projection: { id: 1, name: 1 } })
      .sort({ name: 1 })
      .toArray();
    res.json(docs.map(d => ({ id: d.id, name: d.name || '' })));
  } catch (err) {
    console.error('❌ Partner options list error:', err);
    res.status(500).json({ error: 'Unable to load partners right now. Please try again.' });
  }
});

const VALID_USER_ROLES = ['Administrator', 'Auth. Personnel', 'Staff', 'potential_partner', 'LAU'];
const VALID_USER_STATUSES = ['Active', 'Inactive'];

// User Management — Administrator and Staff share full CRUD (2026-08-27
// full-parity revision), EXCEPT Staff may never create, edit, or delete an
// Administrator account, nor grant the Administrator role to anyone
// (privilege-escalation boundary — see the three checks below and in
// PATCH/DELETE below; this is the "genuinely security-sensitive" exception
// the spec calls out, preserved deliberately rather than relaxed).
app.post('/api/users', requireStaffAccess, async (req, res) => {
  try {
    const name = (req.body.name || '').trim();
    if (!name) {
      return res.status(400).json({ error: 'Name is required.' });
    }

    // Normalize the same way Google login does — otherwise an email typed
    // with different casing here silently can never match at login time.
    const email = (req.body.email || '').trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ error: 'Email is required.' });
    }

    const role = req.body.role || 'Staff';
    if (!VALID_USER_ROLES.includes(role)) {
      return res.status(400).json({ error: 'Invalid role.' });
    }
    if (req.session.user.role === 'Staff' && role === 'Administrator') {
      return res.status(403).json({ error: 'CIRL Staff cannot create Administrator accounts.' });
    }
    const status = req.body.status || 'Active';
    if (!VALID_USER_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'Invalid status.' });
    }
    // Optional; validated so a College Dean's request forms always carry a real number.
    const contact = parseContactNumber(req.body.contactNumber);
    if (contact.error) return res.status(400).json({ error: contact.error });

    const db = getDb();
    const existing = await db.collection('users').findOne({ email });
    if (existing) {
      return res.status(400).json({ error: 'An account with this email already exists.' });
    }

    // Every new account gets its own randomly-generated temporary password unless
    // the admin explicitly typed one — never reuse a single shared default password.
    let tempPassword = null;
    let passwordToStore;
    if (req.body.password) {
      if (!isStrongPassword(req.body.password)) {
        return res.status(400).json({ error: PASSWORD_POLICY_MESSAGE });
      }
      passwordToStore = await hashPassword(req.body.password);
    } else {
      tempPassword = generateTempPassword();
      passwordToStore = await hashPassword(tempPassword);
    }

    // Strip client-supplied id/_id before spreading req.body — otherwise a
    // caller could override the server-computed id and collide with (or hijack
    // the identity of) an existing user, which every edit/delete/password
    // route looks up by that same id.
    const { id: _clientId, _id: _clientMongoId, avatarUrl: _avatarUrl, googleAvatarUrl: _googleAvatarUrl, ...safeBody } = req.body; // avatarUrl: only via POST /api/profile/avatar; googleAvatarUrl: only via Google sign-in
    // Unit/Department, Institution, Position and Contact Number are no longer asked for on Add User — the account
    // owner supplies them on first sign-in through the activation form (/activate), so a new account always starts
    // with activated: false. They are still accepted here if sent, normalized to an empty string when blank; after
    // activation only User Management's Edit User can change them (not the owner's Settings).
    const entry = await insertWithNextId(db.collection('users'), (nextId) => ({
      id: nextId, ...safeBody, name, email, role, status, activated: false, unit: (req.body.unit || '').trim(),
      institution: typeof req.body.institution === 'string' ? req.body.institution.trim() : '',
      position: typeof req.body.position === 'string' ? req.body.position.trim() : '', contactNumber: contact.value || '', password: passwordToStore, createdAt: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    }));
    await logActivity(db, req.session.user, 'ADD', `User created: ${entry.name} (${entry.role}) — ${entry.email}`, { category: 'User Management', status: 'success' });
    // notifyUsers (notificationService.createNotification) already sends this through BOTH channels — an
    // in-app notification AND an e-mail to entry.email via the exact same sendNotificationEmails()/
    // buildMessage() transport/template every other notification e-mail in this app uses (CSPC-CIRL
    // footer, "Open in CIPRMS" button, dev-safe log transport outside production) — reused here rather
    // than sending a second, separate e-mail of our own. The desc includes the user's name and role, and
    // never the auto-generated tempPassword below (kept server-side-only, shown once to the admin here,
    // never stored in plain text, never e-mailed). There is no self-service set-password or "Forgot
    // password" flow anywhere in this app (checked — neither route nor UI link exists), and this route's
    // own account record signs in with Google (see the tempPassword comment below: "never shown, never
    // used"), so the e-mail points the new user at signing in with Google using this exact address, with
    // contacting CIRL as the fallback for anyone who can't.
    const notifyResult = await notifyUsers(db, [entry.email], {
      module: 'user',
      tag: 'Account',
      icon: 'ri-user-star-line',
      color: 'primary',
      title: 'Welcome to CIPRMS',
      // Says who set the account up (the signed-in Administrator / CIRL Staff creating it) and points at the
      // clickable CIPRMS web address printed right under this text (showSystemUrl below).
      desc: `Hello ${entry.name}, the ${req.session.user && req.session.user.role === 'Administrator' ? 'Administrator' : displayRoleName((req.session.user && req.session.user.role) || 'Administrator')} `
        + `has finished creating your CIPRMS account with the role "${displayRoleName(entry.role)}". You can now access `
        + `CIPRMS by clicking the web address below, then sign in with Google using this e-mail address (${entry.email}). `
        + `If you don't have Google access for this address, or run into trouble signing in, please contact the CIRL office for assistance.`,
      link: '/activate',
      showSystemUrl: true   // the e-mail also prints the CIPRMS web address as visible text (APP_BASE_URL)
    });
    // The account is already created at this point regardless of what happens below — a failed e-mail
    // never rolls it back. Awaited (not fire-and-forget, unlike emailSubmissionReceipt) so the admin can
    // be warned in the same response if it didn't go out; sendNotificationEmails() itself never throws.
    let emailWarning = null;
    const emailResult = (notifyResult && await notifyResult.emailPromise) || { failed: [], skipped: 'no_result' };
    if (emailResult.skipped || (emailResult.failed && emailResult.failed.length)) {
      console.error('❌ New-account welcome email not sent:', emailResult.skipped || (emailResult.failed[0] && emailResult.failed[0].error));
      emailWarning = 'The account was created, but the welcome e-mail could not be sent.';
    }
    const { password: _, ...safeEntry } = entry; // don't return the password hash
    // tempPassword is only ever returned this one time so the admin can relay it out-of-band.
    res.json({ success: true, user: safeEntry, tempPassword, emailWarning });
  } catch (err) {
    // The findOne check above is a courtesy, not a guarantee — two
    // near-simultaneous creates for the same email can both pass it before
    // either commits. The unique index on users.email (db.js) is the real
    // guard; code 11000 is Mongo's duplicate-key error, caught here so the
    // race still surfaces as the same clean 400 rather than a raw 500.
    if (err && err.code === 11000) {
      return res.status(400).json({ error: 'An account with this email already exists.' });
    }
    console.error('❌ Add user error:', err);
    res.status(500).json({ error: 'Unable to create the account right now. Please try again.' });
  }
});

app.patch('/api/users/:id', requireStaffAccess, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    // Strip client-supplied id/_id — otherwise the request body could rename
    // this record's identity mid-edit, breaking every route that looks it up
    // by id (delete, password change, this same edit endpoint next time).
    // activated/activatedAt are likewise dropped: only the owner's own activation form (POST /api/activate) sets them, and avatarUrl only the owner's upload.
    const { id: _clientId, _id: _clientMongoId, activated: _activated, activatedAt: _activatedAt, avatarUrl: _avatarUrl, googleAvatarUrl: _googleAvatarUrl, ...updateData } = req.body;

    // Privilege-escalation boundary: Staff can manage every other account,
    // but never an Administrator's (regardless of which fields are being
    // changed — email/password/status edits on an admin account are just as
    // sensitive as a role change) and can never grant the Administrator
    // role to anyone, including themselves.
    if (req.session.user.role === 'Staff') {
      const target = await db.collection('users').findOne({ id });
      if (target && target.role === 'Administrator') {
        return res.status(403).json({ error: 'CIRL Staff cannot modify Administrator accounts.' });
      }
      if (updateData.role === 'Administrator') {
        return res.status(403).json({ error: 'CIRL Staff cannot grant the Administrator role.' });
      }
    }

    if (updateData.name !== undefined) {
      updateData.name = (updateData.name || '').trim();
      if (!updateData.name) {
        return res.status(400).json({ error: 'Name is required.' });
      }
    }
    if (updateData.role !== undefined && !VALID_USER_ROLES.includes(updateData.role)) {
      return res.status(400).json({ error: 'Invalid role.' });
    }
    if (updateData.status !== undefined && !VALID_USER_STATUSES.includes(updateData.status)) {
      return res.status(400).json({ error: 'Invalid status.' });
    }

    // Normalize the same way Google login does — otherwise an email typed
    // with different casing here silently can never match at login time.
    if (updateData.email !== undefined) {
      const email = (updateData.email || '').trim().toLowerCase();
      if (!email) {
        return res.status(400).json({ error: 'Email is required.' });
      }
      const conflict = await db.collection('users').findOne({ email, id: { $ne: id } });
      if (conflict) {
        return res.status(400).json({ error: 'An account with this email already exists.' });
      }
      updateData.email = email;
    }

    // Unit/Department is optional — if the field was sent at all, normalize it
    // to a trimmed string (never leave it as undefined/null in the update).
    if (updateData.unit !== undefined) {
      updateData.unit = (updateData.unit || '').trim();
    }
    for (const field of ['institution', 'position']) {
      if (updateData[field] !== undefined) updateData[field] = typeof updateData[field] === 'string' ? updateData[field].trim() : '';
    }
    // Contact number: validated like at registration; a non-string is dropped rather than stored.
    if (updateData.contactNumber !== undefined) {
      const contact = parseContactNumber(updateData.contactNumber);
      if (contact.error) return res.status(400).json({ error: contact.error });
      if (contact.value === undefined) delete updateData.contactNumber; else updateData.contactNumber = contact.value;
    }

    // Optional school / institution website — same rule as the activation form.
    if (updateData.website !== undefined) {
      const site = parseWebsite(updateData.website);
      if (site.error) return res.status(400).json({ error: site.error });
      updateData.website = site.value;
    }

    // Never let an admin lock everyone out: block deactivating your own account,
    // and block demoting the last remaining Administrator.
    if (req.session.user.id === id && updateData.status === 'Inactive') {
      return res.status(400).json({ error: 'You cannot deactivate your own account.' });
    }
    if (updateData.role !== undefined && updateData.role !== 'Administrator') {
      const target = await db.collection('users').findOne({ id });
      if (target && target.role === 'Administrator') {
        const adminCount = await db.collection('users').countDocuments({ role: 'Administrator' });
        if (adminCount <= 1) {
          return res.status(400).json({ error: 'Cannot remove the last remaining Administrator.' });
        }
      }
    }

    // Only allow password update if explicitly provided (admin setting it via User Management)
    if (!updateData.password) {
      delete updateData.password;
    } else {
      if (!isStrongPassword(updateData.password)) {
        return res.status(400).json({ error: PASSWORD_POLICY_MESSAGE });
      }
      updateData.password = await hashPassword(updateData.password);
    }
    // Session-version revocation (2026-10 authentication hardening; corrected 2026-10 Phase 1.1 — the real
    // "Edit User" form (views/users.ejs) always resends the account's CURRENT email on every single edit,
    // even when only role/unit/status/etc. changed, pre-filled from the record being edited. The original
    // "was `email` present in the request body" check therefore revoked the target's other sessions on
    // EVERY edit, not just a real email change — contradicts the approved "unrelated edits must not
    // increment it" requirement. Fixed by comparing the submitted (already-normalized, see above) email
    // against the document's OWN current `$email` field — not against a separately-read snapshot, which
    // would leave a race window for a concurrent write to change the email between that read and this
    // write. Doing the comparison inside the SAME aggregation-pipeline update MongoDB evaluates atomically
    // against the document's state at the moment of the write closes that window entirely; a real password
    // reset still always revokes, independent of whether email also changed.
    const newPasswordProvided = updateData.password !== undefined;
    const newEmailProvided = updateData.email !== undefined;
    const emailActuallyChangedExpr = newEmailProvided ? { $ne: ['$email', updateData.email] } : false;
    const sessionVersionExpr = {
      $cond: [
        { $or: [newPasswordProvided, emailActuallyChangedExpr] },
        { $add: [{ $ifNull: ['$sessionVersion', 0] }, 1] },
        { $ifNull: ['$sessionVersion', 0] }
      ]
    };
    // A real role change starts a fresh notification history: notifications received under the previous role
    // (e.g. a reviewer's "New request submitted" alerts on an account that is now a Partner) are not this role's
    // and stop being shown (see myNotificationsFilter). Compared against the document's own current role inside
    // the same atomic update, like sessionVersion above.
    const roleSinceExpr = updateData.role !== undefined
      ? { $cond: [{ $ne: ['$role', updateData.role] }, '$$NOW', '$notificationsSince'] }
      : '$notificationsSince';
    await db.collection('users').updateOne({ id }, [
      { $set: { ...updateData, sessionVersion: sessionVersionExpr, notificationsSince: roleSinceExpr } }
    ]);
    const updated = await db.collection('users').findOne({ id }, { projection: { password: 0 } });
    if (!updated) return res.status(404).json({ error: 'The user account you are trying to update could not be found.' });
    await logActivity(db, req.session.user, 'EDIT', `User updated: ${updated.name} — role: ${updated.role}, status: ${updated.status}`, { category: 'User Management', status: 'success' });
    if (updateData.role !== undefined || updateData.status !== undefined) {
      await notifyUsers(db, [updated.email], {
        module: 'user',
        tag: 'Account',
        icon: 'ri-user-settings-line',
        color: 'info',
        title: 'CIPRMS Account Updated',
        desc: `Your account details were updated by an administrator (Role: ${updated.role}, Status: ${updated.status}).`,
        link: '/profile'
      });
    }
    res.json({ success: true, user: updated });
  } catch (err) {
    console.error('❌ Edit user error:', err);
    res.status(500).json({ error: 'Unable to update the account right now. Please try again.' });
  }
});

app.delete('/api/users/:id', requireStaffAccess, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    // Never let an admin lock everyone out: block deleting your own account,
    // and block deleting the last remaining Administrator.
    if (req.session.user.id === id) {
      return res.status(400).json({ error: 'You cannot delete your own account.' });
    }
    const target = await db.collection('users').findOne({ id }, { projection: { password: 0 } });
    // Privilege-escalation boundary: Staff can never delete an Administrator
    // account, regardless of how many Administrators remain.
    if (target && target.role === 'Administrator' && req.session.user.role === 'Staff') {
      return res.status(403).json({ error: 'CIRL Staff cannot delete Administrator accounts.' });
    }
    if (target && target.role === 'Administrator') {
      const adminCount = await db.collection('users').countDocuments({ role: 'Administrator' });
      if (adminCount <= 1) {
        return res.status(400).json({ error: 'Cannot delete the last remaining Administrator.' });
      }
    }
    await db.collection('users').deleteOne({ id });
    deleteUploadedAvatar(db, target && target.avatarUrl); // their uploaded profile picture goes with the account
    await logActivity(db, req.session.user, 'DELETE', `User deleted: ${target ? target.name + ' (' + target.email + ')' : 'ID #' + id}`, { category: 'User Management', status: 'success' });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Delete user error:', err);
    res.status(500).json({ error: 'Unable to delete the account right now. Please try again.' });
  }
});

// ── ACTIVITY LOGS ─────────────────────────────────────────────────────────────

/**
 * logActivity — server-side helper to write an audit entry.
 *
 * `extra` (2026-10-21, login-attempt audit logging investigation) adds the richer, structured fields the
 * Authentication/Security events below need — category, status, machine-readable `details`, actor/target
 * separation for an attempt where the actor isn't (yet, or ever) a known account, IP and user-agent, and a
 * request-correlation id — WITHOUT changing the shape every existing call site already relies on (`action`,
 * `record`, `by`, `role`, `email`, `date` all stay exactly as they were; every pre-existing caller that omits
 * `extra` gets rows identical to before, and the Audit Trail UI/PDF/Excel exports keep reading those fields
 * unchanged). `timestamp` is new and unconditional: `date` is a locale-formatted STRING (by design, for
 * display), which cannot be sorted or range-filtered as a real date — every date-range filter in this app
 * (Custom Report Builder, Audit Trail) needs an actual Date field, and this collection never had one.
 * @param {object} db   - Mongo db handle
 * @param {object|null} user - req.session.user, or null when no account could be identified (e.g. a failed
 *   login attempt for an email that isn't registered) — never fabricate a user id/name/role for one.
 * @param {string} action - ADD | EDIT | DELETE | APPROVE | REJECT | RENEW | VIEW | LOGIN_SUCCESS | LOGIN_FAILED
 *   | LOGIN_BLOCKED | LOGOUT | FORBIDDEN | ...
 * @param {string} record - human-readable description (unchanged meaning/format from before this change)
 * @param {object} [extra]
 * @param {string} [extra.category] - Authentication | User Management | Partnership | Partnership Request |
 *   Document | Calendar | Report | Security | System
 * @param {string} [extra.status] - success | failure | blocked
 * @param {string} [extra.targetType] - what the action was done to, e.g. 'login_attempt' | 'user' | 'session'
 * @param {string|number} [extra.targetId] - the target's id/email/identifier; for an unresolved login attempt
 *   this is the raw e-mail/username the client submitted, which is safe to store (it's the attempt's own
 *   input, not a confirmation that the account exists) but is NEVER fabricated into a real account reference.
 * @param {object} [extra.details] - small structured context safe to store — e.g. { reason: 'invalid_credentials' }.
 *   NEVER a password, password hash, session secret, or OAuth/API token — nothing in this file ever passes one.
 * @param {string|null} [extra.ip] - see getClientIp(); null when it genuinely could not be determined.
 * @param {string|null} [extra.userAgent] - see getClientUserAgent().
 * @param {string|null} [extra.requestId] - req.sessionID when available; this app has no separate per-request
 *   correlation id, and the session id is already a stable, available way to tie together the few log lines
 *   (e.g. a failed attempt followed by the eventual successful one) one visit produces.
 */
// Audit Trail Category/Status (2026-11-25): every logActivity() call now passes its own explicit category and
// status. These helpers are only the FALLBACK for entries recorded before that (which stored neither, so
// "User updated: …" etc. showed "—"): applied when entries are read (list/PDF/Excel) so older records display
// a category too without rewriting them, and in logActivity() as a safety net for a future call that forgets.
function inferAuditCategory(action, record) {
  const a = String(action || '').toUpperCase();
  const r = String(record || '');
  if (/^(LOGIN|LOGOUT|GOOGLE_AUTH)/.test(a)) return 'Authentication';
  if (a === 'FORBIDDEN') return 'Security';
  if (/^AI_/.test(a)) return 'Analytics';
  if (/^(User (created|updated|deleted)|Account activated)/i.test(r)) return 'User Management';
  if (/report|export|preview/i.test(r)) return 'Report';
  if (/achievement/i.test(r)) return 'Achievement';
  if (/college activity/i.test(r)) return 'College Activity';
  if (/target/i.test(r)) return 'Target';
  if (/college .*request|college request/i.test(r)) return 'College Request';
  if (/document request/i.test(r)) return 'Document Request';
  if (/partnership request|renewal request|MOA\/MOU submission|Google Docs/i.test(r)) return 'Partnership Request';
  if (/partnership|activit|renewed/i.test(r)) return 'Partnership';
  if (/calendar|event|meeting/i.test(r)) return 'Calendar';
  if (/document|signature|e-sign|file/i.test(r)) return 'Document';
  return 'System';
}
function withAuditDefaults(log) {
  if (!log) return log;
  return Object.assign({}, log, {
    category: log.category === 'AI_INSIGHT' ? 'Analytics' : (log.category || inferAuditCategory(log.action, log.record)),
    status: log.status || (/FAILED$/.test(String(log.action || '')) ? 'failure' : (/BLOCKED$|^FORBIDDEN$/.test(String(log.action || '')) ? 'blocked' : 'success'))
  });
}

async function logActivity(db, user, action, record, extra) {
  try {
    const e = extra || {};
    // Fall back to the current request's context when the caller didn't pass ip/userAgent/requestId
    // (most call sites don't). Outside a request (startup jobs, schedulers) there is no store → stays unset.
    const ctx = auditContext.current();
    const ip = e.ip !== undefined ? e.ip : (ctx ? ctx.ip : undefined);
    const userAgent = e.userAgent !== undefined ? e.userAgent : (ctx ? ctx.userAgent : undefined);
    const requestId = e.requestId !== undefined ? e.requestId : (ctx ? ctx.requestId : undefined);
    // 'System' (the pre-existing, unchanged fallback for every other null-actor call site — an automatic
    // process acted, not a person) would be actively misleading for an Authentication event with no resolved
    // account: nobody and nothing "System" did anything — an unidentified visitor's login attempt failed.
    // Display-only distinction; the real actor is still correctly absent (no id, email or role fabricated).
    const noActorLabel = e.category === 'Authentication' ? 'Unknown' : 'System';
    await insertWithNextId(db.collection('activitylogs'), (nextId) => ({
      id: nextId,
      action,
      record,
      by: user ? user.name : noActorLabel,
      role: user ? user.role : noActorLabel,
      // Added 2026-08-27 (View-Only → Staff migration) so the Audit Trail can
      // scope Staff to their own records by a stable identifier rather than
      // by display name (which is not guaranteed unique). Entries logged
      // before this change have no `email` field — left as-is, a legitimate
      // historical record, not migrated/backfilled.
      email: user ? user.email : null,
      date: new Date().toLocaleString('en-US', {
        month: 'short', day: 'numeric', year: 'numeric',
        hour: '2-digit', minute: '2-digit'
      }),
      timestamp: new Date(),
      // The fields below are only ever present when a caller passes `extra` — an existing call site that
      // doesn't is completely unaffected (every property here is simply undefined, which the MongoDB driver
      // never writes as a key at all).
      category: e.category || inferAuditCategory(action, record),
      status: e.status || withAuditDefaults({ action }).status,
      targetType: e.targetType,
      targetId: e.targetId,
      details: e.details,
      ip,
      userAgent,
      requestId
    }));
  } catch (err) {
    // Deliberately unchanged from the pre-existing behavior every one of the other ~30 call sites already
    // relies on: fail OPEN (console-logged, never thrown) so a transient audit-write hiccup can never block
    // the real user action it's describing — including, now, login itself. This is a considered tradeoff,
    // not an oversight: failing closed on a MongoDB blip would turn a logging outage into a full outage of
    // every login in the building, which is a worse security posture than an occasional missed audit row.
    // See the chat response for this tradeoff spelled out for login specifically.
    console.error('logActivity error:', err.message);
  }
}

// Client IP for audit records AND for every IP-scope lockout key (services/loginLockoutService.js). `app.set
// ('trust proxy', 1)` (see near the top of this file) tells Express to trust exactly the one hop in front of
// it and parse `X-Forwarded-For` only up to that hop — req.ip then already resolves to the real originating
// client address rather than a header any client could forge by sending their own X-Forwarded-For directly.
//
// CF-Connecting-IP preferred over req.ip (2026-10, production lockout-bypass investigation): this app's
// production traffic passes through Cloudflare in front of Render, and Render's own front door adds a
// SECOND, internal hop after Cloudflare before reaching this process — so the real chain is
// "client, cloudflare-edge, render-internal" (3 entries), not the 1 hop trust proxy:1 assumes. req.ip
// (trust proxy:1's resolution) therefore came back as Render's own internal routing address, which changes
// between requests — proven directly from production logs: the SAME browser's OAuth-initiate and
// OAuth-callback requests, seconds apart, resolved to two different private 10.x.x.x addresses, and the
// real client's public IP (consistent across both) was sitting one hop further left in the raw header both
// times. That instability is exactly why IP-scope lockout failures were scattering across multiple keys for
// one real client instead of accumulating against one. Cloudflare's CF-Connecting-IP header is the fix:
// Cloudflare sets it at its own edge from the real TCP connection and overwrites any client-supplied value,
// so unlike counting X-Forwarded-For hops (which breaks again if Render's internal hop count ever changes),
// it is both stable and cannot be spoofed past Cloudflare. net.isIP(...) !== 0 validates it's a real
// address (not some other string) before trusting it. Falls through to the pre-existing trust-proxy
// resolution — unchanged below — for any request that doesn't carry it (local dev, tests, direct access).
//
// Normalized to plain IPv4 when a resolved address is the IPv4-mapped-IPv6 form (2026-10 lockout-bypass
// fix): Node/Cloudflare can represent the SAME real client as either "1.2.3.4" or "::ffff:1.2.3.4" depending
// on connection-level details outside this app's control — proven directly in this project's own environment
// (test/helpers.js's TEST_LOOPBACK_IPS lists all 3 forms ['::1', '::ffff:127.0.0.1', '127.0.0.1'] observed
// for ONE loopback connection). Without normalizing, services/loginLockoutService.js would key the SAME real
// IP's failures under two different strings, splitting what should be one shared lockout — reproduced
// directly: 5 failures recorded under "127.0.0.1" left "::ffff:127.0.0.1" reporting not-locked. Only a
// well-formed IPv4-mapped form is rewritten (net.isIPv4 validates the extracted octets, not just the string
// shape) — a genuine IPv6 address, or a missing value, passes through unchanged. Applied uniformly to BOTH
// the CF-Connecting-IP and the trust-proxy-resolved branches below (not just the latter) — CF-Connecting-IP
// is normally a clean dotted-quad or standard IPv6 form, but nothing about the header's contract rules out
// the same mapped-form variance req.ip already demonstrated, and this is a one-line guard against that exact
// class of bug recurring in a new place. trust proxy itself is untouched; this only canonicalizes values
// Express/Cloudflare already resolved.
function normalizeIpv4MappedIpv6(ip) {
  if (typeof ip !== 'string' || !ip) return null;
  const match = /^::ffff:(.+)$/i.exec(ip);
  return (match && net.isIPv4(match[1])) ? match[1] : ip;
}

function getClientIp(req) {
  const cfConnectingIp = req && req.headers && req.headers['cf-connecting-ip'];
  if (typeof cfConnectingIp === 'string') {
    const trimmed = cfConnectingIp.trim();
    if (net.isIP(trimmed) !== 0) return normalizeIpv4MappedIpv6(trimmed);
  }
  return normalizeIpv4MappedIpv6(req && req.ip);
}

// Capped to a sane length — User-Agent is client-supplied and unbounded; a hostile or malformed client
// sending a huge one should not be able to bloat an audit record.
function getClientUserAgent(req) {
  const ua = req && req.get && req.get('user-agent');
  return typeof ua === 'string' && ua ? ua.slice(0, 300) : null;
}

// A login attempt's own submitted identifier is safe to store (it's the attempt's input, not proof an account
// exists), but must never be more than a short, plain string — never the object a NoSQL-injection attempt
// would submit instead of a string, and never unbounded.
function safeLoginIdentifier(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 200) : null;
}

// Audit Trail visibility boundary: Administrator sees every record
// (unfiltered); Staff sees ONLY their own — enforced here at the query
// level (not just hidden in the UI) and reused by every Audit Trail data
// source (JSON, PDF, Excel) so none of them can drift out of sync.
function activityLogFilterFor(user) {
  if (user && user.role === 'Staff') return { email: user.email };
  return {};
}

/**
 * notifyUsers — shared helper for inserting one targeted notification per
 * recipient. Every notification-producing route in this file (request
 * decisions, document uploads, new-submission alerts, calendar events) reuses
 * this instead of re-deriving the next `id` and repeating the same insertOne
 * shape at each call site.
 * @param {object} db
 * @param {string[]} emails - target recipient emails (deduped, falsy entries dropped)
 * @param {object} payload - { module, tag, icon, color, title, desc, link, downloadLink }
 */
async function notifyUsers(db, emails, payload) {
  return notificationService.createNotification(db, {
    recipients: emails,
    ...(payload || {})
  });
}

// E-mail receipt to the person who just submitted a request, at the address they signed in with — e-mail only (the
// submitter has always been left out of the in-app broadcast about their own submission). In the background, never
// blocking the submission.
function emailSubmissionReceipt(user, payload) {
  if (!user || !user.email) return;
  emailService.sendNotificationEmails([user.email], payload).catch(err => console.error('receipt e-mail failed:', err.message));
}

// Reviewer broadcasts (REQUEST_REVIEWER_ROLES = Administrator + Staff) can't
// share one `link` — Administrator's review queue is /partnership-requests,
// but Staff's is /staff/requests, a different route the Administrator-shaped
// link 403s on. Groups the mixed reviewer list by role and sends one
// notifyUsers batch per role, each with that role's own resolved link
// (via prLinkForRole/drLinkForRole).
async function notifyReviewers(db, reviewers, payloadBase, linkForRole) {
  const emailsByRole = new Map();
  for (const u of reviewers) {
    if (!u.email) continue;
    if (!emailsByRole.has(u.role)) emailsByRole.set(u.role, []);
    emailsByRole.get(u.role).push(u.email);
  }
  for (const [role, emails] of emailsByRole) {
    await notifyUsers(db, emails, { ...payloadBase, link: linkForRole(role) });
  }
}

// ── REALTIME (Server-Sent Events) ─────────────────────────────────────────────
// Routes below carry announce('<topic>'): once the handler has answered SUCCESSFULLY (so the database change is already
// committed) the change is published to exactly the connected users allowed to know about it. See services/realtime.js
// for the transport rules. Events are small hints ({ id, status, action }); a page re-reads the data it shows through the
// normal RBAC-checked endpoints, so this channel can never show anyone more than they could already fetch.
const REQUEST_EVENT_ACTIONS = {           // [action, is it a status transition?]
  'POST /api/requests': ['created', true],
  'PATCH /api/requests/:id/edit': ['edited', false],
  'POST /api/requests/:id/submit': ['submitted', true],
  'DELETE /api/requests/:id': ['draftDeleted', false],
  'PATCH /api/requests/:id': ['reviewed', true],
  'POST /api/requests/:id/documents': ['documentAdded', false],
  'POST /api/partnerships/:id/renew-request': ['renewalRequested', true]
};
const DOCUMENT_REQUEST_EVENT_ACTIONS = {
  'POST /api/document-requests': ['created', true],
  'DELETE /api/document-requests/:id': ['deleted', false],
  'PATCH /api/document-requests/:id': ['statusChanged', true],
  'POST /api/document-requests/:id/documents': ['documentAdded', false]
};
const PARTNERSHIP_EVENT_ACTIONS = { 'POST': 'created', 'PATCH': 'updated', 'DELETE': 'deleted' };

// Who may know about a partnership change: the reviewers/registry managers, plus the accounts whose own APPROVED request
// is tied to that institution — the same ownership rule as GET /api/partnerships/mine.
async function partnershipAudience(db, institution) {
  const staff = realtime.audience.roles(REQUEST_REVIEWER_ROLES);
  if (!institution) return staff;
  const pattern = new RegExp('^' + String(institution).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i');
  const owners = await db.collection('requests').find({ status: 'Approved', isSubmission: { $ne: true }, institution: pattern }).project({ submittedByEmail: 1 }).toArray();
  return realtime.audience.merge(staff, realtime.audience.emails(owners.map(o => o.submittedByEmail)));
}

// Mirrors GET /api/calendarevents: Administrator sees every event; CIRL Staff also see an event with no recipient list, one
// that names them, or one they created; College Dean and Partners only see an event that names them or is for "All Users".
function calendarAudience(ev) {
  if (!ev) return realtime.audience.roles(['Administrator']);
  if (ev.forEveryone) return realtime.audience.all();
  const invited = [...(ev.recipientEmails || []), ...(ev.participantEmails || []), ...(ev.googleAttendeeEmails || []), ev.createdByEmail];
  const staffRoles = ['Administrator', 'Staff'];   // CIRL Staff see every event, like Administrator (2026-11-30)
  return realtime.audience.merge(realtime.audience.roles(staffRoles), realtime.audience.emails(invited));
}

async function publishChange(topic, req, body, prior) {
  if (!realtime.hasClients()) return;
  const db = getDb();
  const actor = req.session && req.session.user;
  const key = req.method + ' ' + (req.route && req.route.path);
  const paramId = parseInt(req.params && req.params.id, 10);
  const reviewers = realtime.audience.roles(REQUEST_REVIEWER_ROLES);

  if (topic === 'request') {
    const [action, isStatus] = REQUEST_EVENT_ACTIONS[key] || ['updated', false];
    const doc = body && body.request ? body.request : null;
    const owner = doc ? doc.submittedByEmail : (actor && actor.email);
    realtime.publish(isStatus ? 'request.statusChanged' : 'request.updated',
      { id: doc ? doc.id : paramId, status: doc ? doc.status : null, action, renewal: !!(doc && doc.isRenewal) },
      realtime.audience.merge(reviewers, realtime.audience.emails([owner])));
    // approving a renewal request extends the linked partnership
    if (key === 'PATCH /api/requests/:id' && doc && doc.status === 'Approved' && doc.isRenewal && doc.renewalPartnershipId) {
      realtime.publish('partnership.statusChanged', { id: doc.renewalPartnershipId, action: 'renewed' }, await partnershipAudience(db, doc.institution));
    }
  } else if (topic === 'documentRequest') {
    const [action, isStatus] = DOCUMENT_REQUEST_EVENT_ACTIONS[key] || ['updated', false];
    const doc = body && body.request ? body.request : null;
    const owner = doc ? doc.requestedByEmail : (actor && actor.email);
    realtime.publish(isStatus ? 'documentRequest.statusChanged' : 'documentRequest.updated',
      { id: doc ? doc.id : paramId, status: doc ? doc.status : null, action },
      realtime.audience.merge(reviewers, realtime.audience.emails([owner])));
  } else if (topic === 'partnership') {
    const doc = (body && body.partnership) || prior;
    const action = PARTNERSHIP_EVENT_ACTIONS[req.method] || 'updated';
    realtime.publish('partnership.updated', { id: doc ? doc.id : paramId, action },
      realtime.audience.merge(await partnershipAudience(db, doc && doc.inst), prior && prior.inst !== (doc && doc.inst) ? await partnershipAudience(db, prior.inst) : null));
    // "Add to Registry" from an approved request also finalises that request
    if (req.method === 'POST' && req.body && req.body.sourceRequestId) {
      const src = await db.collection('requests').findOne({ id: parseInt(req.body.sourceRequestId, 10) });
      if (src) realtime.publish('request.statusChanged', { id: src.id, status: src.status, action: 'convertedToRegistry', renewal: !!src.isRenewal },
        realtime.audience.merge(reviewers, realtime.audience.emails([src.submittedByEmail])));
    }
  } else if (topic === 'calendar') {
    if (key === 'POST /api/calendarevents/:id/join') {
      realtime.publish('calendar.updated', { id: paramId, action: 'joined' }, realtime.audience.merge(reviewers, realtime.audience.emails([actor && actor.email])));
    } else if (req.method === 'DELETE') {
      realtime.publish('calendar.deleted', { id: paramId }, calendarAudience(prior));
    } else {
      const id = body && body.event ? body.event.id : paramId;
      const ev = await db.collection('calendarevents').findOne({ id });
      realtime.publish('calendar.updated', { id, action: req.method === 'POST' ? 'created' : 'updated' }, calendarAudience(ev));
    }
  } else if (topic === 'document') {
    // Document Library visibility is own-uploads-only for Auth. Personnel/potential_partner (GET
    // /api/documents scopes by uploadedByEmail — see OWN_SCOPE_ROLES) — the live update follows the same
    // boundary for them: only the uploader's own open Library page needs to know one of ITS rows changed.
    // Administrator/Staff share one Document Library (2026-11) regardless of uploader, so they also get
    // this update even when they aren't the uploader — otherwise their shared view would only refresh
    // for whichever one of them happened to upload the file.
    const doc = body && body.document;
    if (doc && doc.uploadedByEmail) {
      realtime.publish('document.updated', { id: doc.id, action: req.method === 'POST' ? 'created' : 'updated' },
        realtime.audience.merge(realtime.audience.emails([doc.uploadedByEmail]), realtime.audience.roles(REQUEST_REVIEWER_ROLES)));
    }
  } else if (topic === 'notificationState' && actor) {
    const mine = realtime.audience.emails([actor.email]);
    if (req.method === 'DELETE') realtime.publish('notification.deleted', { id: paramId }, mine);
    else realtime.publish('notification.read', Number.isInteger(paramId) ? { id: paramId } : { all: true }, mine);
  }
}

/**
 * Route middleware. Wraps res.json so that, only when the handler answered successfully, the change is announced. `prior`
 * (optional) loads the record BEFORE the handler runs — needed when the handler deletes it and the audience depends on it.
 */
function announce(topic, opts = {}) {
  return async (req, res, next) => {
    let prior = null;
    if (opts.prior) { try { prior = await opts.prior(req); } catch (_) { /* audience falls back to the safe default */ } }
    const send = res.json.bind(res);
    res.json = (body) => {
      const out = send(body);
      if (res.statusCode < 400 && !(body && body.success === false)) {
        publishChange(topic, req, body, prior).catch(err => console.error('realtime announce failed:', err.message));
      }
      return out;
    };
    next();
  };
}
function priorPartnership(req) { return getDb().collection('partnerships').findOne({ id: parseInt(req.params.id, 10) }); }
function priorCalendarEvent(req) { return getDb().collection('calendarevents').findOne({ id: parseInt(req.params.id, 10) }); }

// A user's own new notification goes to that user only, in the same shape /api/notifications/mine returns it.
async function publishNewNotifications(db, docs) {
  if (!realtime.hasClients() || !docs.length) return;
  const users = await db.collection('users').find({ email: { $in: docs.map(d => d.targetEmail) } }).project({ email: 1, role: 1 }).toArray();
  const roleOf = new Map(users.map(u => [String(u.email).toLowerCase(), u.role]));
  for (const d of docs) {
    const [view] = withNotificationHref([d], roleOf.get(String(d.targetEmail).toLowerCase()));
    realtime.publish('notification.created', { notification: view }, realtime.audience.emails([d.targetEmail]));
  }
}
notificationService.setPublishNotificationsHandler(publishNewNotifications);

// GET /api/realtime/stream — the browser's EventSource. Signed-in users only; it is bound to the account that opened it
// (and the page says which account it believes it is, so a stale tab of another login is refused). It only ever RECEIVES.
app.get('/api/realtime/stream', (req, res) => {
  const user = req.session && req.session.user;
  if (!user) return res.status(401).json({ error: 'Your session has expired. Please sign in again.', code: 'UNAUTHENTICATED' });
  if (req.query.uid !== undefined && String(req.query.uid) !== String(user.id)) {
    return res.status(409).json({ error: 'This page belongs to a different sign-in.', code: 'USER_MISMATCH' });
  }
  realtime.connect(req, res, user);
});
realtime.setRevalidator(async (client) => {
  const dbUser = await getDb().collection('users').findOne({ id: client.user.id }, { projection: { status: 1, role: 1, email: 1 } });
  if (!dbUser || dbUser.status === 'Inactive' || dbUser.role !== client.user.role || dbUser.email !== client.user.email) return false;
  const stored = await new Promise(resolve => sessionStore.get(client.sessionID, (err, sess) => resolve(err ? { user: true } : sess)));
  return !!(stored && stored.user);
});

// documentLibraryService.shortDocType() classifies by matching words like
// "agreement"/"understanding" in a free-form OCR guess — short codes like
// "MOA"/"MOU" don't contain those words, so this expands them to a
// descriptive phrase first, keeping the Document Library entry correctly
// typed instead of always falling through to "Other".
const DOC_TYPE_LABELS = {
  MOA: 'Memorandum of Agreement',
  MOU: 'Memorandum of Understanding',
  LOI: 'Letter of Intent',
  JVA: 'Joint Venture Agreement',
  Accreditation: 'Accreditation'
};
function expandDocTypeLabel(shortCode) {
  return DOC_TYPE_LABELS[shortCode] || shortCode;
}

/**
 * Picks the right "Request Details" destination for a Partnership Request
 * notification based on the submitter's own role — Administrator has the
 * shared review modal (deep-linkable by id), while potential_partner and
 * Staff each only have their own plain request-tracking list (no
 * per-request modal exists there today), so those link at the page level.
 */
// ── Where a notification click goes ─────────────────────────────────────────────────────────────────────────
// A notification stores the link that was right for its recipient's role WHEN IT WAS CREATED. Clicking that
// stored link later went wrong whenever the route no longer suited the reader: an old "/calendar" link opened
// by CIRL Staff (requirePersonnel bounces them to their home = the Dashboard), a removed page such as
// /viewonly/request-access (404), a College Dean "partnership request" link (that role has no Partnership
// Request page any more) or a Partner "document request" link (Monitoring has no such table any more, so the
// click just landed on the Monitoring home). notificationHref() re-resolves the destination for the role that is
// actually reading it, from the stored link/module/tag, and only ever returns a page that role can open. The
// stored `link` is left untouched. It is derived from the caller's own notification only and contains nothing
// but an allow-listed path plus a numeric id, so it can neither point off-site nor at another user's request
// (the destination pages still authorize every record they load).
const NOTIFICATION_PAGES = {
  'Administrator': { fallback: '/notifications', dashboard: '/dashboard', requests: '/partnership-requests', calendar: '/calendar', monitoring: '/lifecycle' },
  'Staff': { fallback: '/staff/notifications', dashboard: '/staff/dashboard', requests: '/staff/requests', calendar: '/staff/calendar', monitoring: '/staff/lifecycle' },
  'Auth. Personnel': { fallback: '/personnel/monitoring', requests: '/personnel/requests', calendar: '/personnel/calendar', monitoring: '/personnel/monitoring' },
  'potential_partner': { fallback: '/partner/monitoring', requests: '/partner/requests', calendar: '/partner/calendar', monitoring: '/partner/monitoring' },
  // LAU (read-only Partnership Request monitoring): everything opens on its Monitoring page (the shared Requests page).
  'LAU': { fallback: '/lau/notifications', requests: '/lau/monitoring', monitoring: '/lau/monitoring', dashboard: '/lau/monitoring', calendar: '/lau/monitoring' }
};
const NOTIFICATION_LINK_KINDS = [
  [/^\/(?:staff\/|personnel\/|partner\/)?calendar$/, 'calendar'],
  [/^\/(?:partnership-requests|staff\/requests|personnel\/requests|partner\/requests|viewonly\/request-access)$/, 'requests'],
  [/^\/(?:lifecycle|registry|staff\/lifecycle|staff\/registry|personnel\/lifecycle|personnel\/monitoring|partner\/monitoring)$/, 'monitoring'],
  [/^\/(?:staff\/|personnel\/|partner\/)?dashboard$/, 'dashboard']
];
function notificationHref(role, n) {
  const pages = NOTIFICATION_PAGES[role];
  if (!pages || !n) return null;
  let path = '', params = new URLSearchParams();
  if (typeof n.link === 'string' && n.link.startsWith('/') && !n.link.startsWith('//') && !n.link.includes('\\')) {
    try { const u = new URL(n.link, 'http://internal.invalid'); path = u.pathname; params = u.searchParams; } catch (_) { /* unparseable: fall back to module/tag */ }
  }
  let kind = null;
  for (const [re, k] of NOTIFICATION_LINK_KINDS) if (re.test(path)) { kind = k; break; }
  // The notification's own module says what it is about. It fills in a missing/unknown link, and it also
  // overrides a link that points at a Dashboard (an old link, or another role's home) for a request/calendar item.
  const moduleKind = n.module === 'calendar' ? 'calendar'
    : (n.module === 'request' || n.module === 'requests') ? 'requests'
      : ['lifecycle', 'registry'].includes(n.module) ? 'monitoring'
        : n.module === 'dashboard' ? 'dashboard' : null;
  if (!kind || (kind === 'dashboard' && moduleKind && moduleKind !== 'dashboard')) kind = moduleKind || kind;
  const rawId = params.get('id');
  const id = rawId && /^\d+$/.test(rawId) ? rawId : null;
  if (kind === 'calendar') return pages.calendar + (id ? '?id=' + id : '');
  // College Activities (2026-11-30) live in a Monitoring tab for both the Dean and CIRL.
  if (params.get('tab') === 'activities' && role !== 'potential_partner' && role !== 'LAU') return pages.monitoring + '?tab=activities' + (id ? '&id=' + id : '');

  // Partnership (pr), Document (dr) or College (cdr) request — from the link's own marker, else the
  // notification's tag. 'cdr' added 2026-11 (College Requests gained its own ?open=cdr&id= deep link on
  // every role's Requests page) — before this, a 'cdr' marker fell through the pr/dr-only check below,
  // got reset to null, and this function returned the bare Requests page with no query string at all,
  // silently dropping the tab+id for every role's own College Request notifications (Administrator,
  // Staff and College Dean alike — confirmed pre-existing for Administrator before this fix too).
  let reqKind = params.get('open') || params.get('type');
  if (reqKind !== 'pr' && reqKind !== 'dr' && reqKind !== 'cdr') reqKind = /partnership/i.test(n.tag || '') ? 'pr' : /document/i.test(n.tag || '') ? 'dr' : /college/i.test(n.tag || '') ? 'cdr' : null;
  if ((kind === 'requests' || kind === 'monitoring') && reqKind) {
    if ((role === 'Administrator' || role === 'Staff') && id) return pages.requests + '?open=' + reqKind + '&id=' + id;
    if (role === 'LAU') return id && reqKind === 'pr' ? pages.requests + '?open=pr&id=' + id : pages.requests;
    if (role === 'Auth. Personnel' && id) {
      if (reqKind === 'cdr') return pages.requests + '?open=cdr&id=' + id;           // College Requests tab on this Dean's own Requests page
      return reqKind === 'dr' ? pages.monitoring + '?type=dr&id=' + id : pages.monitoring;   // no Partnership Request page for College Dean
    }
    if (role === 'potential_partner') {
      if (reqKind === 'dr') return pages.requests + '?tab=dr';                       // MOA/MOU submissions live on the Requests page itself
      if (id) return pages.monitoring + '?type=pr&id=' + id;
    }
  }
  if (kind === 'requests') return pages.requests;
  if (kind === 'monitoring') return pages.monitoring;
  // Administrator and CIRL Staff still have a real Dashboard; College Dean and Partner do not (Monitoring is their home)
  if (kind === 'dashboard') return pages.dashboard || pages.monitoring;
  return pages.fallback;
}
// Very important notifications are shown with a red flag (header bell and Notifications page), for every role:
// anything marked red ("danger": expired agreements, rejected / declined requests, cancelled events, critical items) and
// the "expiring soon" partnership reminders. Routine updates (new request, approved, awaiting approval…) are not
// flagged. A notification can also be flagged explicitly by saving it with `priority: true`.
function isPriorityNotification(n) {
  if (!n) return false;
  if (n.priority === true) return true;
  if (n.color === 'danger') return true;
  return n.module === 'lifecycle' && n.color === 'warning';
}

function withNotificationHref(docs, role) {
  return docs.map(d => ({ ...d, href: notificationHref(role, d), priority: isPriorityNotification(d) }));
}

function prLinkForRole(role, id) {
  if (role === 'Administrator') return '/partnership-requests?open=pr&id=' + id;
  // potential_partner's own request tracking moved from the Requests page onto
  // Monitoring (2026-07-23) — the Requests page now only holds the submission
  // forms, not a history table to highlight a row in. `type=pr` disambiguates
  // from a Document Request's `id`, since the two collections' ids are not
  // unique with respect to each other.
  if (role === 'potential_partner') return '/partner/monitoring?type=pr&id=' + id;
  // Staff can no longer submit new Partnership Requests (2026-08-27) but may
  // still have historical ones from before that change, and also reviews
  // everyone else's (REQUEST_REVIEWER_ROLES) — both land on the same
  // Administrator-shaped review page at a Staff-scoped route, so it needs
  // the same open=pr deep-link param or the modal never opens.
  if (role === 'Staff') return '/staff/requests?open=pr&id=' + id;
  // Auth. Personnel's tracking moved from the Requests page onto its own
  // Monitoring page (2026-07-25), matching the potential_partner convention
  // above — the Requests page now only holds the submission forms.
  if (role === 'Auth. Personnel') return '/personnel/monitoring?type=pr&id=' + id;
  if (role === 'LAU') return '/lau/monitoring?open=pr&id=' + id;
  return '/partnership-requests?open=pr&id=' + id;
}

// Same per-role deep-link resolution as prLinkForRole, for Document Request
// notifications. potential_partner gained Document Requests 2026-07-22, and
// its tracking also lives on Monitoring (never a page of its own).
function drLinkForRole(role, id) {
  if (role === 'Administrator') return '/partnership-requests?open=dr&id=' + id;
  // Partner document requests are MOA/MOU submissions, tracked nowhere but the Requests page itself
  if (role === 'potential_partner') return '/partner/requests?tab=dr';
  // Staff never submits Document Requests (requireRequester excludes Staff)
  // but does review them as a REQUEST_REVIEWER_ROLES member, same
  // Staff-scoped review route as prLinkForRole's Staff branch above.
  if (role === 'Staff') return '/staff/requests?open=dr&id=' + id;
  // Auth. Personnel is the only other role that submits Document Requests
  // — tracking lives on their Monitoring page (2026-07-25), matching the
  // potential_partner convention above.
  return '/personnel/monitoring?type=dr&id=' + id;
}

// ── LIFECYCLE AUTOMATION — status computation & notification generation ──────
// computeStatusFromEnd/LIFECYCLE_EXPIRING_WINDOW_DAYS now live in
// services/partnershipStatus.js (required near the top of this file) so the
// new strategicAnalyticsService can reuse the identical rule rather than
// duplicating it — this is the SINGLE authoritative status rule for every
// part of the app that computes a status rather than reading one already
// stored (Reports & Analytics, the Dashboard widget, this file's hourly
// lifecycle job, and every client-side computeStatus/computeEditStatus/
// computeRenewStatus in lifecycle-gridjs.init.js and registry-gridjs.init.js).
const LIFECYCLE_CHECK_INTERVAL_MS = parseInt(process.env.LIFECYCLE_CHECK_INTERVAL_MS, 10) || 60 * 60 * 1000; // hourly by default

/**
 * Recomputes every partnership's status from its end date and creates a
 * notification the first time a record newly becomes Expiring Soon or Expired.
 * `lastNotifiedStatus` (stored on the partnership doc) prevents re-notifying on
 * every run for a record that's already been flagged and hasn't changed since —
 * it's cleared once the partnership returns to Active (e.g. after a renewal),
 * so a future re-expiry notifies again.
 */
async function recomputePartnershipStatuses(db) {
  const partnerships = await db.collection('partnerships').find({}).toArray();
  const toNotify = [];

  for (const p of partnerships) {
    const newStatus = computeStatusFromEnd(p.end);
    if (!newStatus) continue;

    const updates = {};
    if (newStatus !== p.status) updates.status = newStatus;

    if (newStatus === 'Active') {
      if (p.lastNotifiedStatus) updates.lastNotifiedStatus = null;
    } else if (p.lastNotifiedStatus !== newStatus) {
      updates.lastNotifiedStatus = newStatus;
      toNotify.push({ partnership: p, status: newStatus });
    }

    if (Object.keys(updates).length) {
      await db.collection('partnerships').updateOne({ id: p.id }, { $set: updates });
    }
  }

  if (toNotify.length) {
    // 2026-11 (notification-email audit): this block used to ALSO insert one un-targeted (no targetEmail)
    // notification doc per item directly via insertManyWithNextId(), bypassing notifyUsers/
    // notificationService.createNotification entirely — no email, and no targetEmail for any bell query to
    // ever match, so these rows were pure dead weight sitting in the collection. The loop below already
    // creates the real, correctly-addressed (and emailed) notification for every reviewer; removed the
    // redundant raw insert rather than leaving two divergent paths for the same event.
    for (const item of toNotify) {
      const isExpired = item.status === 'Expired';
      await notifyUsers(db, ADMIN_NOTIFY_ROLES, {
        module: 'lifecycle',
        tag: 'Lifecycle',
        icon: isExpired ? 'ri-close-circle-line' : 'ri-alarm-warning-line',
        color: isExpired ? 'danger' : 'warning',
        title: isExpired ? `Partnership Expired: ${item.partnership.inst}` : `Partnership Expiring Soon: ${item.partnership.inst}`,
        desc: isExpired
          ? `The agreement with ${item.partnership.inst}${item.partnership.country ? ' (' + item.partnership.country + ')' : ''} expired on ${item.partnership.end}. Renewal or archival action is needed.`
          : `The agreement with ${item.partnership.inst}${item.partnership.country ? ' (' + item.partnership.country + ')' : ''} is expiring on ${item.partnership.end}. Consider initiating renewal.`,
        link: '/lifecycle'
      });
    }

    const expiredCount = toNotify.filter(t => t.status === 'Expired').length;
    const expiringCount = toNotify.length - expiredCount;
    await logActivity(db, null, 'EDIT',
      `Automatic lifecycle check: ${toNotify.length} partnership(s) flagged (${expiringCount} newly expiring, ${expiredCount} newly expired)`, { category: 'Partnership', status: 'success' });
  }

  return toNotify.length;
}

// ── PARTNERSHIP EXPIRATION EMAIL NOTIFICATION ENGINE ─────────────────────────
// 2026-11 (Email Delivery Check follow-up): replaced the old 90/60/30/15-day milestones PLUS a daily
// reminder for the final 15 days with a fixed, explicit milestone list — each one, including 0 (the day
// it expires), is sent exactly once per partnership (checkPartnershipExpirationNotifications's own
// {partnershipId, endKey, milestone} dedup key below is unchanged and already enforces that). No more
// daily repeats.
const EXPIRATION_MILESTONES = [90, 30, 15, 7, 3, 1, 0];

function isExpirationNotificationDay(daysRemaining) {
  if (typeof daysRemaining !== 'number' || isNaN(daysRemaining)) return false;
  return EXPIRATION_MILESTONES.includes(daysRemaining);
}

function calculateDaysRemaining(endStr, now = new Date()) {
  const parsedEnd = parseLocalDate(endStr, false);
  if (!parsedEnd) return null;
  const todayMidnight = parseLocalDate(now, false);
  if (!todayMidnight) return null;
  return Math.round((parsedEnd.getTime() - todayMidnight.getTime()) / (24 * 60 * 60 * 1000));
}

async function getPartnershipEmailRecipients(db, partnership) {
  const reviewers = await db.collection('users').find({
    role: { $in: ADMIN_NOTIFY_ROLES },
    status: { $ne: 'Inactive' }
  }, { projection: { email: 1 } }).toArray();

  const recipientEmails = new Set(reviewers.map(u => u.email).filter(Boolean));

  if (partnership.partnerEmail) {
    recipientEmails.add(partnership.partnerEmail);
  }

  if (partnership.coordinator && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(partnership.coordinator.trim())) {
    recipientEmails.add(partnership.coordinator.trim());
  }

  if (partnership.inst) {
    const pattern = new RegExp('^' + String(partnership.inst).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i');
    const owners = await db.collection('requests').find(
      { status: 'Approved', isSubmission: { $ne: true }, institution: pattern },
      { projection: { submittedByEmail: 1 } }
    ).toArray();
    for (const o of owners) {
      if (o.submittedByEmail) recipientEmails.add(o.submittedByEmail);
    }
  }

  return [...recipientEmails]
    .map(e => String(e).trim().toLowerCase())
    .filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
}

function formatExpirationEmailPayload(partnership, daysRemaining) {
  const instName = partnership.inst || 'Partnership';
  const type = partnership.type || 'MOA/MOU';
  const natures = Array.isArray(partnership.nature) ? partnership.nature.join(', ') : (partnership.nature || 'N/A');
  const endDate = partnership.end || 'N/A';

  let title = '';
  let desc = '';
  let urgency = 'Notice';

  if (daysRemaining === 0) {
    urgency = 'Final Notice';
    title = `[Final Notice] Partnership Expires Today: ${instName}`;
    desc = `The ${type} agreement with ${instName} (${partnership.country ? partnership.country + ' · ' : ''}Nature: ${natures}) reaches its final expiration date TODAY (${endDate}). Immediate action is required for renewal or archival.`;
  } else if (daysRemaining <= 15) {
    // 2026-11: renamed from "Daily Reminder" — these milestones (15/7/3/1) each fire once, never daily.
    urgency = 'Urgent Milestone';
    title = `[Urgent: ${daysRemaining} Day${daysRemaining === 1 ? '' : 's'} Remaining] Partnership Expiring: ${instName}`;
    desc = `The ${type} agreement with ${instName} (${partnership.country ? partnership.country + ' · ' : ''}Nature: ${natures}) will expire in ${daysRemaining} day${daysRemaining === 1 ? '' : 's'} on ${endDate}. Please finalize renewal or archival before then.`;
  } else {
    urgency = 'Milestone Alert';
    title = `[Milestone Alert: ${daysRemaining} Days Remaining] Partnership Expiring Soon: ${instName}`;
    desc = `The ${type} agreement with ${instName} (${partnership.country ? partnership.country + ' · ' : ''}Nature: ${natures}) is approaching expiration in ${daysRemaining} days on ${endDate}. Please review the agreement and initiate renewal discussions if applicable.`;
  }

  const link = '/lifecycle?q=' + encodeURIComponent(instName);

  return {
    title,
    desc,
    link,
    tag: `Partnership Expiration · ${urgency}`,
    institution: instName,
    partnershipId: partnership.id,
    type,
    nature: natures,
    expirationDate: endDate,
    daysRemaining,
    urgency
  };
}

async function checkPartnershipExpirationNotifications(db, nowOverride = null, filter = {}) {
  const now = nowOverride ? new Date(nowOverride) : new Date();
  const query = { status: { $ne: 'Inactive' }, ...filter };
  const partnerships = await db.collection('partnerships').find(query).toArray();

  let sentBatches = 0;
  const todayStr = parseLocalDate(now, false).toISOString().slice(0, 10);

  for (const p of partnerships) {
    if (!p.end) continue;
    const daysRemaining = calculateDaysRemaining(p.end, now);
    if (daysRemaining === null || daysRemaining < 0) continue;

    if (!isExpirationNotificationDay(daysRemaining)) continue;

    const endKey = String(p.end).trim();

    const existing = await db.collection('partnership_expiration_notifications').findOne({
      partnershipId: p.id,
      endKey,
      milestone: daysRemaining
    });

    if (existing) continue;

    const recipients = await getPartnershipEmailRecipients(db, p);
    if (!recipients.length) continue;

    const payload = formatExpirationEmailPayload(p, daysRemaining);

    await notifyUsers(db, recipients, {
      module: 'lifecycle',
      tag: payload.tag || 'Partnership Expiration',
      icon: daysRemaining === 0 ? 'ri-close-circle-line' : 'ri-alarm-warning-line',
      color: daysRemaining === 0 ? 'danger' : (daysRemaining <= 15 ? 'warning' : 'info'),
      title: payload.title,
      desc: payload.desc,
      link: payload.link
    });

    await db.collection('partnership_expiration_notifications').insertOne({
      partnershipId: p.id,
      endKey,
      milestone: daysRemaining,
      sentDate: todayStr,
      sentAt: new Date(),
      recipients,
      payload: {
        title: payload.title,
        desc: payload.desc,
        daysRemaining,
        link: payload.link
      }
    });

    sentBatches++;
  }

  return sentBatches;
}

app.checkPartnershipExpirationNotifications = checkPartnershipExpirationNotifications;
app.calculateDaysRemaining = calculateDaysRemaining;
app.isExpirationNotificationDay = isExpirationNotificationDay;
app.formatExpirationEmailPayload = formatExpirationEmailPayload;
app.getPartnershipEmailRecipients = getPartnershipEmailRecipients;

async function runLifecycleCheck() {
  try {
    const db = getDb();
    const count = await recomputePartnershipStatuses(db);
    if (count > 0) console.log(`✓ Lifecycle check: ${count} new notification(s) generated.`);
    const emailBatches = await checkPartnershipExpirationNotifications(db);
    if (emailBatches > 0) console.log(`✓ Expiration email check: ${emailBatches} notification batch(es) sent.`);
  } catch (err) {
    console.error('❌ Lifecycle check failed:', err.message);
  }
  // Document Library <-> Drive reconciliation (2026-11, pragmatic periodic-sync scope) — piggybacks on this
  // same hourly tick/startup-catch-up rather than its own separate timer, and is independently try/caught so
  // a Drive outage can never break the (unrelated) partnership lifecycle checks above, or vice versa. A
  // no-op, not an error, when Drive isn't connected (runDriveSync() returns { ok:false, reason:'not_connected' }).
  try {
    const db = getDb();
    const result = await driveSyncService.runDriveSync(db);
    if (result.ok && (result.foldersSeen || result.filesSeen || result.conflicts.length || result.errors.length)) {
      console.log(`✓ Drive sync: ${result.filesSeen} file(s), ${result.foldersSeen} folder(s) reconciled` +
        (result.conflicts.length ? `, ${result.conflicts.length} conflict(s)` : '') +
        (result.errors.length ? `, ${result.errors.length} error(s)` : '') + '.');
    }
  } catch (err) {
    console.error('❌ Drive sync failed:', err.message);
  }
}

// Manual trigger (admin only) — lets an admin force a check immediately instead
// of waiting for the next scheduled run; also used to validate the feature.
app.post('/api/lifecycle/recompute', requireAdmin, async (req, res) => {
  try {
    const db = getDb();
    const count = await recomputePartnershipStatuses(db);
    const emailBatches = await checkPartnershipExpirationNotifications(db);
    res.json({ success: true, notificationsCreated: count, expirationEmailsSent: emailBatches });
  } catch (err) {
    console.error('❌ Lifecycle recompute error:', err);
    res.status(500).json({ error: 'Unable to recompute partnership statuses right now. Please try again.' });
  }
});

app.get('/api/activitylogs', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const docs = await db.collection('activitylogs')
      .find(activityLogFilterFor(req.session.user))
      .sort({ _id: -1 })
      .toArray();
    res.json(docs.map(withAuditDefaults));
  } catch (err) {
    console.error('❌ Activity logs list error:', err);
    res.status(500).json({ error: 'Unable to load the audit trail right now. Please try again.' });
  }
});

// ── NOTIFICATIONS ─────────────────────────────────────────────────────────────
// NOTE: the public POST /api/activitylogs and POST /api/notifications routes
// that used to live here were removed 2026-07-18 (Roadmap v2, Phase A1) — both
// were requireAuth-only, spread req.body into the inserted document with zero
// validation, and had zero frontend callers, making them pure forgery vectors
// (any authenticated user could fabricate audit-log entries or notifications
// targeted at anyone). Real activity-log writes still go through the trusted
// server-side logActivity() helper; real notification writes still go through
// the lifecycle/approval code paths. See docs/SYSTEM_AUDIT_2026-07-16.md.

// Marks only the current user's own targeted notifications as read. Every
// role uses this same route now — Administrator/Auth. Personnel's frontend
// (administrator/notifications.ejs) was repointed here from the old,
// unscoped /markallread (removed 2026-07-18, see docs/SYSTEM_AUDIT_2026-07-16.md).
app.patch('/api/notifications/markallread/mine', requireAuth, announce('notificationState'), async (req, res) => {
  try {
    const db = getDb();
    const email = req.session.user ? req.session.user.email : '';
    await db.collection('notifications').updateMany(await myNotificationsFilter(db, req.session.user), { $set: { unread: false } });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Mark notifications read error:', err);
    res.status(500).json({ error: 'Unable to update notifications right now. Please try again.' });
  }
});

// Every role, including Administrator/Auth. Personnel, may only act on a
// notification actually addressed to them (targetEmail match) — no role gets
// a blanket-access exception.
function canActOnNotification(user, notif) {
  return !!notif && notif.targetEmail === user.email;
}

// Every real caller (admin/personnel/partner notification views) only ever
// sends { unread: false } — that's the entire canonical schema for this route.
const NOTIFICATION_PATCH_FIELDS = { unread: 'boolean' };

app.patch('/api/notifications/:id', requireAuth, announce('notificationState'), async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const unknown = Object.keys(req.body).filter(k => !(k in NOTIFICATION_PATCH_FIELDS));
    if (unknown.length) {
      console.warn('⚠️ Notification update rejected — unknown field(s):', unknown.join(', '));
      return res.status(400).json({ error: 'Something went wrong updating this notification. Please try again.' });
    }
    if (req.body.unread !== undefined && typeof req.body.unread !== 'boolean') {
      return res.status(400).json({ error: 'Something went wrong updating this notification. Please try again.' });
    }

    const db = getDb();
    const notif = await db.collection('notifications').findOne({ id });
    if (!notif) return res.status(404).json({ error: 'This notification could not be found.' });
    if (!canActOnNotification(req.session.user, notif)) {
      return res.status(403).json({ error: 'You do not have permission to update this notification.' });
    }
    const fields = {};
    if (req.body.unread !== undefined) fields.unread = req.body.unread;
    if (Object.keys(fields).length === 0) {
      return res.status(400).json({ error: 'No valid fields to update.' });
    }
    await db.collection('notifications').updateOne({ id }, { $set: fields });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Notification update error:', err);
    res.status(500).json({ error: 'Unable to update the notification right now. Please try again.' });
  }
});

app.delete('/api/notifications/:id', requireAuth, announce('notificationState'), async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const notif = await db.collection('notifications').findOne({ id });
    if (!notif) return res.status(404).json({ error: 'This notification could not be found.' });
    if (!canActOnNotification(req.session.user, notif)) {
      return res.status(403).json({ error: 'You do not have permission to delete this notification.' });
    }
    await db.collection('notifications').deleteOne({ id });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Notification delete error:', err);
    res.status(500).json({ error: 'Unable to delete the notification right now. Please try again.' });
  }
});

// ── CALENDAR EVENTS ───────────────────────────────────────────────────────────
// Explicit allowlist mirroring the real fields the calendar UI actually sends
// (views/administrator/calendar.ejs: the Add/Edit modal, drag-move, and
// drag-resize handlers) — closes the id-mass-assignment gap (Roadmap v2 Phase
// A2, docs/SYSTEM_AUDIT_2026-07-16.md) the same way PARTNERSHIP_FIELDS already
// does for partnerships: never spread req.body directly into an insert/$set.
const CALENDAR_EVENT_FIELDS = ['title', 'start', 'end', 'allDay', 'className', 'location', 'description', 'eventType'];
function pickCalendarEventFields(body) {
  const safe = {};
  for (const f of CALENDAR_EVENT_FIELDS) {
    if (body[f] !== undefined) safe[f] = body[f];
  }
  return safe;
}

// ── Calendar meetings: participants, invitations and attendance (2026-09-20) ──
// A CIPRMS calendar event of the "Meeting" type that has invited participants
// is a meeting people can JOIN. What is stored per event, beyond the fields
// the calendar UI has always saved:
//   participantEmails   every CIPRMS user invited (in-app notification +
//                       calendar visibility + the right to Join). Present
//                       only when someone was invited.
//   googleAttendeeEmails the subset with a valid address — the Google Calendar
//                       attendees. (Google rejects a whole event for one bad
//                       address, so invalid ones are reported and left out.)
//   inviteSkipped       who was NOT e-mailed and why, shown to the Administrator.
//   googleEventKey      a stable Google event id chosen up front, so a retried
//                       create can never produce a second Google event.
//   googleEventId / googleOrganizerEmail / googleSyncStatus — the sync result.
//   attendance[]        who actually joined, with the SERVER's join time.
const meetingTime = require('./services/meetingTime');

const CALENDAR_RECIPIENT_ROLES = ['Administrator', 'Auth. Personnel', 'potential_partner', 'Staff'];

function canManageCalendarRole(user) {
  return !!user && (user.role === 'Administrator' || user.role === 'Staff');
}

// Only the Meeting event type (the default) takes attendance — a "Renewal" or
// "Expiry / Deadline" marker with recipients is a reminder, not something to join.
function isMeetingEvent(ev) {
  return !ev.className || String(ev.className).includes('bg-primary-subtle');
}

function unionEmails(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const email of Array.isArray(list) ? list : []) {
      const key = meetingTime.emailKey(email);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(email);
    }
  }
  return out;
}

// Everyone invited to an event. Events created before this feature only have
// recipientEmails / googleAttendeeEmails, so those are honoured as a fallback.
function eventParticipantList(ev) {
  if (Array.isArray(ev.participantEmails)) return ev.participantEmails;
  return unionEmails(ev.recipientEmails, ev.googleAttendeeEmails);
}
function eventParticipantKeys(ev) {
  return new Set(eventParticipantList(ev).map(meetingTime.emailKey).filter(Boolean));
}

function attendanceRecordFor(ev, email) {
  const key = meetingTime.emailKey(email);
  return (Array.isArray(ev.attendance) ? ev.attendance : []).find(a => a.emailKey === key) || null;
}

// What the signed-in user needs to render the Join control. `startsAt`, `endsAt`
// and `serverNow` come from the server: the browser only shows Join while the
// meeting is on (start ≤ now < end, by the server's clock), and the server
// re-checks both bounds on the actual Join request, so a wrong device clock can
// neither unlock nor block a join. The Meet link itself is never in here — it
// is only handed out by the Join request, and only while the meeting is on.
// Administrator and CIRL Staff facilitate the meetings, so they can join any Meeting event even when they were not
// invited to it; everyone else must be an invited participant. `facilitator` marks a join allowed only by role.
function meetingJoinAccess(ev, user) {
  if (eventParticipantKeys(ev).has(meetingTime.emailKey(user.email))) return { allowed: true, facilitator: false };
  if (canManageCalendarRole(user)) return { allowed: true, facilitator: true };
  return { allowed: false, facilitator: false };
}

function buildMyInvite(ev, user, now) {
  if (!isMeetingEvent(ev)) return null;
  const access = meetingJoinAccess(ev, user);
  if (!access.allowed) return { invited: false };
  const win = meetingTime.eventJoinWindow(ev);
  const record = attendanceRecordFor(ev, user.email);
  return {
    invited: true,
    facilitator: access.facilitator,
    joined: !!record,
    joinedAt: record ? new Date(record.joinedAt).toISOString() : null,
    joinedAtDisplay: record ? meetingTime.formatDateTimeInTz(new Date(record.joinedAt)) : null,
    lastAccessAt: record ? new Date(record.lastAccessAt || record.joinedAt).toISOString() : null,
    startsAt: win ? win.start.toISOString() : null,
    endsAt: win ? win.end.toISOString() : null,
    serverNow: now.toISOString(),
    canJoinNow: !!win && now >= win.start && now < win.end,
    timeZone: meetingTime.appTimeZone()
  };
}

// Invitee lists, attendance and Google identifiers are only for the people who
// manage the calendar (Administrator/Staff). Everyone else gets the event plus
// their OWN invitation state — a Partner must not receive every other invited
// user's e-mail address just by loading the calendar.
const CALENDAR_EVENT_PRIVATE_FIELDS = [
  'recipientEmails', 'googleAttendeeEmails', 'participantEmails', 'attendance', 'inviteSkipped',
  'googleEventKey', 'googleSyncStatus', 'googleSyncError', 'googleOrganizerEmail', 'googleHtmlLink',
  'clientRequestId', 'createdByEmail'
];
function calendarEventView(ev, user, now) {
  const view = { ...ev, myInvite: buildMyInvite(ev, user, now) };
  // The Google Meet address is only released by the Join request while the meeting is on — the feed never carries it,
  // not even to the people who manage the calendar.
  delete view.googleMeetLink;
  if (canManageCalendarRole(user)) {
    view.participantCount = eventParticipantKeys(ev).size;
    // Invited people who joined — a facilitator who joined without an invitation is not counted against the invite list.
    const invitedKeys = eventParticipantKeys(ev);
    view.joinedCount = (Array.isArray(ev.attendance) ? ev.attendance : []).filter(a => invitedKeys.has(a.emailKey)).length;
    delete view.attendance;
    delete view.clientRequestId;
  } else {
    for (const f of CALENDAR_EVENT_PRIVATE_FIELDS) delete view[f];
  }
  return view;
}

// Visibility: Administrators see every event (full oversight). Every other
// role only sees events that either name them as a recipient or were never
// scoped to specific recipients in the first place — events predating this
// feature, and events created with no/"all" recipients, carry no
// `recipientEmails` field at all, so they stay visible to everyone exactly as
// before (closes the "existing calendar functionality unaffected" requirement).
//
// College Dean and Partners are stricter: an event with no recipient list is NOT for them. They only see an event that
// names them (recipient / participant / Google attendee) or one explicitly created for "All Users" (forEveryone).
const INVITE_ONLY_CALENDAR_ROLES = ['Auth. Personnel', 'potential_partner'];
function calendarFeedFilter(user) {
  // CIRL Staff (2026-11-30): same full view as Administrator — Staff get the same notifications as Administrator,
  // so every event they are told about must also be on their calendar.
  if (user.role === 'Administrator' || user.role === 'Staff') return {};
  if (INVITE_ONLY_CALENDAR_ROLES.includes(user.role)) {
    const mine = [...new Set([user.email, meetingTime.emailKey(user.email)].filter(Boolean))];
    return {
      $or: [
        { forEveryone: true },
        { recipientEmails: { $in: mine } },
        { participantEmails: { $in: mine } },
        { googleAttendeeEmails: { $in: mine } },
        { createdByEmail: { $in: mine } }
      ]
    };
  }
  // ...plus the events the caller CREATED. CIRL Staff manage the calendar but are not the recipients of a
  // meeting they scope to other people, so without this their own event vanished from their calendar the
  // moment the feed reloaded (paging to another month, or a refresh) — after showing as a phantom until then.
  // ...plus every Meeting event (isMeetingEvent: no type, or the Meeting type): CIRL Staff facilitate the meetings
  // and can join any of them, invited or not, so they must be able to see them to click Join.
  return {
    $or: [
      { recipientEmails: { $exists: false } }, { recipientEmails: user.email }, { createdByEmail: user.email },
      { className: { $in: [null, ''] } }, { className: { $regex: 'bg-primary-subtle' } }
    ]
  };
}
app.get('/api/calendarevents', requireAuth, async (req, res) => {
  try {
    const db = getDb();
    const user = req.session.user;
    const filter = calendarFeedFilter(user);
    const docs = await db.collection('calendarevents').find(filter).toArray();
    const now = new Date();
    res.json(docs.map(d => calendarEventView(d, user, now)));
  } catch (err) {
    console.error('❌ Calendar events list error:', err);
    res.status(500).json({ error: 'Unable to load calendar events right now. Please try again.' });
  }
});

/**
 * Resolves the "recipients" the Administrator picked when creating a
 * calendar event into the concrete people invited. `recipients` is an array
 * mixing role tokens (from CALENDAR_RECIPIENT_ROLES, or 'all') and/or
 * individual user emails — a user selected both by role and individually only
 * ends up once. Returns:
 *   users        the CIPRMS users invited (de-duplicated, case-insensitively)
 *   emails       their addresses — drives notifications, visibility and Join
 *   googleEmails the subset that is a valid address (lower-cased) — the Google
 *                Calendar attendees, so no invalid or duplicate entry is sent
 *   invalid      everyone who could NOT be e-mailed, with the reason, so the
 *                Administrator is told instead of it failing silently
 * Nothing the client sends is trusted as a person: an individual entry must
 * match a registered user, otherwise it is reported as invalid.
 */
async function resolveCalendarParticipants(db, recipients) {
  // mentionedEmails: valid addresses mentioned by the admin that are NOT registered
  // CIPRMS users — they still receive a Google Calendar invite and a direct e-mail
  // notification even though they have no in-app account.
  const result = { users: [], emails: [], googleEmails: [], mentionedEmails: [], invalid: [] };
  if (!Array.isArray(recipients) || !recipients.length) return result;
  let users = [];
  if (recipients.includes('all')) {
    // "All Users" only ever reaches active accounts — an Inactive/deactivated
    // user can't log in to see the notification anyway.
    users = await db.collection('users').find({ status: 'Active' }).toArray();
  } else {
    const roles = recipients.filter(r => CALENDAR_RECIPIENT_ROLES.includes(r));
    const requested = [...new Set(recipients
      .filter(r => typeof r === 'string' && !CALENDAR_RECIPIENT_ROLES.includes(r))
      .map(r => r.trim()).filter(Boolean))];
    // Only Active users receive in-app notifications — Inactive accounts cannot log in to see them.
    if (roles.length) users.push(...await db.collection('users').find({ role: { $in: roles }, status: 'Active' }).toArray());
    if (requested.length) {
      const lookup = [...new Set([...requested, ...requested.map(meetingTime.emailKey)])];
      const found = await db.collection('users').find({ email: { $in: lookup } }).toArray();
      users.push(...found);
      const foundKeys = new Set(found.map(u => meetingTime.emailKey(u.email)));
      for (const r of requested) {
        if (!foundKeys.has(meetingTime.emailKey(r))) {
          // If the admin typed a valid e-mail address for someone not yet in CIPRMS,
          // treat them as an external invitee: Google Calendar invite + direct e-mail.
          if (meetingTime.isValidEmail(r)) {
            const key = meetingTime.emailKey(r);
            if (!result.googleEmails.includes(key)) {
              result.mentionedEmails.push(r);
              result.emails.push(r);
              result.googleEmails.push(key);
            }
          } else {
            result.invalid.push({ name: null, email: r, role: null, reason: 'Not a registered CIPRMS user and not a valid e-mail address' });
          }
        }
      }
    }
  }
  const seen = new Set(result.googleEmails.map(k => k)); // pre-seed with external emails already added
  for (const u of users) {
    const key = meetingTime.emailKey(u.email);
    if (!key) {
      result.invalid.push({ name: u.name || null, email: '', role: u.role || null, reason: 'No email address on file' });
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    result.users.push({ name: u.name, email: u.email, role: u.role });
    result.emails.push(u.email);
    if (meetingTime.isValidEmail(u.email)) result.googleEmails.push(key);
    else result.invalid.push({ name: u.name || null, email: u.email, role: u.role || null, reason: 'Email address is not valid, so no Google Calendar invitation can be sent to it' });
  }
  return result;
}

function newGoogleEventKey() {
  // Google event ids: 5–1024 chars, lowercase a–v and 0–9 only.
  return 'ciprms' + crypto.randomBytes(12).toString('hex');
}

function mergeSkipped(existing, added) {
  const seen = new Set();
  const out = [];
  for (const s of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(added) ? added : [])]) {
    const key = meetingTime.emailKey(s.email) || ('name:' + s.name);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

// Server-side validation of the fields the calendar UI sends. Only the fields
// actually present in the request are checked, so renaming a legacy event that
// already has a bad end time is not blocked.
// Only applied to POST (creating a brand-new event) — never to PATCH. Editing/dragging/resizing an ALREADY-EXISTING
// event (including one that has since become historical) keeps its existing, unrestricted business rules: an
// Administrator correcting a past event's notes, attendee list, or even its recorded time must still work exactly as
// before. A calendar-DATE comparison (not an exact instant) is used for all-day events, so "schedule an all-day
// event for today" is never rejected just because today's 00:00 has already gone by.
//
// "Already passed" means the event is OVER, not merely started: when an end time is given, only the END is checked
// against now — a meeting logged a few minutes after it actually began (start in the recent past, end still ahead)
// is a normal, legitimate thing to create (this is also how the existing "Join opens once a meeting has started"
// feature and its tests deliberately create a currently-in-progress meeting), and must not be rejected. Only a
// point-in-time entry with no end time at all falls back to comparing its start.
function isNewEventInThePast(fields) {
  const zone = meetingTime.appTimeZone();
  if (fields.allDay) {
    const startDateOnly = meetingTime.eventDateOnly(fields.start, zone);
    const todayOnly = meetingTime.eventDateOnly(new Date().toISOString(), zone);
    return !!(startDateOnly && todayOnly && startDateOnly < todayOnly);
  }
  const now = new Date();
  if (fields.end) {
    const end = meetingTime.eventEndInstant(fields, zone);
    return !!(end && end < now);
  }
  const start = meetingTime.eventStartInstant(fields, zone);
  return !!(start && start < now);
}

function validateCalendarEventFields(fields, merged) {
  if ('title' in fields && (typeof fields.title !== 'string' || !fields.title.trim())) return 'Event title is required.';
  if ('title' in fields && fields.title.length > 200) return 'Event title is too long (200 characters maximum).';
  if ('start' in fields || 'end' in fields || 'allDay' in fields) {
    const start = meetingTime.eventStartInstant(merged);
    if (!start) return 'A valid start date/time is required.';
    if (!merged.allDay && merged.end) {
      const end = meetingTime.eventEndInstant(merged);
      if (!end) return 'The end time is not valid.';
      if (end < start) return 'The end time cannot be before the start time.';
    }
  }
  return null;
}

// Deep-link straight to the event on whichever calendar page the recipient's
// role actually has (mirrors prLinkForRole's per-role navigation for
// Partnership Request notifications) so a click opens the event detail modal
// immediately instead of landing on a blank calendar.
// CIRL Staff receive the same calendar notifications as Administrator (2026-11-30): when an event notifies at least
// one Administrator (they were invited, or the event was updated/cancelled), every active Staff account is told too —
// except whoever made the change, and anyone already on the list.
async function cirlStaffAlsoNotified(db, emails, actorEmail) {
  const list = (emails || []).filter(Boolean);
  if (!list.length) return [];
  const keys = new Set(list.map(e => meetingTime.emailKey(e)));
  const hasAdmin = await db.collection('users').countDocuments({ role: 'Administrator', email: { $in: [...new Set([...list, ...keys])] } });
  if (!hasAdmin) return [];
  const actor = meetingTime.emailKey(actorEmail || '');
  const staff = await db.collection('users').find({ role: 'Staff', status: { $ne: 'Inactive' } }, { projection: { email: 1, role: 1 } }).toArray();
  return staff.filter(u => u.email && !keys.has(meetingTime.emailKey(u.email)) && meetingTime.emailKey(u.email) !== actor);
}

async function notifyCalendarParticipants(db, entry, users, actorName, mentionedEmails, actorEmail) {
  users = [...users, ...await cirlStaffAlsoNotified(db, users.map(u => u.email), actorEmail)];
  const roleOfEmail = new Map(users.map(u => [u.email, u.role]));
  const CALENDAR_LINK_BY_ROLE = {
    'Administrator': '/calendar?id=' + entry.id,
    'Auth. Personnel': '/personnel/calendar?id=' + entry.id,
    'potential_partner': '/partner/calendar?id=' + entry.id,
    'Staff': '/staff/calendar?id=' + entry.id
  };
  const emailsByLink = new Map();
  for (const u of users) {
    const link = CALENDAR_LINK_BY_ROLE[roleOfEmail.get(u.email)] || '/calendar';
    if (!emailsByLink.has(link)) emailsByLink.set(link, []);
    emailsByLink.get(link).push(u.email);
  }
  const basePayload = {
    module: 'calendar',
    tag: 'Calendar',
    icon: 'ri-calendar-event-line',
    color: 'primary',
    title: `New event: ${entry.title}`,
    desc: `${actorName} scheduled "${entry.title}"${entry.location ? ' at ' + entry.location : ''}.`
  };
  for (const [link, emails] of emailsByLink) {
    await notifyUsers(db, emails, { ...basePayload, link });
  }
  // External invitees (mentioned by admin but not registered in CIPRMS) — e-mail only,
  // no in-app notification since they have no CIPRMS account.
  const external = Array.isArray(mentionedEmails) ? mentionedEmails.filter(Boolean) : [];
  if (external.length) {
    emailService.sendNotificationEmails(external, {
      ...basePayload,
      link: null,
      desc: `${actorName} scheduled "${entry.title}"${entry.location ? ' at ' + entry.location : ''}. This event was created in CIPRMS at Camarines Sur Polytechnic Colleges (CIRL).`
    }).catch(err => console.error('calendar external invite e-mail failed:', err.message));
  }
}

// Plain-language result of a Google Calendar attempt, returned to the UI so an
// Administrator sees whether invitation e-mails were actually requested.
function describeGoogleSync(sync) {
  if (sync.ok) return { google: 'sent', error: null };
  if (sync.error === 'not_connected') {
    return { google: 'not_connected', error: 'Google Calendar is not connected, so no invitation e-mails were sent. An Administrator can connect it under Settings → Integrations.' };
  }
  if (sync.error === 'invalid_start') return { google: 'failed', error: 'The event has no valid start time to send to Google Calendar.' };
  return { google: 'failed', error: sync.error || 'Google Calendar rejected the request.' };
}

async function recordGoogleSyncOnEvent(db, ev, sync) {
  const set = sync.ok
    ? { googleSyncStatus: 'sent', googleSyncError: null }
    : { googleSyncStatus: sync.error === 'not_connected' ? 'not_connected' : 'failed', googleSyncError: describeGoogleSync(sync).error };
  if (sync.ok && sync.googleEventId) set.googleEventId = sync.googleEventId;
  if (sync.ok && sync.organizerEmail) set.googleOrganizerEmail = sync.organizerEmail;
  if (sync.ok && sync.htmlLink) set.googleHtmlLink = sync.htmlLink;
  if (sync.ok && sync.meetLink) set.googleMeetLink = sync.meetLink;
  await db.collection('calendarevents').updateOne({ id: ev.id }, { $set: set });
  Object.assign(ev, set);
}

function invitationSummary(ev, extra) {
  return {
    invited: eventParticipantList(ev).length,
    googleAttendees: Array.isArray(ev.googleAttendeeEmails) ? ev.googleAttendeeEmails.length : 0,
    google: ev.googleSyncStatus || (ev.googleEventId ? 'sent' : 'not_attempted'),
    error: ev.googleSyncError || null,
    skipped: Array.isArray(ev.inviteSkipped) ? ev.inviteSkipped : [],
    ...(extra || {})
  };
}

// The calendar itself is a shared institutional calendar, viewable by every
// authenticated role (see GET above, requireAuth) — but only Administrator
// or Staff may create/edit/delete entries (requireStaffAccess on this route
// and PATCH/DELETE below; Auth. Personnel and potential_partner stay
// view-only). Corrected 2026-07-29 (RBAC matrix audit,
// docs/SYSTEM_AUDIT_2026-07-16.md): this comment previously said
// "Administrator/Auth. Personnel", which never matched the actual gate on
// any of the three routes. Broadened 2026-09-14 from requireAdmin to
// requireStaffAccess (Administrator OR Staff) so Staff gets full Calendar
// parity with Administrator, reusing the exact same create/edit/delete path
// and the same shared Google Calendar integration — no second implementation.
app.post('/api/calendarevents', requireStaffAccess, announce('calendar'), async (req, res) => {
  try {
    const db = getDb();
    const fields = pickCalendarEventFields(req.body);
    // A new event needs a title and a valid start; validate every time field.
    const invalid = validateCalendarEventFields({ title: fields.title === undefined ? '' : fields.title, start: null, end: null, allDay: null }, fields);
    if (invalid) return res.status(400).json({ error: invalid });
    // New meetings/events cannot be created in the past (Asia/Manila / APP_TIMEZONE) — server-side authoritative,
    // checked here regardless of what any client-side check already did. Never applied to PATCH (see
    // isNewEventInThePast's own comment) — an existing event that has since become historical stays fully editable.
    if (isNewEventInThePast(fields)) {
      return res.status(400).json({ error: 'This date/time has already passed. Please choose a future date and time.' });
    }

    // One token per Save / palette drop, generated by the browser. A repeated
    // request for the SAME action (double click, retry, a doubled callback)
    // returns the event already created instead of inserting a second one.
    const clientRequestId = typeof req.body.clientRequestId === 'string' && /^[\w-]{8,64}$/.test(req.body.clientRequestId)
      ? req.body.clientRequestId : null;
    const duplicateResponse = async () => {
      const prior = await db.collection('calendarevents').findOne(clientRequestId ? { clientRequestId } : naturalKeyFilter);
      return prior ? res.json({ success: true, duplicate: true, event: calendarEventView(prior, req.session.user, new Date()), invitations: invitationSummary(prior) }) : null;
    };
    // A caller that sends no token (a script, an older page) is still not allowed to create the very same
    // event twice in a burst: same creator + title + start within a few seconds is the same Save.
    const naturalKeyFilter = { createdByEmail: req.session.user.email, title: fields.title, start: fields.start, createdAt: { $gte: new Date(Date.now() - 5000).toISOString() } };
    if (await duplicateResponse()) return;

    // Recipients are only meaningful at creation time — only the users
    // selected here are notified, per the recipient-targeting requirement.
    // No recipients selected (2026-11-29 notification scoping fix): the event is INTERNAL — it used to fall back
    // to "All Users", which notified (and showed the event to) every Partner and College Dean for meetings that
    // were never theirs. Now only CIRL (Administrator + Staff) is notified/invited, and never the creator about
    // their own event. "All Users" must be picked explicitly to reach everyone.
    const pickedRecipients = (Array.isArray(req.body.recipients) && req.body.recipients.length) ? req.body.recipients : null;
    const rawRecipients = pickedRecipients || [];
    let participants = await resolveCalendarParticipants(db, pickedRecipients || ['Administrator', 'Staff']);
    if (!pickedRecipients) {
      const me = meetingTime.emailKey(req.session.user.email);
      participants = {
        ...participants,
        users: participants.users.filter(u => meetingTime.emailKey(u.email) !== me),
        emails: participants.emails.filter(e => meetingTime.emailKey(e) !== me),
        googleEmails: participants.googleEmails.filter(k => k !== me)
      };
    }
    const targetEmails = participants.emails;
    // "All Users" (or no recipients picked at all) means the event is public/
    // system-wide — only a genuinely narrowed selection (specific roles
    // and/or specific individuals, not "all") restricts who can see it.
    const isScoped = Array.isArray(rawRecipients) && rawRecipients.length && !rawRecipients.includes('all');
    const base = {
      ...fields,
      ...(isScoped ? { recipientEmails: targetEmails } : {}),
      // Explicit "All Users" marker: College Dean and Partners only see unscoped events that carry it
      // (an event created with no recipients at all is internal, not for them).
      ...(Array.isArray(rawRecipients) && rawRecipients.includes('all') ? { forEveryone: true } : {}),
      // Every invited CIPRMS user (visibility for a scoped event is
      // recipientEmails; this is the always-populated "who was invited" list
      // that the Join control and the attendance view rely on).
      ...(targetEmails.length ? { participantEmails: targetEmails } : {}),
      // Separate from recipientEmails (which drives CIPRMS's own visibility
      // filter above, and is deliberately absent for "all users" events) —
      // this is the STABLE attendee list Google Calendar sync uses on every
      // future edit, captured once here regardless of whether the event was
      // scoped or public. Without this, an "All Users" event's Google
      // attendees would silently be wiped on its first edit, since
      // recipientEmails never existed on that doc to fall back to.
      ...(participants.googleEmails.length ? { googleAttendeeEmails: participants.googleEmails, googleEventKey: newGoogleEventKey() } : {}),
      ...(participants.invalid.length ? { inviteSkipped: participants.invalid } : {}),
      ...(clientRequestId ? { clientRequestId } : {}),
      createdByEmail: req.session.user.email,
      createdAt: new Date().toISOString()
    };

    let entry = null;
    for (let attempt = 0; attempt < 5 && !entry; attempt++) {
      const last = await db.collection('calendarevents').find({}).sort({ id: -1 }).limit(1).toArray();
      const candidate = { id: last.length ? (last[0].id || 0) + 1 : 1, ...base };
      try {
        await db.collection('calendarevents').insertOne(candidate);
        entry = candidate;
      } catch (err) {
        if (!err || err.code !== 11000) throw err;
        if (clientRequestId && await duplicateResponse()) return; // lost a race with the identical request
        // otherwise another event took this id in the same instant — retry with a fresh one
      }
    }
    if (!entry) throw new Error('Could not allocate an id for the new event.');

    await notifyCalendarParticipants(db, entry, participants.users, req.session.user.name, participants.mentionedEmails, req.session.user.email);

    // Google Calendar sync (2026-08-02) — best-effort, alongside (not instead
    // of) the in-app notification above. Only attempted when there's a real
    // recipient list to invite; never blocks or fails the event's own save —
    // if the org hasn't connected Google Calendar, or the API call fails, the
    // CIPRMS event still exists exactly as it did before this feature. Google
    // itself e-mails the invitation (sendUpdates: 'all'), from the connected
    // organizer account.
    let invitations;
    if (participants.googleEmails.length) {
      const sync = await googleCalendarService.createGoogleEvent(db, entry, participants.googleEmails);
      await recordGoogleSyncOnEvent(db, entry, sync);
      invitations = invitationSummary(entry);
    } else {
      if (targetEmails.length) {
        entry.googleSyncStatus = 'no_valid_attendees';
        await db.collection('calendarevents').updateOne({ id: entry.id }, { $set: { googleSyncStatus: 'no_valid_attendees' } });
      }
      invitations = invitationSummary(entry);
    }

    // Same shape as the calendar feed (adds participantCount/joinedCount/myInvite), so the page can show
    // the invitation panel for a just-created event without a reload.
    res.json({ success: true, event: calendarEventView(entry, req.session.user, new Date()), invitations });
  } catch (err) {
    console.error('❌ Calendar event create error:', err);
    res.status(500).json({ error: 'Unable to create the calendar event right now. Please try again.' });
  }
});

app.patch('/api/calendarevents/:id', requireStaffAccess, announce('calendar'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid event id.' });
  try {
    const db = getDb();
    const existing = await db.collection('calendarevents').findOne({ id });
    if (!existing) return res.status(404).json({ error: 'Event not found.' });

    const fields = pickCalendarEventFields(req.body);
    const invalid = validateCalendarEventFields(fields, { ...existing, ...fields });
    if (invalid) return res.status(400).json({ error: invalid });
    const set = { ...fields };
    const unset = {};

    let addedGoogleAttendees = false;
    let removedGoogleAttendees = false;
    let newlyInvited = [];
    let patchParticipants = null;
    const rawRecipients = Array.isArray(req.body.recipients) ? req.body.recipients : [];
    // Two shapes, both opt-in on what the request actually sends:
    // - recipientsReplace: true (2026-11 two-step Edit wizard, see calendar.ejs's showEdit()/showStep(2)) —
    //   `recipients` is the COMPLETE desired audience. Computed exactly like a brand-new event's audience
    //   (POST /api/calendarevents above), then $set (never unioned) onto participantEmails/recipientEmails/
    //   googleAttendeeEmails, so someone removed from the picker actually stops being an attendee — the
    //   plain-additive branch below can only ever grow the list, never shrink it.
    // - otherwise (drag/resize via saveMove(), and any other existing caller): attendees can only be ADDED,
    //   exactly as before this feature — untouched, so nothing already relying on "recipients omitted/empty
    //   leaves the attendee list alone" can regress.
    if (req.body.recipientsReplace === true) {
      const p = await resolveCalendarParticipants(db, rawRecipients);
      patchParticipants = p;
      const already = eventParticipantKeys(existing);
      newlyInvited = p.users.filter(u => !already.has(meetingTime.emailKey(u.email)));

      const beforeGoogle = new Set((existing.googleAttendeeEmails || []).map(meetingTime.emailKey));
      const afterGoogleSet = new Set(p.googleEmails);
      addedGoogleAttendees = p.googleEmails.some(e => !beforeGoogle.has(e));
      removedGoogleAttendees = [...beforeGoogle].some(e => !afterGoogleSet.has(e));

      set.participantEmails = p.emails; // replace outright — [] is valid (every recipient removed)
      set.googleAttendeeEmails = p.googleEmails; // replace outright — [] clears every Google attendee
      if (rawRecipients.includes('all')) {
        set.forEveryone = true;
        unset.recipientEmails = '';
      } else if (rawRecipients.length) {
        set.recipientEmails = p.emails;
        unset.forEveryone = '';
      } else {
        // Nobody selected at all — matches POST's own "isScoped" false case: no recipientEmails, no
        // forEveryone. The event becomes effectively unscoped/internal, same as creating one with no recipients.
        unset.recipientEmails = '';
        unset.forEveryone = '';
      }
      if (p.googleEmails.length && !existing.googleEventId && !existing.googleEventKey) set.googleEventKey = newGoogleEventKey();
      if (p.invalid.length) set.inviteSkipped = p.invalid; else unset.inviteSkipped = '';
    } else if (rawRecipients.length) {
      // Attendees can be ADDED to an existing meeting (never silently replaced):
      // the new people are notified, added to the Google event, and Google
      // e-mails them the invitation.
      const p = await resolveCalendarParticipants(db, rawRecipients);
      patchParticipants = p;
      if (p.emails.length || p.invalid.length) {
        const already = eventParticipantKeys(existing);
        newlyInvited = p.users.filter(u => !already.has(meetingTime.emailKey(u.email)));
        set.participantEmails = unionEmails(eventParticipantList(existing), p.emails);
        if (Array.isArray(existing.recipientEmails)) set.recipientEmails = unionEmails(existing.recipientEmails, p.emails);
        const googleEmails = meetingTime.uniqueValidEmails([...(existing.googleAttendeeEmails || []), ...p.googleEmails]);
        if (googleEmails.length) set.googleAttendeeEmails = googleEmails;
        const before = new Set((existing.googleAttendeeEmails || []).map(meetingTime.emailKey));
        addedGoogleAttendees = p.googleEmails.some(e => !before.has(e));
        if (googleEmails.length && !existing.googleEventId && !existing.googleEventKey) set.googleEventKey = newGoogleEventKey();
        if (p.invalid.length) set.inviteSkipped = mergeSkipped(existing.inviteSkipped, p.invalid);
      }
    }
    if (!Object.keys(set).length && !Object.keys(unset).length) return res.status(400).json({ error: 'No valid fields to update.' });

    const updateOps = {};
    if (Object.keys(set).length) updateOps.$set = set;
    if (Object.keys(unset).length) updateOps.$unset = unset;
    await db.collection('calendarevents').updateOne({ id }, updateOps);
    const updated = await db.collection('calendarevents').findOne({ id });
    if (!updated) return res.status(404).json({ error: 'Event not found.' });
    // Notify newly-added CIPRMS users and newly-mentioned external emails
    const existingAttendeeKeys = new Set((existing.googleAttendeeEmails || []));
    const newMentioned = patchParticipants
      ? patchParticipants.mentionedEmails.filter(e => !existingAttendeeKeys.has(meetingTime.emailKey(e)))
      : [];
    if (newlyInvited.length || newMentioned.length) await notifyCalendarParticipants(db, updated, newlyInvited, req.session.user.name, newMentioned, req.session.user.email);

    // Notify existing participants if schedule details (title, start, end, location) changed. Reads the
    // post-update attendee list (not the pre-update `existing` one) minus this call's own newlyInvited, so
    // someone a replace-edit just removed is correctly excluded — they are no longer an attendee of this
    // event and must not be told its schedule changed. For the plain-additive branch this is exactly
    // equivalent to the old existing-list computation, since that branch only ever grows the attendee list.
    const scheduleChanged = ['title', 'start', 'end', 'location'].some(k => k in fields);
    if (scheduleChanged) {
      const newlyInvitedSet = new Set((newlyInvited || []).map(u => meetingTime.emailKey(u.email)));
      const existingAttendees = eventParticipantList(updated).filter(e => !newlyInvitedSet.has(meetingTime.emailKey(e)));
      existingAttendees.push(...(await cirlStaffAlsoNotified(db, eventParticipantList(updated), req.session.user.email)).map(u => u.email));
      if (existingAttendees.length) {
        const actorName = req.session && req.session.user ? req.session.user.name : 'CIRL Staff';
        await notifyUsers(db, existingAttendees, {
          module: 'calendar',
          tag: 'Calendar',
          icon: 'ri-calendar-todo-line',
          color: 'warning',
          title: `Event Updated: ${updated.title}`,
          desc: `${actorName} updated the event "${updated.title}"${updated.start ? ' (Schedule: ' + updated.start + ')' : ''}${updated.location ? ' at ' + updated.location : ''}.`,
          link: '/calendar'
        });
      }
    }

    // Google Calendar sync — an edit or a drag updates the SAME Google event
    // (patched by its id, never re-inserted), and Google e-mails the attendees
    // the change (sendUpdates: 'all'). Uses googleAttendeeEmails (the stable
    // attendee list), never recipientEmails — the latter is absent entirely
    // for "all users" events and would otherwise silently wipe every attendee
    // off the Google event. Best-effort, same as create (see POST above).
    // removedGoogleAttendees also triggers a sync (new, 2026-11): without it, removing every attendee of a
    // meeting whose schedule/title/location didn't otherwise change would never reach Google at all. The
    // `attendees.length || updated.googleEventId` guard still lets an already-synced event's attendee list be
    // patched down to empty (updateGoogleEvent has no empty-attendees restriction — only the create-fallback
    // path for a never-yet-synced event genuinely needs at least one attendee to insert anything).
    const googleRelevant = ['title', 'start', 'end', 'allDay', 'location', 'description'].some(k => k in fields) || addedGoogleAttendees || removedGoogleAttendees;
    const attendees = updated.googleAttendeeEmails || [];
    if (googleRelevant && (attendees.length || updated.googleEventId) && (updated.googleEventId || updated.googleEventKey)) {
      const sync = await googleCalendarService.syncGoogleEvent(db, updated, attendees);
      await recordGoogleSyncOnEvent(db, updated, sync);
    }

    res.json({ success: true, event: calendarEventView(updated, req.session.user, new Date()), invitations: invitationSummary(updated) });
  } catch (err) {
    console.error('❌ Calendar event update error:', err);
    res.status(500).json({ error: 'Unable to update the calendar event right now. Please try again.' });
  }
});

app.delete('/api/calendarevents/:id', requireStaffAccess, announce('calendar', { prior: priorCalendarEvent }), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid event id.' });
  try {
    const db = getDb();
    const existing = await db.collection('calendarevents').findOne({ id });
    if (existing && existing.googleEventId) {
      await googleCalendarService.deleteGoogleEvent(db, existing.googleEventId);
    }
    await db.collection('calendarevents').deleteOne({ id });
    if (existing) {
      const attendees = eventParticipantList(existing).slice();
      attendees.push(...(await cirlStaffAlsoNotified(db, attendees, req.session.user.email)).map(u => u.email));
      if (attendees.length) {
        const actorName = req.session && req.session.user ? req.session.user.name : 'CIRL Staff';
        await notifyUsers(db, attendees, {
          module: 'calendar',
          tag: 'Calendar',
          icon: 'ri-calendar-close-line',
          color: 'danger',
          title: `Event Cancelled: ${existing.title}`,
          desc: `${actorName} cancelled the event "${existing.title}"${existing.start ? ' originally scheduled for ' + existing.start : ''}.`,
          link: '/calendar'
        });
      }
    }
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Calendar event delete error:', err);
    res.status(500).json({ error: 'Unable to delete the calendar event right now. Please try again.' });
  }
});

// Join a meeting. Everything that matters comes from the server, never the
// request: who is joining (the session, re-read from the database), whether
// they were invited (the stored participant list), when the meeting starts
// (the stored event, in the application timezone) and WHEN they joined (the
// server clock at the moment of this call). The request body is ignored, so a
// tampered timestamp, user id, role or event time has nothing to act on.
app.post('/api/calendarevents/:id/join', requireAuth, announce('calendar'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid event id.' });
  try {
    const db = getDb();
    const user = await db.collection('users').findOne({ email: req.session.user.email });
    if (!user) return res.status(403).json({ error: 'Account not found.' });
    const ev = await db.collection('calendarevents').findOne({ id });
    if (!ev || !isMeetingEvent(ev)) return res.status(404).json({ error: 'Meeting not found.' });

    const key = meetingTime.emailKey(user.email);
    if (!meetingJoinAccess(ev, user).allowed) {  // invited participants, plus Administrator / CIRL Staff as facilitators
      return res.status(403).json({ error: 'You are not an invited participant of this meeting.' });
    }
    const win = meetingTime.eventJoinWindow(ev);
    if (!win) return res.status(409).json({ error: 'This meeting has no valid start time.' });
    const now = new Date();
    if (now < win.start) {
      return res.status(403).json({
        error: 'This meeting has not started yet. You can join when it starts.',
        code: 'MEETING_NOT_STARTED',
        startsAt: win.start.toISOString(),
        endsAt: win.end.toISOString(),
        serverNow: now.toISOString()
      });
    }
    if (now >= win.end) {
      return res.status(403).json({
        error: 'This meeting has ended.',
        code: 'MEETING_ENDED',
        startsAt: win.start.toISOString(),
        endsAt: win.end.toISOString(),
        serverNow: now.toISOString()
      });
    }

    // Atomic and duplicate-proof: the filter only matches while nobody with
    // this address has an attendance entry yet, so any number of simultaneous
    // or repeated clicks record exactly one join — the first. `joinedAt` is
    // that first join and is never touched again; `lastAccessAt` starts equal
    // to it and is advanced below on every later click, so a person who opens
    // the meeting again hours later is reflected without ever duplicating or
    // moving their original join time. `source` records how this attendance
    // entry was created — today that is always this in-app button, the only
    // join event CIPRMS can actually observe (see the 2026-10-08 Google Meet
    // access tracking investigation: the integration's OAuth scope is
    // calendar.events only, so a participant who opens the meeting straight
    // from the Google Calendar invitation e-mail or the raw Meet link never
    // reaches this server at all and cannot be recorded here) — kept as its
    // own field rather than assumed so a future, separately-scoped detection
    // method can add its own value without reshaping this record.
    const result = await db.collection('calendarevents').updateOne(
      { id, 'attendance.emailKey': { $ne: key } },
      { $push: { attendance: { email: user.email, emailKey: key, userId: user.id, name: user.name, role: user.role, joinedAt: now, lastAccessAt: now, source: 'cirl-button' } } }
    );
    if (result.modifiedCount === 0) {
      // Already joined earlier: this is a later open of the same meeting, not a new join — advance only
      // lastAccessAt (arrayFilters targets this one attendee's entry so nobody else's record is touched).
      await db.collection('calendarevents').updateOne(
        { id },
        { $set: { 'attendance.$[a].lastAccessAt': now } },
        { arrayFilters: [{ 'a.emailKey': key }] }
      );
    }
    const fresh = await db.collection('calendarevents').findOne({ id });

    // The Google Meet room the person is sent to. Google can attach it a moment after the event is created, so when
    // none is stored yet it is read from the Google event now (and kept). No link is not an error: the attendance is
    // recorded either way and the page tells the person there is no Meet room to open.
    let meetLink = fresh.googleMeetLink || null;
    if (!meetLink && fresh.googleEventId) {
      meetLink = await googleCalendarService.getGoogleMeetLink(db, fresh.googleEventId);
      if (meetLink) await db.collection('calendarevents').updateOne({ id }, { $set: { googleMeetLink: meetLink } });
    }
    res.json({ success: true, alreadyJoined: result.modifiedCount === 0, meetLink, myInvite: buildMyInvite(fresh, user, new Date()) });
  } catch (err) {
    console.error('❌ Meeting join error:', err);
    res.status(500).json({ error: 'Unable to record your attendance right now. Please try again.' });
  }
});

// Administrator/Staff attendance view: every invited participant, with the
// server-recorded join time formatted in the application timezone (so it
// reads the same whatever the viewer's browser timezone is). "Invitation" and
// "Attendance" are separate columns on purpose — being invited (or e-mailed an
// invitation) is not the same as having joined.
app.get('/api/calendarevents/:id/attendance', requireStaffAccess, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid event id.' });
  try {
    const db = getDb();
    const ev = await db.collection('calendarevents').findOne({ id });
    if (!ev) return res.status(404).json({ error: 'Event not found.' });

    const invited = eventParticipantList(ev);
    const lookup = [...new Set([...invited, ...invited.map(meetingTime.emailKey)])];
    const users = lookup.length ? await db.collection('users').find({ email: { $in: lookup } }).toArray() : [];
    const userByKey = new Map(users.map(u => [meetingTime.emailKey(u.email), u]));
    const googleKeys = new Set((ev.googleAttendeeEmails || []).map(meetingTime.emailKey));
    const emailed = !!ev.googleEventId;

    const participants = invited.map(email => {
      const u = userByKey.get(meetingTime.emailKey(email));
      const record = attendanceRecordFor(ev, email);
      const joinedAt = record ? new Date(record.joinedAt) : null;
      // lastAccessAt falls back to joinedAt for attendance recorded before this field existed, so an older
      // record never reads as "last accessed" before it was even first joined.
      const lastAccessAt = record ? new Date(record.lastAccessAt || record.joinedAt) : null;
      return {
        name: u ? u.name : email,
        role: u ? displayRoleName(u.role) : '—',
        email,
        invitation: emailed && googleKeys.has(meetingTime.emailKey(email)) ? 'Emailed via Google Calendar' : 'In-app only',
        status: record ? 'Joined' : 'Not Joined',
        source: record ? (record.source || 'cirl-button') : null,
        joinedAt: joinedAt ? joinedAt.toISOString() : null,
        joinedAtDisplay: joinedAt ? meetingTime.formatTimeInTz(joinedAt) : null,
        joinedDateDisplay: joinedAt ? meetingTime.formatDateTimeInTz(joinedAt) : null,
        lastAccessAt: lastAccessAt ? lastAccessAt.toISOString() : null,
        // Only worth a second display string when it actually differs from the first join — a single click
        // has nothing new to say beyond "Time Joined".
        lastAccessDisplay: lastAccessAt && joinedAt && lastAccessAt.getTime() !== joinedAt.getTime() ? meetingTime.formatDateTimeInTz(lastAccessAt) : null
      };
    }).sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name));

    // Administrator / CIRL Staff who joined as facilitators without being invited: listed after the invitees, and
    // not counted in the invited/joined summary.
    const invitedKeys = new Set(invited.map(meetingTime.emailKey));
    const facilitators = (Array.isArray(ev.attendance) ? ev.attendance : [])
      .filter(a => !invitedKeys.has(a.emailKey))
      .map(a => {
        const joinedAt = new Date(a.joinedAt);
        const lastAccessAt = new Date(a.lastAccessAt || a.joinedAt);
        return {
          name: a.name || a.email,
          role: displayRoleName(a.role) || '—',
          email: a.email,
          invitation: 'Facilitator (not invited)',
          status: 'Joined',
          source: a.source || 'cirl-button',
          facilitator: true,
          joinedAt: joinedAt.toISOString(),
          joinedAtDisplay: meetingTime.formatTimeInTz(joinedAt),
          joinedDateDisplay: meetingTime.formatDateTimeInTz(joinedAt),
          lastAccessAt: lastAccessAt.toISOString(),
          lastAccessDisplay: lastAccessAt.getTime() !== joinedAt.getTime() ? meetingTime.formatDateTimeInTz(lastAccessAt) : null
        };
      });

    const start = meetingTime.eventStartInstant(ev);
    res.json({
      event: {
        id: ev.id, title: ev.title, location: ev.location || '', isMeeting: isMeetingEvent(ev),
        startsAt: start ? start.toISOString() : null,
        startsAtDisplay: start ? meetingTime.formatDateTimeInTz(start) : null
      },
      timeZone: meetingTime.appTimeZone(),
      serverNow: new Date().toISOString(),
      summary: { invited: participants.length, joined: participants.filter(p => p.status === 'Joined').length },
      google: { status: ev.googleSyncStatus || (ev.googleEventId ? 'sent' : 'not_attempted'), error: ev.googleSyncError || null, organizerEmail: ev.googleOrganizerEmail || null },
      skipped: Array.isArray(ev.inviteSkipped) ? ev.inviteSkipped : [],
      participants: participants.concat(facilitators)
    });
  } catch (err) {
    console.error('❌ Meeting attendance error:', err);
    res.status(500).json({ error: 'Unable to load meeting details right now. Please try again.' });
  }
});

// ── GOOGLE CALENDAR INTEGRATION (2026-08-02) ───────────────────────────────────
// A single, org-wide Google account (connected once by an Administrator) is
// used to create/update/delete calendar events — see
// services/googleCalendarService.js for the full rationale and
// docs/SYSTEM_AUDIT_2026-07-16.md for the architecture writeup. All four
// routes below stay requireAdmin — connecting/disconnecting the org's shared
// Google account is org-wide system configuration, deliberately more
// sensitive than creating an event, and is intentionally NOT broadened by
// the 2026-09-14 change that gave Staff the same POST/PATCH/DELETE
// /api/calendarevents access as Administrator (requireStaffAccess) above:
// Staff creates/edits/deletes events through the same already-connected
// account without ever needing — or being able — to (dis)connect it. This is
// fully independent of the passport-google-oauth20 *login* flow above (which
// discards its tokens) — it talks to googleapis's own OAuth2Client directly
// so it can capture and persist a refresh token.
// 2026-10 authentication hardening: same APP_BASE_URL-preferred, Host-header-fallback construction as
// getCallbackUrl() above — see its own comment for the full reasoning.
function getGoogleCalendarCallbackUrl(req) {
  return `${publicBaseUrl(req)}/api/google-calendar/callback`;
}

// Settings → Integrations reads this. Only non-secret facts are ever returned:
// no access token, refresh token, authorization code or client secret. The
// redirect URI is included because it must be registered — character for
// character — under "Authorized redirect URIs" on the Google Cloud OAuth client,
// and it depends on the address the Administrator is browsing from.
function googleCalendarConfigured() {
  return !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_TOKEN_ENCRYPTION_KEY);
}

app.get('/api/google-calendar/status', requireAdmin, async (req, res) => {
  try {
    const db = getDb();
    const integration = await googleCalendarService.getIntegration(db);
    const common = {
      configured: googleCalendarConfigured(),
      redirectUri: getGoogleCalendarCallbackUrl(req),
      timeZone: meetingTime.appTimeZone()
    };
    res.json(integration
      ? {
        ...common,
        connected: true,
        connectedByEmail: integration.connectedByEmail,
        connectedByName: integration.connectedByName,
        connectedAt: integration.connectedAt,
        googleAccountEmail: integration.googleAccountEmail || null,
        calendarTimeZone: integration.calendarTimeZone || null,
        verifiedAt: integration.verifiedAt || null,
        lastSyncOk: integration.lastSyncOk === undefined ? null : integration.lastSyncOk,
        lastSyncError: integration.lastSyncError || null,
        lastSyncAt: integration.lastSyncAt || null
      }
      : { ...common, connected: false });
  } catch (err) {
    console.error('❌ Google Calendar status error:', err);
    res.status(500).json({ error: 'Unable to check the Google Calendar connection right now. Please try again.' });
  }
});

app.get('/api/google-calendar/connect', requireAdmin, (req, res) => {
  if (!googleCalendarConfigured()) return res.redirect('/admin/settings?googleCalendar=error&reason=not_configured');
  // CSRF protection on the callback: a random state tied to this session,
  // checked (and consumed) below before any token exchange happens.
  const state = crypto.randomBytes(16).toString('hex');
  req.session.googleCalendarOAuthState = state;
  let callbackUrl;
  try {
    callbackUrl = getGoogleCalendarCallbackUrl(req);
  } catch (configErr) {
    return googleCalendarFailure(res, 'config'); // publicBaseUrl()'s own console.error already logged the sanitized specifics
  }
  const url = googleCalendarService.getAuthUrl(callbackUrl, state);
  res.redirect(url);
});

function sameOAuthState(expected, received) {
  if (typeof expected !== 'string' || typeof received !== 'string') return false;
  const x = Buffer.from(expected), y = Buffer.from(received);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Every failure lands back on the Integrations tab with a short reason code (never
// Google's raw message, which the Settings page must not have to trust).
function googleCalendarFailure(res, reason) {
  return res.redirect('/admin/settings?googleCalendar=error&reason=' + encodeURIComponent(reason));
}

app.get('/api/google-calendar/callback', requireAdmin, async (req, res) => {
  const { code, state, error } = req.query;
  const expectedState = req.session.googleCalendarOAuthState;
  delete req.session.googleCalendarOAuthState;

  if (error) return googleCalendarFailure(res, error === 'access_denied' ? 'denied' : 'google_error');
  if (typeof code !== 'string' || !code || !sameOAuthState(expectedState, state)) return googleCalendarFailure(res, 'state');

  try {
    const db = getDb();
    const { verification } = await googleCalendarService.handleOAuthCallback(db, code, getGoogleCalendarCallbackUrl(req), req.session.user);
    // Stored either way; a failed verification (e.g. Calendar API not enabled) is
    // shown on the Settings page instead of surfacing on the first meeting.
    res.redirect('/admin/settings?googleCalendar=' + (verification && verification.ok ? 'connected' : 'connected_unverified'));
  } catch (err) {
    const message = googleCalendarService.describeGoogleError(err);
    console.error('Google Calendar: OAuth callback failed:', message);
    let reason = 'exchange';
    if (/refresh token/i.test(message)) reason = 'no_refresh_token';
    else if (/redirect URI/i.test(message)) reason = 'redirect_uri';
    else if (/OAuth client ID\/secret/i.test(message)) reason = 'client';
    googleCalendarFailure(res, reason);
  }
});

// Re-runs the read-only connection check (refresh token → access token → Calendar API)
// so the Administrator can confirm the connection still works at any time.
app.post('/api/google-calendar/verify', requireAdmin, async (req, res) => {
  try {
    const result = await googleCalendarService.verifyConnection(getDb());
    if (result.ok) return res.json({ success: true, googleAccountEmail: result.accountEmail, calendarTimeZone: result.calendarTimeZone });
    res.json({ success: false, error: result.error === 'not_connected' ? 'Google Calendar is not connected.' : result.error });
  } catch (err) {
    console.error('❌ Google Calendar verify error:', err);
    res.status(500).json({ error: 'Unable to verify the Google Calendar connection right now. Please try again.' });
  }
});

app.post('/api/google-calendar/disconnect', requireAdmin, async (req, res) => {
  try {
    const db = getDb();
    await googleCalendarService.disconnect(db);
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Google Calendar disconnect error:', err);
    res.status(500).json({ error: 'Unable to disconnect Google Calendar right now. Please try again.' });
  }
});

// ── GOOGLE DOCS — MOA/MOU agreement drafts (2026-09-26) ──────────────────────────
// Same org-wide model as Google Calendar above, as its own connection (services/googleDocsService.js). An
// Administrator connects it once in Settings → Integrations; Administrator/Staff then create a Google Doc draft for a
// Partnership Request, which is shared by e-mail with: every active Administrator and CIRL Staff (edit), the
// partner who submitted the request (comment) and the College Deans of the request's unit (view). Google enforces
// those permissions; CIPRMS only shows the link to the reviewers and the request's own submitter.
// 2026-10 authentication hardening: same APP_BASE_URL-preferred, Host-header-fallback construction as
// getCallbackUrl() above — see its own comment for the full reasoning.
function getGoogleDocsCallbackUrl(req) {
  return `${publicBaseUrl(req)}/api/google-docs/callback`;
}

function googleDocsFailure(res, reason) {
  return res.redirect('/admin/settings?googleDocs=error&reason=' + encodeURIComponent(reason));
}

app.get('/api/google-docs/status', requireAdmin, async (req, res) => {
  try {
    const integration = await googleDocsService.getIntegration(getDb());
    const common = { configured: googleCalendarConfigured(), redirectUri: getGoogleDocsCallbackUrl(req) };
    res.json(integration
      ? {
        ...common,
        connected: true,
        connectedByEmail: integration.connectedByEmail,
        connectedAt: integration.connectedAt,
        googleAccountEmail: integration.googleAccountEmail || null,
        verifiedAt: integration.verifiedAt || null,
        lastSyncOk: integration.lastSyncOk === undefined ? null : integration.lastSyncOk,
        lastSyncError: integration.lastSyncError || null,
        lastSyncAt: integration.lastSyncAt || null
      }
      : { ...common, connected: false });
  } catch (err) {
    console.error('❌ Google Docs status error:', err);
    res.status(500).json({ error: 'Unable to check the Google Docs connection right now. Please try again.' });
  }
});

// System Status (2026-11) — any signed-in user, not just Administrator: everyone benefits from knowing
// *which* feature is unavailable instead of guessing the whole app is broken. Deliberately returns only
// state + a plain-language message per service — none of the account-linking detail (connected-by email,
// OAuth redirect URI) that the admin-only /api/google-*/status routes above expose.
app.get('/api/system-status', requireAuth, async (req, res) => {
  try {
    const status = await systemStatusService.getSystemStatus();
    // Only Administrators see which optional services are down (Google Docs, email, AI…) — other roles still
    // get coreAvailable, so the "database is not responding" notice keeps working for everyone (2026-12-07).
    if (req.session.user.role !== 'Administrator') status.services = [];
    res.json(status);
  } catch (err) {
    // The status check itself failing is not the same claim as "CIPRMS is down" — report that the check
    // could not complete rather than fabricate a worse (or falsely reassuring) status.
    console.error('❌ /api/system-status error:', err);
    res.json({ coreAvailable: true, overall: 'unknown', services: [], checkedAt: new Date().toISOString() });
  }
});

app.get('/api/google-docs/connect', requireAdmin, (req, res) => {
  if (!googleCalendarConfigured()) return googleDocsFailure(res, 'not_configured');
  const state = crypto.randomBytes(16).toString('hex');
  req.session.googleDocsOAuthState = state;
  let callbackUrl;
  try {
    callbackUrl = getGoogleDocsCallbackUrl(req);
  } catch (configErr) {
    return googleDocsFailure(res, 'config'); // publicBaseUrl()'s own console.error already logged the sanitized specifics
  }
  res.redirect(googleDocsService.getAuthUrl(callbackUrl, state));
});

app.get('/api/google-docs/callback', requireAdmin, async (req, res) => {
  const { code, state, error } = req.query;
  const expectedState = req.session.googleDocsOAuthState;
  delete req.session.googleDocsOAuthState;
  if (error) return googleDocsFailure(res, error === 'access_denied' ? 'denied' : 'google_error');
  if (typeof code !== 'string' || !code || !sameOAuthState(expectedState, state)) return googleDocsFailure(res, 'state');
  try {
    const { verification } = await googleDocsService.handleOAuthCallback(getDb(), code, getGoogleDocsCallbackUrl(req), req.session.user);
    res.redirect('/admin/settings?googleDocs=' + (verification && verification.ok ? 'connected' : 'connected_unverified'));
  } catch (err) {
    const message = googleDocsService.describeGoogleError(err);
    console.error('Google Docs: OAuth callback failed:', message);
    let reason = 'exchange';
    if (/refresh token/i.test(message)) reason = 'no_refresh_token';
    else if (/redirect URI/i.test(message)) reason = 'redirect_uri';
    else if (/OAuth client ID\/secret/i.test(message)) reason = 'client';
    googleDocsFailure(res, reason);
  }
});

app.post('/api/google-docs/verify', requireAdmin, async (req, res) => {
  try {
    const result = await googleDocsService.verifyConnection(getDb());
    if (result.ok) return res.json({ success: true, googleAccountEmail: result.accountEmail });
    res.json({ success: false, error: result.error === 'not_connected' ? 'Google Docs is not connected.' : result.error });
  } catch (err) {
    console.error('❌ Google Docs verify error:', err);
    res.status(500).json({ error: 'Unable to verify the Google Docs connection right now. Please try again.' });
  }
});

app.post('/api/google-docs/disconnect', requireAdmin, async (req, res) => {
  try {
    await googleDocsService.disconnect(getDb());
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Google Docs disconnect error:', err);
    res.status(500).json({ error: 'Unable to disconnect Google Docs right now. Please try again.' });
  }
});

// Who a request's draft is shared with, and how. Reviewers edit; the submitter comments; College Deans of the
// request's unit view. One entry per e-mail (the strongest role wins), Inactive accounts left out.
async function agreementDocRecipients(db, request) {
  const active = { status: { $ne: 'Inactive' } };
  const reviewers = await db.collection('users').find({ role: { $in: REQUEST_REVIEWER_ROLES }, ...active }, { projection: { email: 1 } }).toArray();
  const units = (Array.isArray(request.unit) ? request.unit : String(request.unit || '').split(','))
    .map(u => u.trim()).filter(Boolean);
  const deans = units.length
    ? await db.collection('users').find({ role: 'Auth. Personnel', unit: { $in: units }, ...active }, { projection: { email: 1 } }).toArray()
    : [];
  const byEmail = new Map();
  const add = (email, role) => {
    const e = String(email || '').trim().toLowerCase();
    if (e && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && !byEmail.has(e)) byEmail.set(e, role);
  };
  reviewers.forEach(u => add(u.email, 'writer'));
  add(request.submittedByEmail, 'commenter');
  deans.forEach(u => add(u.email, 'reader'));
  return [...byEmail].map(([email, role]) => ({ email, role }));
}

function publicDoc(d) {
  return { id: d.id, kind: d.kind, title: d.title, url: d.url, createdByName: d.createdByName, createdAt: d.createdAt, sharing: d.sharing || [] };
}

// Linked drafts of one request — reviewers, and the request's own submitter.
app.get('/api/requests/:id/google-docs', requireAuth, async (req, res) => {
  try {
    const db = getDb();
    const id = parseInt(req.params.id);
    const request = await db.collection('requests').findOne({ id });
    if (!request) return res.status(404).json({ error: 'Request not found.' });
    const user = req.session.user;
    const isReviewer = REQUEST_REVIEWER_ROLES.includes(user.role);
    if (!isReviewer && request.submittedByEmail !== user.email) return res.status(403).json({ error: 'You do not have permission to do this.' });
    const docs = await googleDocsService.docsCollection(db).find({ requestId: id }).sort({ id: 1 }).toArray();
    res.json({
      connected: isReviewer ? !!(await googleDocsService.getIntegration(db)) : undefined,
      // Share results (who got which access, and failures) are only for reviewers.
      docs: docs.map(d => isReviewer ? publicDoc(d) : { id: d.id, kind: d.kind, title: d.title, url: d.url, createdAt: d.createdAt })
    });
  } catch (err) {
    console.error('❌ Google Docs drafts list error:', err);
    res.status(500).json({ error: 'Unable to load Google Docs drafts right now. Please try again.' });
  }
});

// Create an MOA/MOU draft for a request (Administrator / CIRL Staff).
app.post('/api/requests/:id/google-docs', requireStaffAccess, announce('request'), async (req, res) => {
  const kind = req.body && req.body.kind;
  if (!['MOA', 'MOU'].includes(kind)) return res.status(400).json({ error: 'Please choose either MOA or MOU.' });
  try {
    const db = getDb();
    const id = parseInt(req.params.id);
    const request = await db.collection('requests').findOne({ id });
    if (!request) return res.status(404).json({ error: 'Request not found.' });
    if (request.status === 'Draft') return res.status(400).json({ error: 'This request has not been submitted yet.' });
    // Lock Partnership Request Uploads After Approval (2026-11) — a new MOA/MOU Google Doc draft is
    // content tied to the request, same as supportingDocuments/lauReviews; once decided, no new one.
    if (isRequestUploadLocked(request)) {
      return res.status(409).json({ error: 'This request has been ' + request.status.toLowerCase() + '. Uploads are no longer allowed.' });
    }

    const recipients = await agreementDocRecipients(db, request);
    let created;
    try {
      created = await googleDocsService.createAgreementDoc(db, request, kind, recipients);
    } catch (err) {
      return res.status(422).json({ error: err.message });
    }
    const doc = await insertWithNextId(googleDocsService.docsCollection(db), (nextId) => ({
      id: nextId,
      requestId: id,
      kind,
      title: created.title,
      fileId: created.fileId,
      url: created.url,
      createdByEmail: req.session.user.email,
      createdByName: req.session.user.name,
      createdAt: new Date().toISOString(),
      sharing: created.sharing
    }));
    await logActivity(db, req.session.user, 'CREATE', `Google Docs ${kind} draft created for partnership request: ${request.institution} (#REQ-${String(id).padStart(3, '0')})`, { category: 'Partnership Request', status: 'success' });

    if (request.submittedByEmail) {
      const submitter = await db.collection('users').findOne({ email: request.submittedByEmail });
      await notifyUsers(db, [request.submittedByEmail], {
        module: 'request',
        tag: request.isRenewal ? 'Renewal Request' : 'Partnership Request',
        icon: 'ri-file-word-2-line',
        color: 'info',
        title: `${kind} draft shared: ${request.institution}`,
        desc: `${req.session.user.name} started a ${kind} draft in Google Docs for your request (${request.institution}). You can open it and add comments from Monitoring.`,
        link: prLinkForRole(submitter && submitter.role, id)
      });
    }
    res.json({ success: true, doc: publicDoc(doc) });
  } catch (err) {
    console.error('❌ Google Docs draft create error:', err);
    res.status(500).json({ error: 'Unable to complete the Google Docs draft request right now. Please try again.' });
  }
});

// Re-share a draft with the request's current people (e.g. new staff, or a failed share to retry).
app.post('/api/google-docs/:docId/reshare', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const doc = await googleDocsService.docsCollection(db).findOne({ id: parseInt(req.params.docId) });
    if (!doc) return res.status(404).json({ error: 'Draft not found.' });
    const request = await db.collection('requests').findOne({ id: doc.requestId });
    if (!request) return res.status(404).json({ error: 'Request not found.' });
    let sharing;
    try {
      sharing = await googleDocsService.reshareDoc(db, doc.fileId, await agreementDocRecipients(db, request),
        `CIPRMS shared this ${doc.kind} draft for Partnership Request #REQ-${String(request.id).padStart(3, '0')} (${request.institution}).`);
    } catch (err) {
      return res.status(422).json({ error: err.message });
    }
    await googleDocsService.docsCollection(db).updateOne({ id: doc.id }, { $set: { sharing } });
    res.json({ success: true, doc: publicDoc({ ...doc, sharing }) });
  } catch (err) {
    console.error('❌ Google Docs reshare error:', err);
    res.status(500).json({ error: 'Unable to re-share the draft right now. Please try again.' });
  }
});

// Unlink a draft from its request. The Google Doc itself is kept in the connected account's Drive.
app.delete('/api/google-docs/:docId', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const doc = await googleDocsService.docsCollection(db).findOne({ id: parseInt(req.params.docId) });
    if (!doc) return res.status(404).json({ error: 'Draft not found.' });
    await googleDocsService.docsCollection(db).deleteOne({ id: doc.id });
    await logActivity(db, req.session.user, 'DELETE', `Google Docs ${doc.kind} draft unlinked from partnership request #REQ-${String(doc.requestId).padStart(3, '0')}`, { category: 'Partnership Request', status: 'success' });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Google Docs draft unlink error:', err);
    res.status(500).json({ error: 'Unable to remove the draft right now. Please try again.' });
  }
});

// ── MONGO-BACKED PROFILE STORES ───────────────────────────────────────────────
// A request stores the requestor's name when it is created, so renaming an account in Settings would leave every
// request they already submitted under the old name. Keep the account's own requests (matched by e-mail, the same
// ownership key the routes use) in step with the new name. Only the requestor field is touched — never a reviewer's.
async function propagateRequestorName(db, email, name) {
  if (!email || !name) return;
  await db.collection('requests').updateMany({ submittedByEmail: email }, { $set: { requestedBy: name } });
  await db.collection('documentrequests').updateMany({ requestedByEmail: email }, { $set: { requestedBy: name } });
}

// Department/College, Institution/School, Designation/Position and the Contact Number are set once, when the account is
// registered in User Management (users.unit / institution / position / contactNumber), and cannot be changed from
// Settings. The Settings profile endpoints therefore read them from the account itself and accept ONLY the person's
// own name.
function registeredProfile(userDoc) {
  if (!userDoc) return {};
  return {
    name: userDoc.name || '', email: userDoc.email || '',
    dept: userDoc.unit || '', position: userDoc.position || '', institution: userDoc.institution || '',
    contactNumber: userDoc.contactNumber || '', website: userDoc.website || '', address: userDoc.address || ''
  };
}

// The contact number entered when an account is registered / edited in User Management. Digits and the usual phone
// punctuation only, at least 7 digits when one is given; empty clears it. Returns { value } (undefined = not sent, so
// the stored number is left alone) or { error }.
// Optional school / institution website (account activation form and Edit User). Blank clears it; otherwise it must
// be an http(s) address with a real host ("https://" is added when the scheme was left out). Stored as text only —
// the server never fetches it. Returns { value } (undefined = not sent) or { error }.
function parseWebsite(raw) {
  if (raw === undefined) return { value: undefined };
  let website = typeof raw === 'string' ? raw.trim().slice(0, 300) : '';
  if (!website) return { value: '' };
  if (!/^https?:\/\//i.test(website)) website = 'https://' + website;
  try {
    const u = new URL(website);
    if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.includes('.')) return { value: website };
  } catch (_) { /* not a valid URL */ }
  return { error: 'Enter a valid website address (for example: https://www.cspc.edu.ph), or leave it blank.' };
}
const CONTACT_NUMBER_RE = /^[0-9+()\-\s]{1,25}$/;
function parseContactNumber(raw) {
  if (typeof raw !== 'string') return { value: undefined };
  const value = raw.trim();
  if (!value) return { value: '' };
  if (!CONTACT_NUMBER_RE.test(value) || value.replace(/\D/g, '').length < 7) {
    return { error: 'Enter a valid contact number — numbers only (spaces and + ( ) - are fine), at least 7 digits.' };
  }
  return { value };
}

async function readOwnProfile(req, res) {
  try {
    const db = getDb();
    const userDoc = await db.collection('users').findOne({ id: req.session.user.id }, { projection: { password: 0 } });
    res.json(registeredProfile(userDoc));
  } catch (err) {
    // Same convention as /api/admin/password etc. below: log the real error server-side, never echo raw
    // internals (Mongo driver messages, stack traces) back to the client — this previously did `error: err.message`.
    console.error('❌ readOwnProfile error:', err);
    res.status(503).json({ error: 'Unable to load your profile right now. Please try again.', code: 'SERVICE_UNAVAILABLE' });
  }
}

// Email is intentionally NOT accepted from the client (2026-09-06 security hardening): it is the authenticated
// identity, not an editable profile field, and almost every ownership check in this app is keyed on
// req.session.user.email. Any `email` — and any dept/position/institution/contact number — in the request body is
// ignored. Only the name is saved.
async function saveOwnName(req, res) {
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  if (!name) return res.status(400).json({ error: 'Name is required.' });
  const email = req.session.user.email;
  try {
    const db = getDb();
    // The per-request session sync re-reads users.name, so the rename must be stored on the users document —
    // otherwise it reverts on the next page.
    await db.collection('users').updateOne({ id: req.session.user.id }, { $set: { name } });
    await propagateRequestorName(db, email, name);
    req.session.user.name = name;
    const userDoc = await db.collection('users').findOne({ id: req.session.user.id }, { projection: { password: 0 } });
    res.json({ success: true, profile: registeredProfile(userDoc) });
  } catch (err) {
    console.error('❌ saveOwnName error:', err);
    res.status(503).json({ error: 'Unable to save your name right now. Please try again.', code: 'SERVICE_UNAVAILABLE' });
  }
}

// Administrator / CIRL Staff Settings (2026-11): full edit of their own account details — name, Department/College,
// Designation, Institution, Contact Number and School / Institution Website — validated exactly like the account
// setup form (POST /api/activate). Email is never taken from the request. College Dean keeps saveOwnName (name only).
async function saveOwnProfileFull(req, res) {
  // Partial update: a field that is not sent is left as it is (so a name-only save still works); a field that IS
  // sent is validated like account setup — required ones cannot be blanked, contact number / website must be valid.
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  const name = text(req.body.name);
  if (!name) return res.status(400).json({ error: 'Name is required.' });
  const $set = { name };
  for (const [key, label] of [['unit', 'Department/College'], ['position', 'Designation'], ['institution', 'Institution']]) {
    if (req.body[key] === undefined) continue;
    const v = text(req.body[key]);
    if (!v) return res.status(400).json({ error: label + ' is required.' });
    $set[key] = v;
  }
  if (req.body.contactNumber !== undefined) {
    const contact = parseContactNumber(typeof req.body.contactNumber === 'string' ? req.body.contactNumber : '');
    if (contact.error) return res.status(400).json({ error: contact.error });
    if (!contact.value) return res.status(400).json({ error: 'Contact number is required.' });
    $set.contactNumber = contact.value;
  }
  if (req.body.address !== undefined) $set.address = text(req.body.address).slice(0, 300);   // optional
  if (req.body.website !== undefined) {
    const site = parseWebsite(typeof req.body.website === 'string' ? req.body.website : '');
    if (site.error) return res.status(400).json({ error: site.error });
    $set.website = site.value || '';
  }
  try {
    const db = getDb();
    await db.collection('users').updateOne({ id: req.session.user.id }, { $set });
    await propagateRequestorName(db, req.session.user.email, name);
    req.session.user.name = name;
    if ($set.unit) req.session.user.unit = $set.unit;
    const userDoc = await db.collection('users').findOne({ id: req.session.user.id }, { projection: { password: 0 } });
    res.json({ success: true, profile: registeredProfile(userDoc) });
  } catch (err) {
    console.error('❌ saveOwnProfileFull error:', err);
    res.status(503).json({ error: 'Unable to save your name right now. Please try again.', code: 'SERVICE_UNAVAILABLE' });
  }
}

// After the password is changed the current session ends: the person has to sign in again with the new password.
// (Same teardown as POST /logout — the session is destroyed, its live connections closed and the cookie cleared.)
function endSessionAfterPasswordChange(req, res) {
  const endingSession = req.sessionID;
  req.session.destroy((err) => {
    realtime.disconnectSession(endingSession);
    if (err) console.error('❌ Session destroy after password change failed:', err);
    res.clearCookie('connect.sid', { path: '/' });
    res.json({ success: true, reloginRequired: true });
  });
}

// Admin profile GET / POST
app.get('/api/admin/profile', requireAdmin, readOwnProfile);
app.post('/api/admin/profile', requireAdmin, saveOwnProfileFull);

// Admin password POST
app.post('/api/admin/password', adminPasswordLimiter, requireAdmin, async (req, res) => {
  const { oldPassword, newPassword } = req.body;
  try {
    const db = getDb();
    // Look up by the stable numeric id, not email — defense in depth even
    // though the profile form can no longer change session email at all
    // (2026-09-06 security hardening).
    const userId = req.session.user.id;
    const userDoc = await db.collection('users').findOne({ id: userId });
    const passwordMatches = await verifyPassword(oldPassword, userDoc && userDoc.password);
    if (!passwordMatches)
      return res.status(400).json({ error: 'Current password is incorrect.' });
    if (!isStrongPassword(newPassword))
      return res.status(400).json({ error: PASSWORD_POLICY_MESSAGE });
    // $inc sessionVersion (2026-10 authentication hardening): revokes every OTHER already-open session for
    // this same account (picked up by the revalidation middleware above) — endSessionAfterPasswordChange()
    // below only ever ends THIS one request's own session, never reaches any other device/browser.
    await db.collection('users').updateOne({ id: userId }, { $set: { password: await hashPassword(newPassword) }, $inc: { sessionVersion: 1 } });
    return endSessionAfterPasswordChange(req, res);
  } catch (err) {
    // 2026-09-06 security hardening (Finding #6): every real validation
    // failure already returns its own clean message above — this only
    // catches genuine unexpected errors, which must never echo raw
    // internals (Mongo driver messages, etc.) back to the client.
    console.error('❌ Admin password change error:', err);
    res.status(500).json({ error: 'Unable to update password right now. Please try again.' });
  }
});

// Personnel profile GET / POST — name only; see registeredProfile() above.
app.get('/api/personnel/profile', requirePersonnel, readOwnProfile);
app.post('/api/personnel/profile', requirePersonnel, saveOwnName);

// Personnel password POST
app.post('/api/personnel/password', personnelPasswordLimiter, requirePersonnel, async (req, res) => {
  const { oldPassword, newPassword } = req.body;
  try {
    const db = getDb();
    // Look up by the stable numeric id, not email — defense in depth even
    // though the profile form can no longer change session email at all
    // (2026-09-06 security hardening).
    const userId = req.session.user.id;
    const userDoc = await db.collection('users').findOne({ id: userId });
    const passwordMatches = await verifyPassword(oldPassword, userDoc && userDoc.password);
    if (!passwordMatches)
      return res.status(400).json({ error: 'Current password is incorrect.' });
    if (!isStrongPassword(newPassword))
      return res.status(400).json({ error: PASSWORD_POLICY_MESSAGE });
    // $inc sessionVersion (2026-10 authentication hardening): revokes every OTHER already-open session for
    // this same account (picked up by the revalidation middleware above) — endSessionAfterPasswordChange()
    // below only ever ends THIS one request's own session, never reaches any other device/browser.
    await db.collection('users').updateOne({ id: userId }, { $set: { password: await hashPassword(newPassword) }, $inc: { sessionVersion: 1 } });
    return endSessionAfterPasswordChange(req, res);
  } catch (err) {
    console.error('❌ Personnel password change error:', err);
    res.status(500).json({ error: 'Unable to update password right now. Please try again.' });
  }
});

// Staff profile GET / POST — name only; see registeredProfile() above.
app.get('/api/staff/profile', requireStaffAccess, readOwnProfile);
app.post('/api/staff/profile', requireStaffAccess, saveOwnProfileFull);

// Staff password POST
app.post('/api/staff/password', staffPasswordLimiter, requireStaffAccess, async (req, res) => {
  const { oldPassword, newPassword } = req.body;
  try {
    const db = getDb();
    // Look up by the stable numeric id, not email — defense in depth even
    // though the profile form can no longer change session email at all
    // (2026-09-06 security hardening).
    const userId = req.session.user.id;
    const userDoc = await db.collection('users').findOne({ id: userId });
    const passwordMatches = await verifyPassword(oldPassword, userDoc && userDoc.password);
    if (!passwordMatches)
      return res.status(400).json({ error: 'Current password is incorrect.' });
    if (!isStrongPassword(newPassword))
      return res.status(400).json({ error: PASSWORD_POLICY_MESSAGE });
    // $inc sessionVersion (2026-10 authentication hardening): revokes every OTHER already-open session for
    // this same account (picked up by the revalidation middleware above) — endSessionAfterPasswordChange()
    // below only ever ends THIS one request's own session, never reaches any other device/browser.
    await db.collection('users').updateOne({ id: userId }, { $set: { password: await hashPassword(newPassword) }, $inc: { sessionVersion: 1 } });
    return endSessionAfterPasswordChange(req, res);
  } catch (err) {
    console.error('❌ Staff password change error:', err);
    res.status(500).json({ error: 'Unable to update password right now. Please try again.' });
  }
});

// ── INSTITUTION API PROXY ─────────────────────────────────────────────────────
// 2026-09-06 security hardening (quick win): this was reachable with no
// session at all, unlike almost every other route in the app — requireAuth
// added so an unauthenticated caller can no longer use CIPRMS as a free
// relay against the third-party universities API. Every real caller
// (Add/Edit Partnership's institution autocomplete) is already logged in.
//
// 2026-09-23: the external universities.hipolabs.com dataset only covers universities — it has zero results for
// "TESDA", "DOST", or "Camarines" (confirmed live), yet this app's own real partnership history already has
// "TESDA Region V", "DOST Region V", and other government/training institutions that are exactly the kind of
// partner CIPRMS deals with. Rather than adding a second external dependency (or, worse, inventing placeholder
// institution data), this now ALSO searches this app's own previously-recorded partner institutions
// (`partnerships.inst` — genuinely real names/countries, never fabricated) and merges them ahead of the
// external results: a name this app has actually partnered with before is at least as trustworthy a suggestion
// as an unaffiliated worldwide university, and it is the only way something like "TESDA Region V" is ever
// findable here at all. Every result — internal or external — keeps the same {name, country} shape
// selectInstitution() already expects, so the client-side auto-fill logic needs no changes.
app.get('/api/institutions', requireAuth, institutionsLimiter, async (req, res) => {
  const name = req.query.name || '';
  const q = name.trim();
  if (!q || q.length < 2) {
    return res.json([]);
  }
  const RESULT_LIMIT = 15;
  let internal = [];
  try {
    const db = getDb();
    const pattern = { $regex: escapeRegexLiteral(q), $options: 'i' };
    const docs = await db.collection('partnerships')
      .find({ inst: pattern }, { projection: { inst: 1, country: 1, _id: 0 } })
      .limit(RESULT_LIMIT)
      .toArray();
    const seen = new Set();
    for (const d of docs) {
      if (!d.inst) continue;
      const key = d.inst.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      internal.push({ name: d.inst, country: d.country || '' });
    }
  } catch (_) { /* DB unavailable — external search below still works on its own */ }

  const remaining = RESULT_LIMIT - internal.length;
  if (remaining <= 0) return res.json(internal);

  try {
    const http = require('http');
    const url = `http://universities.hipolabs.com/search?name=${encodeURIComponent(q)}`;
    http.get(url, apiRes => {
      let data = '';
      apiRes.on('data', chunk => data += chunk);
      apiRes.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          const seenNames = new Set(internal.map(u => u.name.toLowerCase()));
          const external = (Array.isArray(parsed) ? parsed : [])
            .filter(u => u && u.name && !seenNames.has(String(u.name).toLowerCase()))
            .slice(0, remaining);
          res.json(internal.concat(external));
        } catch {
          res.json(internal);
        }
      });
    }).on('error', () => res.json(internal));
  } catch {
    res.json(internal);
  }
});

// ── OCR (document upload → field extraction for the Partnership Registry) ────
// requireUploader (2026-09-14 correction — was requireAuth): OCR is one of
// the "upload" capabilities, exactly like the Document Library routes above,
// so it belongs on the same role gate as those rather than the broader
// "any authenticated role" check. requireUploader already covers every role
// that legitimately uses this pipeline today (Administrator, Auth.
// Personnel, potential_partner, and Staff's Partnership Request auto-fill
// upload), so this is a tightening for explicit, future-proof intent — not a
// behavior change for any current user — and closes the gap where a future
// authenticated-but-non-uploading role would otherwise inherit OCR access it
// was never meant to have. Every OCR job remains additionally per-uploader
// ownership-checked (see ocrController.status) regardless of role.
app.use('/api/ocr', requireUploader, ocrRoutes);

// ── GLOBAL SEARCH (header search bar) ─────────────────────────────────────────
// Administrator/CIRL Staff only (requireStaffAccess), matching exactly the two roles the header actually shows the
// search bar to (views/partials/header.ejs: `!reducedHeader`) and, not coincidentally, the two roles that already
// have full-registry/full-request-review access AND can already open any document regardless of who uploaded it
// (see the SELF_UPLOAD_ONLY_ROLES exemption on GET /uploads/documents/:filename above). Global search surfaces
// exactly that same reach through one search box instead of four separate pages — it does not grant either role
// anything they could not already reach through the app's other endpoints. College Staff and Partner never receive
// the client script that calls this, and this route itself refuses them regardless (requireStaffAccess), so a direct
// API call cannot bypass the restriction either.
//
// Response shape is intentionally plain data (id/title/subtitle/snippet/href) — the client is responsible for
// escaping before it ever touches innerHTML (see public/js/ciprms-search.js). `href` is built here, per the
// searching user's OWN role, from the exact same prLinkForRole/drLinkForRole helpers notifications already use, so a
// clicked result lands on the same page a notification about that record would.
app.get('/api/search', requireStaffAccess, searchLimiter, async (req, res) => {
  try {
    const db = getDb();
    const role = req.session.user.role;
    const result = await searchService.globalSearch(db, req.query.q, { full: req.query.full === '1' });
    result.partnerships.forEach(p => { p.href = (role === 'Staff' ? '/staff/lifecycle' : '/lifecycle') + '?q=' + encodeURIComponent(p.title); });
    result.requests.forEach(r => { r.href = prLinkForRole(role, r.id); });
    result.documentRequests.forEach(r => { r.href = drLinkForRole(role, r.id); });
    result.documents.forEach(d => { d.href = d.fileLink || null; delete d.fileLink; });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Search is unavailable right now. Please try again.' });
  }
});

// Full search-results page — reached by pressing Enter in the header search box (public/js/ciprms-search.js) rather
// than the small dropdown. Same GET /api/search the dropdown uses, requested with a higher per-category limit.
app.get('/search', requireAdmin, (req, res) => {
  res.render('administrator/search_results', { activePage: '', user: req.session.user, q: req.query.q || '' });
});
app.get('/staff/search', requireStaffAccess, (req, res) => {
  res.render('administrator/search_results', { activePage: '', user: req.session.user, sidebarPartial: 'sidebar_staff', q: req.query.q || '' });
});

// Every file OCR'd is archived here automatically — auth-gated since these
// are institutional partnership documents, not public assets.
// Ownership-checked file serving (not a blanket express.static): same
// OWN_SCOPE_ROLES boundary as GET /api/documents above, EXCEPT Administrator,
// Staff, and LAU (2026-10, read-only monitoring — see requireFileAccess
// below), who are deliberately exempted here — that own-scoping exists
// for the *Document Library browsing* experience (each role's own "My
// Documents"), but both reviewer roles (REQUEST_REVIEWER_ROLES, full parity
// as of 2026-08-27) also need to open/download every supporting document
// attached to Partnership/Document Requests during review, regardless of
// who uploaded it. Including a reviewer role in the ownership check here
// made every such file return 403 whenever the requester wasn't the
// reviewer themselves — i.e. always, since requesters are Auth.
// Personnel/potential_partner, never Administrator/Staff. LAU has no review
// authority at all, but does need this same full read access to every
// Partnership Request's own attachments, same as a reviewer would.
const SELF_UPLOAD_ONLY_ROLES = ['Auth. Personnel', 'potential_partner'];
// 2026-09-14: a reviewer's own POST /api/requests|document-requests/:id/documents
// upload is now correctly attributed to the reviewer (uploadedByEmail =
// reviewer's own email — see that route's own comment), so a document
// attached to a requester's OWN request can legitimately have a DIFFERENT
// uploadedByEmail than the requester. The requester must still be able to
// open every file on their own request regardless of who actually uploaded
// it — this was silently true before only as a side effect of the old
// (buggy) attribution always matching the requester's email; this explicit
// request-ownership check is what actually preserves that access now that
// the attribution bug is fixed, without granting access to any OTHER
// request's documents.
async function isOwnerOfLinkedRequest(db, doc, email) {
  // Browse Document Library (2026-12-02): a library document CIRL attached to a college request as a reference
  // document belongs to that request's assigned Dean(s) too, wherever it was first uploaded.
  if (doc && doc.id != null && await db.collection('collegedeanrequests').findOne({
    'referenceDocuments.documentId': doc.id, $or: [{ assignedDeanEmail: email }, { 'assignedDeans.email': email }]
  }, { projection: { _id: 1 } })) return true;
  if (!doc || doc.requestId == null || !doc.requestType) return false;
  if (doc.requestType === 'document') {
    const target = await db.collection('documentrequests').findOne({ id: doc.requestId });
    if (target && target.requestedByEmail === email) return true;
    // Select Existing Documents (2026-11): this document may ALSO have been linked (not originally
    // archived under) a different Document Request than the one requestId/requestType above still point
    // to — a linked reference never changes the document's own original tag. Without this, the requester
    // of that other request would get 403 opening their own fulfilled request's attachment just because
    // the document happened to be archived under someone else's request first.
    const linkedTarget = await db.collection('documentrequests').findOne({
      'supportingDocuments.documentId': doc.id,
      requestedByEmail: email
    });
    return !!linkedTarget;
  }
  // College Dean Requests (2026-11) — "owner" here is any one of the assigned Deans, not a self-submitted
  // request, but the same principle applies: every Dean a request is assigned to must be able to open
  // every reference and submitted document on it, regardless of who actually uploaded it.
  if (doc.requestType === 'college-request') {
    const target = await db.collection('collegedeanrequests').findOne({ id: doc.requestId });
    return !!(target && isAssignedDean(target, email));
  }
  // College Activities (2026-11-30): the Dean who recorded the activity owns every file on it.
  if (doc.requestType === 'college-activity') {
    const act = await db.collection('collegeactivities').findOne({ id: doc.requestId });
    return !!(act && act.createdByEmail === email);
  }
  // LAU Internal Review Uploads (2026-11): a document archived under this tag (POST
  // /api/requests/:id/lau-review) must NEVER be reachable by the request's own submitter, unlike every
  // other requestType above/below — explicitly false here rather than falling through to the generic
  // 'partnership' branch, which matches on submittedByEmail alone and would otherwise hand the requester
  // direct-URL access to it via GET /uploads/documents/:filename.
  if (doc.requestType === 'partnership-lau-review') return false;
  const target = await db.collection('requests').findOne({ id: doc.requestId });
  return !!(target && target.submittedByEmail === email);
}
// LAU (2026-10) needs this one read-only route — opening a Partnership Request's own supporting-document
// attachments, same as Administrator/Staff's unrestricted access just below (it is not in
// SELF_UPLOAD_ONLY_ROLES, so it is never subject to the ownership check either). Deliberately a SEPARATE
// gate from requireUploader rather than adding 'LAU' to that function: requireUploader also gates real
// write routes (document-folder create/patch, document delete, OCR — see its own usages above), and adding
// LAU there would have silently granted all of that too.
function requireFileAccess(req, res, next) {
  const user = req.session && req.session.user;
  if (!user) return denyAccess(req, res, 401, '/');
  if (['Administrator', 'Auth. Personnel', 'potential_partner', 'Staff', 'LAU'].includes(user.role)) return next();
  return denyAccess(req, res, 403, homeForRole(user.role));
}
app.get('/uploads/documents/:filename', requireFileAccess, async (req, res) => {
  const filename = path.basename(req.params.filename);
  try {
    const db = getDb();
    const doc = await db.collection('documents').findOne({ fileLink: '/uploads/documents/' + filename });
    if (SELF_UPLOAD_ONLY_ROLES.includes(req.session.user.role)) {
      const isUploader = !!doc && doc.uploadedByEmail === req.session.user.email;
      const ownsLinkedRequest = !isUploader && await isOwnerOfLinkedRequest(db, doc, req.session.user.email);
      if (!isUploader && !ownsLinkedRequest) {
        return res.status(403).send('Forbidden');
      }
    }

    // College Dean one-time download (2026-11, Document Requests one-time-download feature; revised for
    // reliability): a reference document a Staff/Administrator uploaded FOR the Dean (requestType
    // 'college-request') may be opened by each assigned Dean only once — Administrator/Staff are never
    // gated here (REQUEST_REVIEWER_ROLES, not Auth. Personnel) and can reset a Dean's download (see
    // PATCH .../reset-download above). Inline preview is no longer possible for the Dean on these files
    // at all: Content-Disposition is always forced to attachment below, and the file URL itself requires
    // a short-lived, single-use token minted by POST .../download-token (downloadTokenService) — a bare
    // link sitting in the page, a background prefetch, or a retried request with no fresh token can never
    // reach this far.
    let deanDownloadGate = null;
    if (doc && req.session.user.role === 'Auth. Personnel') {
      // The request this file is a reference document on — where it was uploaded, or (linked from the library) any
      // request assigned to this Dean that lists it.
      const deanEmail = req.session.user.email;
      const cdr = (doc.requestType === 'college-request' ? await db.collection('collegedeanrequests').findOne({ id: doc.requestId, 'referenceDocuments.documentId': doc.id }) : null)
        || await db.collection('collegedeanrequests').findOne({ 'referenceDocuments.documentId': doc.id, $or: [{ assignedDeanEmail: deanEmail }, { 'assignedDeans.email': deanEmail }] }, { sort: { id: -1 } });
      const refDoc = cdr && (cdr.referenceDocuments || []).find((r) => r.documentId === doc.id);
      if (refDoc) {
        const email = req.session.user.email;
        if ((refDoc.downloads || []).some((d) => d.email === email)) {
          return res.status(403).send('This document has already been downloaded. Contact CIRL for another copy.');
        }
        // Range requests (2026-11 reliability follow-up): a 206 partial-content response must never be
        // mistaken for a complete download, and a Range request could otherwise be used to pull the file
        // in pieces without ever triggering the "already downloaded" counter on a single full 200. Rather
        // than rely on res.sendFile's own Range handling and track whether it responded 200 vs 206,
        // Range is rejected outright for this one case — the Dean's browser never needs it for a document
        // this small, and every other role/document type keeps normal Range support untouched.
        if (req.headers.range) {
          return res.status(416).send('Range requests are not supported for this document.');
        }
        const token = typeof req.query.token === 'string' ? req.query.token : null;
        if (!downloadTokenService.peekToken(token, { email, documentId: doc.id })) {
          return res.status(403).send('This download link is invalid or has expired. Request a new one from the Download button.');
        }
        deanDownloadGate = { requestId: cdr.id, documentId: doc.id, email, name: req.session.user.name, token };
      }
    }
    // Only recorded once the file has actually been sent in full — a failed send (Drive error, missing
    // local file, an aborted/interrupted transfer) must never use up the Dean's one try. The token is
    // consumed (deleted) in this same step: a retry of an incomplete attempt can reuse it, but once a
    // transfer actually completes it can never be used again, even if it hasn't expired yet.
    const recordDeanDownload = () => {
      if (!deanDownloadGate) return;
      downloadTokenService.consumeToken(deanDownloadGate.token);
      db.collection('collegedeanrequests').updateOne(
        { id: deanDownloadGate.requestId, 'referenceDocuments.documentId': deanDownloadGate.documentId },
        { $push: { 'referenceDocuments.$.downloads': { email: deanDownloadGate.email, name: deanDownloadGate.name, downloadedAt: new Date().toISOString() } } }
      ).catch((err) => console.error('❌ Could not record Dean download:', err));
    };

    // Google Drive storage (2026-11, see services/documentStorageService.js): a document archived after that
    // change has driveFileId set and no reliable local copy (Render's free plan wipes local disk on every
    // redeploy) — stream it from Drive instead. A document archived before this change, or one that fell back
    // to local disk because Drive wasn't connected at upload time, has no driveFileId and is served exactly as
    // before. The RBAC check above already ran either way — this only changes WHERE the bytes come from.
    // .docx (2026-11 follow-up): unlike PDF/JPG/PNG, a browser can never render this inline (the whole
    // reason document_viewer.ejs shows a "Download/Open" message instead of an <iframe> for it) — so
    // forcing Content-Disposition: attachment here is the correct behavior for this one extension only.
    // PDF/JPG/PNG deliberately keep the existing no-Content-Disposition (inline-renderable) behavior that
    // doc-viewer's own <iframe>/<img> preview still relies on — UNLESS deanDownloadGate is set, in which
    // case inline preview must never be possible at all (see above), so attachment is forced regardless
    // of extension.
    // ?download=1 (2026-12-07): a Download button asks for a real download (images included, which a browser
    // would otherwise just open) saved under the name the file had when it was uploaded, not the stored name.
    const wantsDownload = req.query.download === '1';
    if (path.extname(filename).toLowerCase() === '.docx' || deanDownloadGate || wantsDownload) {
      const niceName = path.basename(String((doc && doc.originalFilename) || filename)).replace(/[\r\n"]/g, '') || filename;
      const asciiName = niceName.replace(/[^\x20-\x7e]/g, '_');
      res.set('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(niceName)}`);
    }
    // 'finish' (not sendFile's own callback, not the stream's 'end') is what actually distinguishes a
    // complete transfer from an aborted one: Node only emits it once the ENTIRE response has been
    // flushed to the client's socket. If the client disconnects mid-download, the response goes straight
    // to 'close' and 'finish' never fires at all — exactly the "don't count an aborted download" rule.
    // Registered once, up front, so it covers both the Drive-stream and local-file branches below the
    // same way; the error flag it checks is set synchronously before either branch could emit 'finish'
    // for an error response of its own (e.g. the 404 sent when the local file is missing).
    let deanDownloadFailed = false;
    if (deanDownloadGate) {
      res.on('finish', () => { if (!deanDownloadFailed) recordDeanDownload(); });
    }
    // Database backup copy (2026-12-07, see saveDbCopy in documentLibraryService): used when the local file is
    // gone (Render redeploy, or uploaded on another server) or Google Drive can't be read. Returns true when sent.
    const sendDbCopy = async () => {
      const dbStream = await openDbCopy(db, filename).catch(() => null);
      if (!dbStream) return false;
      res.set('Content-Type', EXT_MIME_TYPES[path.extname(filename).toLowerCase()] || 'application/octet-stream');
      dbStream.on('error', () => { deanDownloadFailed = true; if (!res.headersSent) res.status(404).send('Not found'); });
      dbStream.pipe(res);
      return true;
    };
    if (doc && doc.driveFileId) {
      try {
        const stream = await documentStorageService.downloadDocument(db, doc.driveFileId);
        res.set('Content-Type', EXT_MIME_TYPES[path.extname(filename).toLowerCase()] || 'application/octet-stream');
        // 2026-11 Document Library repair — distinguish WHY the Drive read failed (truly gone/never shared,
        // vs. an expired connection, vs. a transient API/timeout error) instead of a blanket 404, without
        // ever leaking the technical detail (that half still goes to describeGoogleError()'s console log only).
        stream.on('error', (err) => {
          deanDownloadFailed = true;
          if (!res.headersSent) {
            const { httpStatus, publicMessage } = documentStorageService.classifyGoogleError(err);
            res.status(httpStatus).send(publicMessage);
          }
        });
        stream.pipe(res);
      } catch (err) {
        console.error('❌ Document Library: Drive download failed:', documentStorageService.describeGoogleError(err));
        if (await sendDbCopy()) return;
        deanDownloadFailed = true;
        const { httpStatus, publicMessage } = documentStorageService.classifyGoogleError(err);
        res.status(httpStatus).send(publicMessage);
      }
      return;
    }
    const localFile = path.join(__dirname, 'uploads', 'documents', filename);
    if (!fs.existsSync(localFile) && await sendDbCopy()) return;
    res.sendFile(localFile, (err) => {
      if (err) { deanDownloadFailed = true; if (!res.headersSent) res.status(404).send('Not found'); }
    });
  } catch (err) {
    res.status(500).send('Server error');
  }
});
// 2026-11 audit fix (High #3): avatar bytes now live in MongoDB (`avatars`, keyed by the same
// never-reused filename avatarUrl already embeds), not on local disk — Render's free plan wipes local
// disk on every redeploy, which previously meant every production redeploy silently broke every
// profile photo. Same URL shape as before (/uploads/avatars/<filename>), so avatarUrl stored on user
// records and every <img src> that already points at it need no changes. A missing document (legacy
// pre-migration record not yet copied over, or any other lookup miss) falls back to the default
// picture instead of a broken image, same as the old disk-based 404 fallback — no-store so a
// re-upload's new filename is never masked by a stale cached response.
// ETag/Cache-Control (2026-11 Batch 1 follow-up): the filename itself is the version — a replace or a
// fresh upload always gets a brand-new, never-reused filename (see saveAvatarUpload), so the ETag
// derived from it automatically changes whenever the photo actually changes, and the browser's cached
// copy of an OLD filename is simply never requested again once avatarUrl points at the new one. A
// client that already has this exact filename cached gets a 304 without ever touching the database.
// Only the confirmed-real-photo response is cached for a day; the "no record, fell back to default"
// branch is explicitly no-store so a since-completed migration shows up immediately, not after 24h.
// res.sendFile() cannot be used for the fallback below: Express 5 unconditionally overwrites whatever
// `etag` option is passed to it with the app-level `etag` setting (lib/response.js, "wire application
// etag option to send") — there is no per-call way to suppress it. Reading the file once and sending it
// with res.end() bypasses Express's response wrapper (and both of its ETag code paths) entirely, which
// is what actually guarantees this no-store response never carries a stale-cacheable ETag.
let defaultAvatarBuffer = null;
function sendDefaultAvatar(res) {
  if (!defaultAvatarBuffer) defaultAvatarBuffer = fs.readFileSync(path.join(__dirname, 'public', DEFAULT_AVATAR_URL));
  res.set('Cache-Control', 'no-store');
  res.set('Content-Type', 'image/jpeg');
  res.end(defaultAvatarBuffer);
}

app.get('/uploads/avatars/:filename', requireAuth, async (req, res) => {
  const match = /^[A-Za-z0-9._-]+$/.test(req.params.filename) ? req.params.filename : null;
  const etag = match ? `"${match}"` : null;
  if (etag && req.get('If-None-Match') === etag) {
    res.set('Cache-Control', 'private, max-age=86400');
    res.set('ETag', etag);
    return res.status(304).end();
  }
  try {
    const db = getDb();
    const doc = match ? await db.collection('avatars').findOne({ _id: match }) : null;
    if (!doc || !doc.data) return sendDefaultAvatar(res);
    const buffer = Buffer.isBuffer(doc.data) ? doc.data : Buffer.from(doc.data.buffer || doc.data);
    res.set('Cache-Control', 'private, max-age=86400');
    res.set('ETag', etag);
    res.set('Content-Type', doc.mimetype || 'image/jpeg');
    res.send(buffer);
  } catch (err) {
    console.error('❌ Avatar serve error:', err);
    sendDefaultAvatar(res);
  }
});

// ── ADMIN ROUTES ──────────────────────────────────────────────────────────────
// Shared by /dashboard (Administrator) and /staff/dashboard (Staff, 2026-08-27
// migration) — both render this same set of live counters/DSS insights, just
// into their own template with their own sidebar. Kept as one function so the
// two dashboards can never silently drift out of sync with each other.
// ── MONTHLY/YEARLY TARGET TRACKER (2026-09-06) ──────────────────────────────
// Org-wide only (no per-unit/college dimension — confirmed with the user;
// the existing `unit` array field and its normalization pattern remain
// available if that's ever needed later, but inventing it now would be an
// unrequested dimension). Counts every partnership regardless of `nature`
// (New vs Renewal both count, per the same confirmation) — the only filter
// is the partnership's own signing date (`start`) falling inside the target
// period.
const TARGET_TYPES = ['monthly', 'yearly'];
const TARGET_YEAR_MIN = 2000;
const TARGET_YEAR_MAX = 2100;

/**
 * Deliberately NOT reusing Reports & Analytics' filterByDateRange() — that
 * function answers "was this partnership active during this window"
 * (start <= dateTo AND end >= dateFrom), a period-OVERLAP question. A
 * target asks "was this partnership newly accomplished (signed) in this
 * period" — an entirely different question that happens to share the same
 * `start` field. Reusing filterByDateRange here would silently count
 * partnerships that merely span the period without having been signed in
 * it (e.g. a 2021-2026 partnership would count toward every single year's
 * target in between), which is exactly the "January belongs to January"
 * kind of error the spec warned about.
 *
 * Both year and month are derived from parsing the SAME `start` string with
 * one `new Date()` call (never mixing a precomputed `startYear` field with a
 * freshly parsed month) so a monthly boundary can never disagree with the
 * year it's nested inside. `start` is a non-ISO display string ("Apr 12,
 * 2026"), so `new Date(start)` parses as local time — consistent with how
 * every other date-string comparison in this codebase already treats it
 * (see filterByDateRange's own comment on this exact point), so there is no
 * UTC/local timezone shift risk here.
 */
async function computeTargetAccomplishment(db, target) {
  const docs = await db.collection('partnerships').find({}, { projection: { start: 1, startYear: 1 } }).toArray();
  const current = docs.filter(p => {
    if (!p.start) return false;
    const d = new Date(p.start);
    if (isNaN(d)) return false;
    if (target.type === 'yearly') {
      // Falls back to the parsed year for legacy records that predate the
      // startYear helper field — same fallback Reports & Analytics already
      // uses for its own "Year" grouping (cirl.js computeCustomReportData).
      const y = p.startYear || d.getFullYear();
      return y === target.year;
    }
    return d.getFullYear() === target.year && (d.getMonth() + 1) === target.month;
  }).length;

  const lacking = Math.max(target.targetCount - current, 0);
  const rawPercentage = target.targetCount > 0 ? Math.round((current / target.targetCount) * 100) : 0;
  const percentage = Math.min(100, Math.max(0, rawPercentage));
  let status;
  if (current === 0) status = 'NOT_STARTED';
  else if (current < target.targetCount) status = 'IN_PROGRESS';
  else if (current === target.targetCount) status = 'TARGET_REACHED';
  else status = 'TARGET_EXCEEDED';

  return { current, lacking, percentage, rawPercentage, status };
}

async function withTargetProgress(db, targets) {
  return Promise.all(targets.map(async (t) => ({ ...t, progress: await computeTargetAccomplishment(db, t) })));
}

// ── Yearly Target dashboard card helpers (2026-11, replaces "Expansion Opportunity") ───────────
// Days remaining counts the WHOLE of today through Dec 31 (ceil), so it reads "42 days left" on the
// morning of day 42, not 41 — matches how a person counts "days left in the year."
function yearlyTargetDaysLeft(year, now = new Date()) {
  const yearEnd = new Date(year, 11, 31, 23, 59, 59, 999);
  return Math.max(0, Math.ceil((yearEnd - now) / 86400000));
}

// System-calculated (never the AI): compares actual progress against expected PACE — how much of the
// year has elapsed — not against the raw percentage alone, so a target half-met halfway through the
// year reads "On track" while the same half-met target with only a week left reads "Behind pace."
// "Achieved" takes priority regardless of pace once the count is actually reached.
function yearlyTargetStatusLabel(target, progress, now = new Date()) {
  if (progress.current >= target.targetCount) return 'Achieved';
  const yearStart = new Date(target.year, 0, 1);
  const yearEndExclusive = new Date(target.year + 1, 0, 1);
  const totalDays = (yearEndExclusive - yearStart) / 86400000;
  const elapsedDays = Math.min(totalDays, Math.max(0, (now - yearStart) / 86400000));
  const expectedFraction = totalDays > 0 ? elapsedDays / totalDays : 1;
  const actualFraction = target.targetCount > 0 ? progress.current / target.targetCount : 0;
  return actualFraction >= expectedFraction ? 'On track' : 'Behind pace';
}

function validateTargetInput(body) {
  const type = body.type;
  if (!TARGET_TYPES.includes(type)) return { error: 'type must be "monthly" or "yearly".' };

  const year = parseInt(body.year, 10);
  if (!Number.isInteger(year) || year < TARGET_YEAR_MIN || year > TARGET_YEAR_MAX) {
    return { error: `year must be an integer between ${TARGET_YEAR_MIN} and ${TARGET_YEAR_MAX}.` };
  }

  let month = null;
  if (type === 'monthly') {
    month = parseInt(body.month, 10);
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      return { error: 'month must be an integer between 1 and 12 for a monthly target.' };
    }
  } else if (body.month !== undefined && body.month !== null && body.month !== '') {
    return { error: 'month must not be provided for a yearly target.' };
  }

  const targetCount = parseInt(body.targetCount, 10);
  if (!Number.isInteger(targetCount) || targetCount < 1) {
    return { error: 'Please enter a target count of at least 1.' };
  }

  const notes = sanitizeTargetNotes(body.notes);

  return { value: { type, year, month, targetCount, notes } };
}

// Optional, free-text context for a target (e.g. "focus on renewing CCS MOUs") — never interpreted
// or validated beyond length/type, and never sent to Gemini (the AI suggestion route only ever sees
// the deterministic figures it builds itself, not this field).
const TARGET_NOTES_MAX_LENGTH = 500;
function sanitizeTargetNotes(notes) {
  return typeof notes === 'string' ? notes.trim().slice(0, TARGET_NOTES_MAX_LENGTH) : '';
}

// Viewing, creating and editing are all Administrator+Staff (full dashboard parity, matching every
// other dashboard-adjacent read in this app, and confirmed 2026-11 for the Yearly Target dashboard
// card specifically) — Auth. Personnel and potential_partner get no target-management visibility at
// all. Deleting remains Administrator-only below: it is more destructive than the card ever asks
// for, so its access was deliberately left unchanged rather than widened along with the others.
app.get('/api/targets', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const targets = await db.collection('targets').find({}).sort({ year: -1, month: -1 }).toArray();
    res.json(await withTargetProgress(db, targets));
  } catch (err) {
    console.error('❌ Failed to load targets:', err);
    res.status(500).json({ error: 'Unable to load targets right now. Please try again.' });
  }
});

// ── TARGET MONITORING (2026-11-30) — every year's yearly target vs. what was achieved ─────────────────────
// Reports & Analytics → Target Monitoring. "Achieved" is counted EXACTLY like computeTargetAccomplishment()
// (a partnership counts toward the year it was signed: startYear, else the year parsed from `start`), so
// the history can never disagree with the dashboard's Yearly Target card. Years shown: every year that has
// a yearly target or at least one signed partnership, up to the current year (plus any future year that
// already has a target). Also returns month-by-month running totals for the two-year comparison chart.
// Year-by-year targets vs. signed partnerships — shared by the Target Monitoring page and its PDF export.
async function buildTargetHistory(db) {
  {
    const now = new Date();
    const thisYear = now.getFullYear();
    const [partnerships, targets] = await Promise.all([
      db.collection('partnerships').find({}, { projection: { start: 1, startYear: 1 } }).toArray(),
      db.collection('targets').find({ type: 'yearly' }).toArray()
    ]);

    // Signed per year and per month (same date rules as computeTargetAccomplishment).
    const byYear = new Map();
    const byYearMonth = new Map();
    for (const p of partnerships) {
      if (!p.start) continue;
      const d = new Date(p.start);
      if (isNaN(d)) continue;
      const y = Number(p.startYear) || d.getFullYear();
      byYear.set(y, (byYear.get(y) || 0) + 1);
      if (d.getFullYear() === y) {
        if (!byYearMonth.has(y)) byYearMonth.set(y, new Array(12).fill(0));
        byYearMonth.get(y)[d.getMonth()] += 1;
      }
    }

    // One yearly target per year — if several exist, the most recently updated one wins.
    const targetByYear = new Map();
    for (const t of targets) {
      if (t.active === false) continue;
      const prev = targetByYear.get(t.year);
      if (!prev || String(t.updatedAt || t.createdAt || '') > String(prev.updatedAt || prev.createdAt || '')) targetByYear.set(t.year, t);
    }

    const yearSet = new Set([...byYear.keys()].filter(y => y <= thisYear));
    for (const y of targetByYear.keys()) yearSet.add(y);
    if (targetByYear.has(thisYear) || byYear.has(thisYear)) yearSet.add(thisYear);
    const known = [...yearSet].filter(y => y >= TARGET_YEAR_MIN && y <= TARGET_YEAR_MAX).sort((a, b) => a - b);
    // Every year in the range (a year with nothing signed shows 0), so "vs. previous year" is always the year before.
    const years = [];
    if (known.length) for (let y = known[0]; y <= known[known.length - 1]; y++) years.push(y);

    let prevAchieved = null;
    const rows = years.map((year) => {
      const t = targetByYear.get(year) || null;
      const achieved = byYear.get(year) || 0;
      const target = t ? t.targetCount : null;
      const percent = target ? Math.round((achieved / target) * 100) : null;
      let result;
      if (!target) result = 'No target';
      else if (achieved >= target) result = achieved > target ? 'Exceeded' : 'Met';
      else if (year < thisYear) result = 'Not met';
      else if (year === thisYear) result = yearlyTargetStatusLabel(t, { current: achieved }, now); // 'On track' / 'Behind pace'
      else result = 'Upcoming';
      // Running total per month (cumulative), cut at the current month for this year.
      const months = byYearMonth.get(year) || new Array(12).fill(0);
      const lastMonth = year === thisYear ? now.getMonth() : (year > thisYear ? -1 : 11);
      let run = 0;
      const cumulative = months.map((n, i) => (i <= lastMonth ? (run += n) : null));
      const row = {
        year, target, achieved, percent, result,
        change: prevAchieved === null ? null : achieved - prevAchieved,
        targetId: t ? t.id : null, notes: t ? (t.notes || '') : '',
        cumulative
      };
      prevAchieved = achieved;
      return row;
    });

    const cur = rows.find(r => r.year === thisYear) || null;
    return {
      currentYear: thisYear,
      current: cur ? {
        year: thisYear, target: cur.target, achieved: cur.achieved, percent: cur.percent, result: cur.result,
        daysLeft: yearlyTargetDaysLeft(thisYear, now)
      } : { year: thisYear, target: null, achieved: 0, percent: null, result: 'No target', daysLeft: yearlyTargetDaysLeft(thisYear, now) },
      years: rows
    };
  }
}
app.get('/api/targets/history', requireStaffAccess, async (req, res) => {
  try {
    res.json(await buildTargetHistory(getDb()));
  } catch (err) {
    console.error('❌ Target history error:', err);
    res.status(500).json({ error: 'Unable to load the target history right now. Please try again.' });
  }
});

// Export (PDF) for Target Monitoring (2026-12-08): the year-by-year table on the CIRL letterhead, newest year first
// like the page, with this year's standing as the summary line.
app.get('/api/targets/history/pdf', requireStaffAccess, async (req, res) => {
  try {
    const h = await buildTargetHistory(getDb());
    const c = h.current;
    const rows = h.years.slice().reverse().map(r => ({
      year: r.year === h.currentYear ? `${r.year} (this year)` : String(r.year),
      target: r.target != null ? r.target : '—',
      achieved: r.achieved,
      percent: r.percent != null ? r.percent + '%' : '—',
      result: r.result,
      change: r.change == null ? '—' : (r.change === 0 ? 'Same' : (r.change > 0 ? `${r.change} more` : `${-r.change} fewer`))
    }));
    renderTablePdf(res, {
      title: 'Target Monitoring',
      filename: `Target Monitoring ${h.currentYear}`,
      subtitle: `Yearly partnership targets vs. partnerships signed each year · Generated ${new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}`,
      summaryLine: `${c.year}: ${c.achieved} achieved of ${c.target != null ? c.target : 'no'} target${c.percent != null ? ' (' + c.percent + '%)' : ''} · ${c.result} · ${c.daysLeft} days left this year`,
      columns: [
        { key: 'year', label: 'Year', width: 18 },
        { key: 'target', label: 'Target', width: 12, align: 'center' },
        { key: 'achieved', label: 'Achieved', width: 12, align: 'center' },
        { key: 'percent', label: '% of Target', width: 14, align: 'center' },
        { key: 'result', label: 'Result', width: 18, align: 'center' },
        { key: 'change', label: 'Vs. Previous Year', width: 18, align: 'center' }
      ],
      rows
    });
  } catch (err) {
    console.error('❌ Target history PDF error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Unable to generate the PDF right now. Please try again.' });
  }
});

app.post('/api/targets', requireStaffAccess, async (req, res) => {
  const { error, value } = validateTargetInput(req.body);
  if (error) return res.status(400).json({ error });
  try {
    const db = getDb();
    const now = new Date().toISOString();
    const entry = await insertWithNextId(db.collection('targets'), (nextId) => ({
      id: nextId, ...value, active: true,
      createdBy: req.session.user.name, createdByEmail: req.session.user.email,
      createdAt: now, updatedAt: now
    }));
    await logActivity(db, req.session.user, 'ADD',
      `Target created: ${value.type === 'monthly' ? `${value.month}/${value.year}` : value.year} — ${value.targetCount} partnerships`, { category: 'Target', status: 'success' });
    // 2026-11 (email-for-every-notification audit): targets had no notification at all — same reasoning
    // as the new achievement notification above (staff-only feature, colleagues otherwise only find out
    // by noticing it on the Dashboard themselves). Excludes the actor.
    const targetLabel = value.type === 'monthly' ? `${value.month}/${value.year}` : String(value.year);
    const targetColleagues = await db.collection('users').find({
      role: { $in: ADMIN_NOTIFY_ROLES }, email: { $ne: req.session.user.email }, status: { $ne: 'Inactive' }
    }).toArray();
    if (targetColleagues.length) {
      await notifyReviewers(db, targetColleagues, {
        module: 'system', tag: 'Target', icon: 'ri-flag-line', color: 'success',
        title: `New target set: ${targetLabel}`,
        desc: `${req.session.user.name} set a new partnership target for ${targetLabel}: ${value.targetCount} partnerships.`
      }, role => homeForRole(role));
    }
    res.json({ success: true, target: { ...entry, progress: await computeTargetAccomplishment(db, entry) } });
  } catch (err) {
    // Duplicate-key from the unique (type, year, month) index — the
    // findOne-based race this catches is inherent to check-then-insert; a
    // concurrent duplicate attempt fails cleanly here instead of silently
    // creating two targets for the same period.
    if (err.code === 11000) {
      return res.status(409).json({ error: 'A target for this period already exists.' });
    }
    console.error('❌ Failed to create target:', err);
    res.status(500).json({ error: 'Unable to create the target right now. Please try again.' });
  }
});

app.patch('/api/targets/:id', requireStaffAccess, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const existing = await db.collection('targets').findOne({ id });
    if (!existing) return res.status(404).json({ error: 'Target not found.' });

    const targetCount = parseInt(req.body.targetCount, 10);
    if (!Number.isInteger(targetCount) || targetCount < 1) {
      return res.status(400).json({ error: 'Please enter a target count of at least 1.' });
    }
    // Only targetCount, notes and active are editable — type/year/month define the
    // record's identity and are covered by the unique index; changing them
    // would just be deleting one target and creating another.
    const setFields = { targetCount, updatedAt: new Date().toISOString() };
    if (req.body.active !== undefined) setFields.active = !!req.body.active;
    if (req.body.notes !== undefined) setFields.notes = sanitizeTargetNotes(req.body.notes);

    await db.collection('targets').updateOne({ id }, { $set: setFields });
    const updated = await db.collection('targets').findOne({ id });
    await logActivity(db, req.session.user, 'EDIT',
      `Target updated: ${updated.type === 'monthly' ? `${updated.month}/${updated.year}` : updated.year} — now ${updated.targetCount} partnerships`, { category: 'Target', status: 'success' });
    res.json({ success: true, target: { ...updated, progress: await computeTargetAccomplishment(db, updated) } });
  } catch (err) {
    console.error('❌ Failed to update target:', err);
    res.status(500).json({ error: 'Unable to update the target right now. Please try again.' });
  }
});

app.delete('/api/targets/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const existing = await db.collection('targets').findOne({ id });
    if (!existing) return res.status(404).json({ error: 'Target not found.' });
    await db.collection('targets').deleteOne({ id });
    await logActivity(db, req.session.user, 'DELETE',
      `Target removed: ${existing.type === 'monthly' ? `${existing.month}/${existing.year}` : existing.year} — ${existing.targetCount} partnerships`, { category: 'Target', status: 'success' });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Failed to delete target:', err);
    res.status(500).json({ error: 'Unable to delete the target right now. Please try again.' });
  }
});

// ── GEMINI AI STRATEGIC INSIGHTS (2026-11, Phase 1 — backend only, no UI yet) ───────────────────
// Staff/Admin only (requireStaffAccess, same gate as Reports/Monitoring/Targets-viewing — no new
// role, no weakened permission). Auth. Personnel and potential_partner get no access here, the same
// way they already have none of the routes above. Real-data generation stays blocked by
// aiInsightService's own institutional-approval gate regardless of this route's RBAC passing —
// RBAC answers "who may ask," the gate answers "whether asking may reach Gemini at all."
// AI request limit (revised 2026-11-30). It used to count EVERY call — including the automatic "is there a saved
// insight?" check the Dashboard and Reports pages make on each load — at 10 per 15 minutes per network address,
// so a few page loads (or several people on the same school Wi-Fi) blocked Generate with "Too many AI insight
// requests". Now: only real AI work counts (Generate / Regenerate on insights and the briefing; every Ask and
// target suggestion), it is counted per signed-in account (falling back to the address when signed out), and
// the allowance is 20 per 15 minutes — still a cap on Gemini usage.
const AI_CACHE_CHECK_PATHS = new Set(['/api/ai-insights', '/api/ai-insights/executive-briefing']);
const aiInsightsLimiter = makeRateLimiter(
  'You have made a lot of AI requests in a short time. Please wait a few minutes, then try again.',
  null,
  {
    limit: 20,
    skip: (req) => AI_CACHE_CHECK_PATHS.has(req.path) && !(req.body && (req.body.generate || req.body.forceRefresh)),
    keyGenerator: (req) => (req.session && req.session.user && req.session.user.id != null)
      ? 'ai-user:' + req.session.user.id
      : 'ai-ip:' + req.ip
  }
);

app.post('/api/ai-insights', aiInsightsLimiter, requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const targets = await db.collection('targets').find({}).sort({ year: -1, month: -1 }).toArray();
    const targetsWithProgress = await withTargetProgress(db, targets);
    const result = await aiInsightService.getAiInsights(db, req.session.user, {
      generate: req.body.generate, forceRefresh: req.body.forceRefresh, targetsWithProgress
    });
    const outcome = result.aiBlocked ? 'blocked' : (result.error ? 'error' : (result.ai ? 'success' : 'cache_miss'));
    // Only a real request (Generate / Refresh) is audited. The Reports page's automatic cache check on every
    // load never reaches the AI and used to add an audit entry each time, flooding the Audit Trail.
    if (req.body.generate || req.body.forceRefresh) await logActivity(db, req.session.user, 'AI_INSIGHT_REQUEST', `AI strategic insights requested (${result.cacheStatus || 'n/a'})`, {
      category: 'Analytics', status: outcome,
      details: { modelIdentifier: process.env.GEMINI_MODEL || aiInsightService.GEMINI_MODEL_DEFAULT, cacheStatus: result.cacheStatus }
    });
    res.json(result);
  } catch (err) {
    if (err && err.status === 400) return res.status(400).json({ error: err.message });
    console.error('❌ AI insights error:', err);
    res.status(500).json({ error: 'Unable to load AI insights right now. Please try again.' });
  }
});

app.post('/api/ai-insights/executive-briefing', aiInsightsLimiter, requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const targets = await db.collection('targets').find({}).sort({ year: -1, month: -1 }).toArray();
    const targetsWithProgress = await withTargetProgress(db, targets);
    const result = await aiInsightService.getAiInsights(db, req.session.user, {
      scope: 'briefing', generate: req.body.generate, forceRefresh: req.body.forceRefresh, targetsWithProgress
    });
    const outcome = result.aiBlocked ? 'blocked' : (result.error ? 'error' : (result.ai ? 'success' : 'cache_miss'));
    // Only a real request (Generate Briefing / Refresh) is audited. The Dashboard's automatic cache check on
    // every page load never reaches the AI and used to add an audit entry each time, flooding the Audit Trail.
    if (req.body.generate || req.body.forceRefresh) await logActivity(db, req.session.user, 'AI_BRIEFING_REQUEST', `Executive briefing requested (${result.cacheStatus || 'n/a'})`, {
      category: 'Analytics', status: outcome,
      details: { modelIdentifier: process.env.GEMINI_MODEL || aiInsightService.GEMINI_MODEL_DEFAULT, cacheStatus: result.cacheStatus }
    });
    res.json(result);
  } catch (err) {
    if (err && err.status === 400) return res.status(400).json({ error: err.message });
    console.error('❌ Executive briefing error:', err);
    res.status(500).json({ error: 'Unable to generate the executive briefing right now. Please try again.' });
  }
});

// ── NATURAL-LANGUAGE ANALYTICS ASSISTANT (2026-11, Phase 3) ─────────────────────────────────────
// Same RBAC/rate-limit gate as the two routes above. Gemini only ever sees (1) the question text,
// to classify into one of analyticsIntentService's fixed intent ids, and (2) a server-built,
// allowlist-constructed indicator catalog, to interpret — it never receives DB access, never
// chooses a collection/field/filter, and never generates a query or executable code. The actual
// data for each intent comes from the SAME existing, unmodified functions every other report/
// target route already uses (computeCustomReportData, withTargetProgress, strategicAnalyticsService)
// — this dispatcher calls them, it does not reimplement them.
app.post('/api/ai-insights/ask', aiInsightsLimiter, requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const result = await analyticsIntentService.askQuestion(db, req.session.user, req.body.question, {
      executeIntent: async (db, intent, user) => {
        switch (intent) {
          case 'opportunity_ranking': {
            const targets = await db.collection('targets').find({}).sort({ year: -1, month: -1 }).toArray();
            const targetsWithProgress = await withTargetProgress(db, targets);
            return (await strategicAnalyticsService.computeSnapshot(db, { targetsWithProgress })).ranking;
          }
          case 'target_progress': {
            const targets = await db.collection('targets').find({}).sort({ year: -1, month: -1 }).toArray();
            const targetsWithProgress = await withTargetProgress(db, targets);
            return strategicAnalyticsService.computeTargetGapSummary(targetsWithProgress);
          }
          case 'region_breakdown':
            return computeCustomReportData(db, { groupBy: 'region' }, user);
          case 'category_breakdown':
            return computeCustomReportData(db, { groupBy: 'cat' }, user);
          case 'institutional_summary':
            return computeCustomReportData(db, {}, user);
          default: {
            const e = new Error('Unsupported intent'); e.status = 400; throw e;
          }
        }
      }
    });
    const outcome = result.aiBlocked ? 'blocked' : result.unsupported ? 'unsupported' : result.error ? 'error' : (result.answer ? 'success' : 'cache_miss');
    // The free-text question itself is never logged — only the classified intent (a fixed enum
    // value) and cache/outcome metadata, matching the no-raw-content audit convention already
    // established for the other two AI routes above.
    await logActivity(db, req.session.user, 'AI_ASK_REQUEST', `AI analytics question asked (intent: ${result.intent || 'none'}, ${outcome})`, {
      category: 'Analytics', status: outcome,
      details: { modelIdentifier: process.env.GEMINI_MODEL || aiInsightService.GEMINI_MODEL_DEFAULT, cacheStatus: result.cacheStatus, intent: result.intent }
    });
    res.json(result);
  } catch (err) {
    if (err && err.status === 400) return res.status(400).json({ error: err.message });
    console.error('❌ AI ask error:', err);
    res.status(500).json({ error: 'Unable to process that question right now. Please try again.' });
  }
});

// ── Yearly Target card: AI suggestion (2026-11) ─────────────────────────────────────────────────
// Generated on demand ("Get AI suggestion" link), never on dashboard load — the dashboard route
// itself never calls Gemini. Same RBAC/rate-limit gate as the routes above; figures passed to
// aiInsightService.getTargetSuggestion are built entirely from functions that already exist
// (computeTargetAccomplishment, the pace/days-left helpers below, and strategicAnalyticsService's
// per-unit breakdown) — this route computes nothing new, it only assembles what's already computed.
app.post('/api/targets/:id/ai-suggestion', aiInsightsLimiter, requireStaffAccess, async (req, res) => {
  const id = parseInt(req.params.id);
  try {
    const db = getDb();
    const target = await db.collection('targets').findOne({ id });
    if (!target) return res.status(404).json({ error: 'Target not found.' });

    const progress = await computeTargetAccomplishment(db, target);
    const statusLabel = yearlyTargetStatusLabel(target, progress);
    const daysLeft = yearlyTargetDaysLeft(target.year);
    const breakdown = await strategicAnalyticsService.computeUnitPartnershipBreakdown(db);
    const lowestActiveUnit = breakdown.length
      ? breakdown.slice().sort((a, b) => a.active - b.active || a.unit.localeCompare(b.unit))[0]
      : null;

    const figures = {
      year: target.year, targetCount: target.targetCount, current: progress.current,
      lacking: progress.lacking, percentage: progress.rawPercentage, statusLabel, daysLeft,
      lowestActiveUnit: lowestActiveUnit ? { unit: lowestActiveUnit.unit, active: lowestActiveUnit.active, total: lowestActiveUnit.total } : null
    };
    const result = await aiInsightService.getTargetSuggestion(db, figures, { forceRefresh: req.body.forceRefresh === true });

    const outcome = result.aiBlocked ? 'blocked' : (result.error ? 'error' : (result.suggestion ? 'success' : 'cache_miss'));
    await logActivity(db, req.session.user, 'AI_INSIGHT_REQUEST', `AI target suggestion requested for ${target.year} (${result.cacheStatus || 'n/a'})`, {
      category: 'Analytics', status: outcome,
      details: { modelIdentifier: process.env.GEMINI_MODEL || aiInsightService.GEMINI_MODEL_DEFAULT, cacheStatus: result.cacheStatus }
    });
    res.json(result);
  } catch (err) {
    console.error('❌ Target AI suggestion error:', err);
    res.status(500).json({ error: 'Unable to generate a suggestion right now. Please try again.' });
  }
});

async function computeDashboardStats(db) {
  const allPartnerships = await db.collection('partnerships').find({}).toArray();

  // Recompute each partnership's status live from its end date — the same pattern already used
  // by /api/partnerships/stats, computeCustomReportData, and the comparison-report builder. The
  // stored `status` field is only refreshed by the hourly lifecycle job and can be stale by up to
  // an hour (see the comment on activePartnerships below); without this, the stat cards and DSS
  // insights below could disagree with every other status-dependent view in the app.
  allPartnerships.forEach(p => {
    const calcStatus = computeStatusFromEnd(p.end);
    if (calcStatus) p.status = calcStatus;
  });

  // ── Stat counters ─────────────────────────────────────────────────────────
  const dashActive = allPartnerships.filter(p => p.status === 'Active').length;
  const dashExpiring = allPartnerships.filter(p => p.status === 'Expiring Soon').length;
  const dashExpired = allPartnerships.filter(p => p.status === 'Expired').length;
  const dashTotal = allPartnerships.length;

  // ── Active Partnerships table rows (up to 6, most recently started) ─────
  // 2026-09-19: this widget was "Expiring Partnerships" (Expiring Soon +
  // Expired, prioritized so Expiring Soon was never crowded out by Expired —
  // see git history for that fix). Replaced with an Active-only view per
  // request; Expiring/Expired records must never appear here.
  //
  // Status is recomputed live via computeStatusFromEnd() — the same
  // authoritative, date-derived status check the Reports & Analytics engine
  // and /api/partnerships/stats already use — rather than trusted from the
  // stored `status` field, which is only refreshed by the hourly lifecycle
  // job and can be stale by up to an hour. This is a read-only computation
  // for display purposes only: it never writes back to the partnership
  // record, so it cannot desync a record from the real lifecycle job.
  //
  // "Most relevant/recent" is the partnership's own authoritative `start`
  // date (the "Date of Signing" field used throughout Reports & Analytics
  // and the Target Tracker) sorted descending — the most recently signed
  // Active partnerships surface first, exactly mirroring how "recent" is
  // already defined everywhere else in this codebase.
  const activePartnerships = allPartnerships
    .filter(p => computeStatusFromEnd(p.end) === 'Active')
    .sort((a, b) => new Date(b.start || b.startDate || 0) - new Date(a.start || a.startDate || 0))
    .slice(0, 6);

  // ── DSS: High Renewal Priority ────────────────────────────────────────────
  const expiringSoon = allPartnerships.filter(p => p.status === 'Expiring Soon');
  let insightRenewal;
  if (expiringSoon.length) {
    const soonest = expiringSoon.slice().sort((a, b) => new Date(a.end || a.endDate || 0) - new Date(b.end || b.endDate || 0))[0];
    const instName = soonest.inst || soonest.institution || 'an institution';
    insightRenewal = `${expiringSoon.length} partnership${expiringSoon.length > 1 ? 's' : ''} (including ${instName}) ${expiringSoon.length > 1 ? 'are' : 'is'} expiring within 90 days. Immediate action is recommended to maintain program continuity.`;
  } else {
    insightRenewal = 'No partnerships are currently expiring within the next 90 days.';
  }

  // ── DSS: Yearly Target (2026-11, replaces "Expansion Opportunity") ──────────
  // Only ONE target type/dimension exists here (org-wide yearly, no per-unit/MOA-vs-MOU split,
  // confirmed 2026-11 for this card) — the exact same `targets` collection and
  // computeTargetAccomplishment() the pre-existing Target Tracker API already uses, never a second
  // schema or a second counting rule.
  const yearlyTargetYear = new Date().getFullYear();
  const yearlyTarget = await db.collection('targets').findOne({ type: 'yearly', year: yearlyTargetYear });
  const yearlyTargetProgress = yearlyTarget ? await computeTargetAccomplishment(db, yearlyTarget) : null;
  const yearlyTargetStatus = yearlyTarget ? yearlyTargetStatusLabel(yearlyTarget, yearlyTargetProgress) : null;
  const yearlyTargetDays = yearlyTargetDaysLeft(yearlyTargetYear);

  // ── DSS: Resource Optimization ────────────────────────────────────────────
  const expiredList = allPartnerships.filter(p => p.status === 'Expired');
  let insightOptimization;
  if (expiredList.length) {
    insightOptimization = `${expiredList.length} expired partnership${expiredList.length > 1 ? 's have' : ' has'} not yet been renewed or archived. Consider reviewing ${expiredList.length > 1 ? 'these agreements' : 'this agreement'} to optimize resource allocation.`;
  } else {
    insightOptimization = 'No expired partnerships currently require review.';
  }

  return {
    dashActive, dashExpiring, dashExpired, dashTotal, activePartnerships, insightRenewal, insightOptimization,
    yearlyTargetYear, yearlyTarget, yearlyTargetProgress, yearlyTargetStatus, yearlyTargetDays
  };
}

// ── ACHIEVEMENTS (2026-11) — institutional achievements (QS Rankings, TÜV Certifications, PQA,
// Accreditation, Rankings, Awards/Recognitions) managed from the Administrator/Staff Dashboard. A
// deliberately separate collection/domain from `documents` (the OCR'd partnership-document library) —
// an achievement certificate isn't a partnership document, and mixing it into that collection would
// surface it in the unrelated Document Library UI's own MOA/MOU/Accreditation filters. Reuses the exact
// same storage architecture as the Document Library (services/documentStorageService.js: local disk
// first, then a fire-and-forget background upload to the connected Google Drive account, since Render's
// free plan wipes local disk on every redeploy) at its own lower-level, generic primitives — not
// documentLibraryService's archiveToDocumentLibrary(), which is specific to the OCR pipeline/duplicate
// detection and always writes to `documents`.
const ACHIEVEMENTS_DIR = path.join(__dirname, 'uploads', 'achievements');
if (!fs.existsSync(ACHIEVEMENTS_DIR)) fs.mkdirSync(ACHIEVEMENTS_DIR, { recursive: true });
const ACHIEVEMENT_CATEGORIES = ['QS Ranking', 'TUV Certification', 'PQA', 'Accreditation', 'Ranking', 'Award', 'Other'];
// Optional Google Drive (or any https) link for an achievement (2026-11-30). Empty is fine; anything else must be
// a real https URL. Returns { value } or { error }.
function parseAchievementDriveLink(raw) {
  const v = String(raw || '').trim();
  if (!v) return { value: '' };
  if (v.length > 1000) return { error: 'The Google Drive link is too long.' };
  let u;
  try { u = new URL(v); } catch { return { error: 'The Google Drive link is not a valid link (it should start with https://).' }; }
  if (u.protocol !== 'https:') return { error: 'The Google Drive link must start with https://.' };
  return { value: u.toString() };
}

// Shared by POST/PATCH: moves the just-uploaded temp file to its permanent local path (same rename-with-
// cross-device-fallback pattern as documentLibraryService.archiveToDocumentLibrary()), then kicks off the
// background Drive upload. Returns the fields to merge into the achievement record; resolves even if the
// Drive upload itself later fails (it always falls back to the local copy, same precedent as Document
// Library). `file` is multer's req.file; `db`/`achievementId` let the background upload record driveFileId
// once it completes, same as uploadToDriveInBackground() does for Document Library.
async function saveAchievementFile(db, achievementId, file) {
  const ext = path.extname(file.originalname || file.path) || '.bin';
  const permanentName = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
  const permanentPath = path.join(ACHIEVEMENTS_DIR, permanentName);
  try {
    await fs.promises.rename(file.path, permanentPath);
  } catch {
    await fs.promises.copyFile(file.path, permanentPath);
    await fs.promises.unlink(file.path).catch(() => {});
  }
  const fileType = EXT_MIME_TYPES[ext.toLowerCase()] || file.mimetype || 'application/octet-stream';
  if (!process.env.JEST_WORKER_ID) {
    // 2026-11 Drive filename preservation fix — same reasoning as documentLibraryService.js's
    // uploadToDriveInBackground(): Drive should show the file's real original name, not the generated
    // local-disk name (which exists only to avoid local filename collisions).
    fs.promises.readFile(permanentPath)
      .then((buffer) => documentStorageService.uploadDocument(db, buffer, file.originalname || permanentName, fileType))
      .then((driveFileId) => {
        if (!driveFileId) return; // Drive isn't connected — stays on local disk, same as Document Library
        return db.collection('achievements').updateOne({ id: achievementId }, { $set: { driveFileId } })
          .then(() => fs.promises.unlink(permanentPath).catch(() => {}));
      })
      .catch((err) => {
        console.error(`⚠️  Achievements: background Google Drive upload failed for achievement ${achievementId}, staying on local disk:`, documentStorageService.describeGoogleError(err));
      });
  }
  return {
    fileLink: `/uploads/achievements/${permanentName}`,
    originalFilename: file.originalname || null,
    fileType,
    driveFileId: null // set asynchronously above, exactly like Document Library's own driveFileId field
  };
}

// Best-effort delete of a LEGACY (pre-2026-11 Document Library archiving) achievement's stored file —
// mirrors DELETE /api/documents/:id's own cleanup. Never called for an achievement that already has a
// documentId — see retireAchievementDocument below, which is what every achievement gets from now on.
async function deleteAchievementFile(db, achievement) {
  if (!achievement) return;
  if (achievement.driveFileId) {
    await documentStorageService.deleteDocument(db, achievement.driveFileId);
  } else if (achievement.fileLink && achievement.fileLink.startsWith('/uploads/achievements/')) {
    const filename = path.basename(achievement.fileLink);
    fs.unlink(path.join(ACHIEVEMENTS_DIR, filename), () => {});
  }
}

// Retires an achievement's PREVIOUS Document Library entry when its file is replaced or removed/deleted
// — never deletes it, only marks it so it drops out of ordinary Document Library browsing, exactly like
// supersedePreviousRequestDocuments() does for Partnership Request documents. `newDocumentId` is given
// only on a replace (superseded, pointing at the new entry); omitted on a plain remove/delete (archived
// only, nothing superseding it).
async function retireAchievementDocument(db, achievement, newDocumentId) {
  if (!achievement || !achievement.documentId) return;
  const now = new Date().toISOString();
  const setFields = newDocumentId
    ? { superseded: true, supersededBy: newDocumentId, supersededAt: now }
    : { archived: true };
  await db.collection('documents').updateOne({ id: achievement.documentId }, { $set: setFields });
}

// ── ACCREDITATION MONITORING (2026-11-30, panel: "Display of international accreditation undertakings for
// monitoring purposes") ────────────────────────────────────────────────────────────────────────────────────
// One record per accreditation undertaking — planned, in progress, granted, or lapsed — so CIRL can follow
// each from application to expiry. Kept separate from Institutional Achievements (those are finished results).
// The shown status is computed: an "Accredited" record whose valid-until date has passed shows as Expired,
// and one ending within 90 days as Expiring Soon (same 90-day window as partnerships).
// 2026-12-07: "Accredited" became "Granted / Active" so the status also reads right for rankings, ratings,
// awards and memberships. Records saved earlier as "Accredited" are read (and re-saved) as the new name.
const ACCREDITATION_GRANTED = 'Granted / Active';
const ACCREDITATION_STATUSES = ['Planned', 'Applied', 'Under Assessment', ACCREDITATION_GRANTED, 'Not Granted', 'Withdrawn'];
function normalizeAccreditationStatus(s) { return s === 'Accredited' ? ACCREDITATION_GRANTED : s; }
// What kind of recognition a record is — the sections of CIRL's "Rankings, Ratings and Accreditations" document.
const ACCREDITATION_TYPES = ['Ranking', 'Rating', 'Accreditation / Certification', 'Award / Recognition', 'Network / Membership'];
// Records saved before the Type field existed get one from their awarding body's name.
function inferAccreditationType(body) {
  const b = String(body || '');
  if (/network|membership|aun-qa|\bauap\b|\bp2a\b|passage to asean/i.test(b)) return 'Network / Membership';
  if (/award|recognition|\bpqa\b/i.test(b)) return 'Award / Recognition';
  if (/\bstars?\b|rating/i.test(b)) return 'Rating';
  if (/rank|greenmetric|wuri|edurank|unirank|times higher/i.test(b)) return 'Ranking';
  return 'Accreditation / Certification';
}
const ACCREDITATION_SCOPES = ['International', 'Local'];
const ACCREDITATION_EXPIRING_DAYS = 90;

function accreditationView(a, now = new Date()) {
  let daysLeft = null;
  if (a.validUntil) {
    const end = new Date(String(a.validUntil).slice(0, 10) + 'T23:59:59');
    if (!isNaN(end)) daysLeft = Math.ceil((end - now) / 86400000);
  }
  const status = normalizeAccreditationStatus(a.status);
  const type = ACCREDITATION_TYPES.includes(a.type) ? a.type : inferAccreditationType(a.body);
  let displayStatus = status;
  if (status === ACCREDITATION_GRANTED && daysLeft !== null) {
    if (daysLeft < 0) displayStatus = 'Expired';
    else if (daysLeft <= ACCREDITATION_EXPIRING_DAYS) displayStatus = 'Expiring Soon';
  }
  return { ...a, status, type, daysLeft, displayStatus };
}

function validateAccreditationInput(body) {
  const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
  const isoDate = (v) => { const t = str(v, 10); return /^\d{4}-\d{2}-\d{2}$/.test(t) && !isNaN(new Date(t)) ? t : ''; };
  const value = {
    body: str(body.body, 200),
    program: str(body.program, 300),
    unit: str(body.unit, 100),
    type: ACCREDITATION_TYPES.includes(body.type) ? body.type : inferAccreditationType(body.body),
    scope: ACCREDITATION_SCOPES.includes(body.scope) ? body.scope : 'International',
    level: str(body.level, 200),
    status: normalizeAccreditationStatus(str(body.status, 40)),
    appliedDate: isoDate(body.appliedDate),
    grantedDate: isoDate(body.grantedDate),
    validUntil: isoDate(body.validUntil),
    nextStep: str(body.nextStep, 300),
    notes: str(body.notes, 2000),
    highlights: str(body.highlights, 2000),
    link: str(body.link, 1000)
  };
  if (!value.body) return { error: 'Enter the awarding body / system (e.g. AACCUP Institutional Accreditation).' };
  if (!value.program) return { error: 'Enter what is being accredited (program, unit or the whole institution).' };
  if (!ACCREDITATION_STATUSES.includes(value.status)) return { error: 'Choose a status.' };
  if (value.link) {
    try { const u = new URL(value.link); if (u.protocol !== 'https:') return { error: 'The link must start with https://.' }; value.link = u.toString(); }
    catch { return { error: 'The link is not valid (it should start with https://).' }; }
  }
  // Only accreditations/certifications must carry an end date once granted; a ranking, rating, award or
  // membership is often "current" or open-ended, so Valid until stays optional for those.
  if (value.status === ACCREDITATION_GRANTED && value.type === 'Accreditation / Certification' && !value.validUntil) {
    return { error: 'Enter the "Valid until" date for a granted accreditation / certification.' };
  }
  return { value };
}

// ── Awarding Body / System list (2026-12-07) ──
// The bodies in CIRL's "Rankings, Ratings and Accreditations" document are built in; Administrator/Staff can
// add more with the "+" beside the field (stored in accreditationbodies, each with its Type).
const ACCREDITATION_DEFAULT_BODIES = [
  ['UI GreenMetric World University Rankings', 'Ranking'], ['WURI (World University Rankings for Innovation)', 'Ranking'],
  ['THE (Times Higher Education Impact Rankings)', 'Ranking'], ['EduRank', 'Ranking'], ['QS Stars Rating System', 'Rating'],
  ['AACCUP Institutional Accreditation', 'Accreditation / Certification'], ['AACCUP Program Accreditation', 'Accreditation / Certification'],
  ['CHED SUC Leveling', 'Accreditation / Certification'], ['CHED RO V Lifelong Learning Award', 'Award / Recognition'],
  ['Civil Service Commission (CSC)', 'Accreditation / Certification'], ['ISO Certification', 'Accreditation / Certification'],
  ['Bureau of Immigration (BI)', 'Accreditation / Certification'], ['TESDA', 'Accreditation / Certification'],
  ['Passage to ASEAN (P2A) (Philippine Chapter)', 'Network / Membership'],
  ['AUN-QA (ASEAN University Network – Quality Assurance)', 'Network / Membership'],
  ['AUAP (Association of Universities of Asia and the Pacific)', 'Network / Membership'],
  ['AACCUP National Recognition', 'Award / Recognition'], ['Philippine Quality Award (PQA)', 'Award / Recognition'],
  ['UniRank', 'Ranking'], ['ISO 9001:2008', 'Accreditation / Certification']
].map(([name, type]) => ({ name, type, builtIn: true }));

app.get('/api/accreditation-bodies', requireStaffAccess, async (req, res) => {
  try {
    const added = await getDb().collection('accreditationbodies').find({}).sort({ name: 1 }).toArray();
    res.json(ACCREDITATION_DEFAULT_BODIES.concat(added.map((b) => ({ id: b.id, name: b.name, type: b.type, builtIn: false }))));
  } catch (err) {
    console.error('❌ Awarding bodies list error:', err);
    res.status(500).json({ error: 'Unable to load the awarding bodies right now. Please try again.' });
  }
});

app.post('/api/accreditation-bodies', requireStaffAccess, async (req, res) => {
  try {
    const name = String((req.body && req.body.name) || '').trim().replace(/\s+/g, ' ');
    const type = ACCREDITATION_TYPES.includes(req.body && req.body.type) ? req.body.type : inferAccreditationType(name);
    if (!name) return res.status(400).json({ error: 'Enter the name of the awarding body / system.' });
    if (name.length > 200) return res.status(400).json({ error: 'The name must be 200 characters or fewer.' });
    if (/[<>]/.test(name)) return res.status(400).json({ error: 'The name cannot contain < or >.' });
    const builtIn = ACCREDITATION_DEFAULT_BODIES.find((b) => b.name.toLowerCase() === name.toLowerCase());
    if (builtIn) return res.status(409).json({ error: `"${builtIn.name}" is already in the list.` });
    const db = getDb();
    const existing = await db.collection('accreditationbodies').findOne({ name: buildExactCaseInsensitiveMatch(name) });
    if (existing) return res.status(409).json({ error: `"${existing.name}" is already in the list.` });
    const body = await insertWithNextId(db.collection('accreditationbodies'), (id) => (
      { id, name, type, createdAt: new Date().toISOString(), createdBy: req.session.user.name, createdByEmail: req.session.user.email }
    ));
    await logActivity(db, req.session.user, 'CREATE', `Awarding body added: ${name} (${type})`, { category: 'Accreditation', status: 'success' });
    res.json({ success: true, body: { id: body.id, name: body.name, type: body.type, builtIn: false } });
  } catch (err) {
    if (err && err.code === 11000) return res.status(409).json({ error: 'That awarding body is already in the list.' });
    console.error('❌ Add awarding body error:', err);
    res.status(500).json({ error: 'Unable to add the awarding body right now. Please try again.' });
  }
});

app.get('/api/accreditations', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const rows = await db.collection('accreditations').find({}).sort({ validUntil: 1, createdAt: -1 }).toArray();
    const now = new Date();
    res.json(rows.map((a) => accreditationView(a, now)));
  } catch (err) {
    console.error('❌ Accreditations list error:', err);
    res.status(500).json({ error: 'Unable to load accreditations right now. Please try again.' });
  }
});

app.post('/api/accreditations', requireStaffAccess, async (req, res) => {
  const { error, value } = validateAccreditationInput(req.body || {});
  if (error) return res.status(400).json({ error });
  try {
    const db = getDb();
    const now = new Date().toISOString();
    const entry = await insertWithNextId(db.collection('accreditations'), (id) => ({
      id, ...value, createdAt: now, updatedAt: now,
      createdBy: req.session.user.name, createdByEmail: req.session.user.email
    }));
    await logActivity(db, req.session.user, 'ADD', `Accreditation added: ${value.body} — ${value.program} (${value.status})`, { category: 'Accreditation', status: 'success' });
    res.json({ success: true, accreditation: accreditationView(entry) });
  } catch (err) {
    console.error('❌ Accreditation create error:', err);
    res.status(500).json({ error: 'Unable to save the accreditation right now. Please try again.' });
  }
});

app.patch('/api/accreditations/:id', requireStaffAccess, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid accreditation id.' });
  const { error, value } = validateAccreditationInput(req.body || {});
  if (error) return res.status(400).json({ error });
  try {
    const db = getDb();
    const existing = await db.collection('accreditations').findOne({ id });
    if (!existing) return res.status(404).json({ error: 'Accreditation not found.' });
    const patch = { ...value, updatedAt: new Date().toISOString(), updatedBy: req.session.user.name, updatedByEmail: req.session.user.email };
    await db.collection('accreditations').updateOne({ id }, { $set: patch });
    const statusNote = existing.status !== value.status ? ` (status: ${existing.status} → ${value.status})` : '';
    await logActivity(db, req.session.user, 'EDIT', `Accreditation updated: ${value.body} — ${value.program}${statusNote}`, { category: 'Accreditation', status: 'success' });
    res.json({ success: true, accreditation: accreditationView({ ...existing, ...patch }) });
  } catch (err) {
    console.error('❌ Accreditation update error:', err);
    res.status(500).json({ error: 'Unable to update the accreditation right now. Please try again.' });
  }
});

// Archive / restore (2026-12-02) — the table's actions are Edit and Archive. An archived record is kept (nothing is
// deleted) but leaves the active list, the tiles, the Dashboard card and reports; "Show archived" brings it back to
// view, where it can be restored. Body: { archived: true | false }.
app.patch('/api/accreditations/:id/archive', requireStaffAccess, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid accreditation id.' });
  const archived = req.body && req.body.archived === true;
  try {
    const db = getDb();
    const existing = await db.collection('accreditations').findOne({ id });
    if (!existing) return res.status(404).json({ error: 'Accreditation not found.' });
    const now = new Date().toISOString();
    const patch = archived
      ? { archived: true, archivedAt: now, archivedBy: req.session.user.name, updatedAt: now }
      : { archived: false, restoredAt: now, restoredBy: req.session.user.name, updatedAt: now };
    await db.collection('accreditations').updateOne({ id }, { $set: patch });
    await logActivity(db, req.session.user, archived ? 'ARCHIVE' : 'RESTORE',
      `Accreditation ${archived ? 'archived' : 'restored'}: ${existing.body} — ${existing.program}`, { category: 'Accreditation', status: 'success' });
    res.json({ success: true, accreditation: accreditationView({ ...existing, ...patch }) });
  } catch (err) {
    console.error('❌ Accreditation archive error:', err);
    res.status(500).json({ error: 'Unable to update the accreditation right now. Please try again.' });
  }
});

app.delete('/api/accreditations/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid accreditation id.' });
  try {
    const db = getDb();
    const existing = await db.collection('accreditations').findOne({ id });
    if (!existing) return res.status(404).json({ error: 'Accreditation not found.' });
    await db.collection('accreditations').deleteOne({ id });
    await logActivity(db, req.session.user, 'DELETE', `Accreditation deleted: ${existing.body} — ${existing.program}`, { category: 'Accreditation', status: 'success' });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Accreditation delete error:', err);
    res.status(500).json({ error: 'Unable to delete the accreditation right now. Please try again.' });
  }
});

// ── COLLEGE ACTIVITIES (2026-11-30) ───────────────────────────────────────────────────────────────────────
// A College Dean records an activity its college carries out (a seminar, a mobility, a visit, …) and uploads
// the documents that activity requires. Which documents are required depends on the activity type
// (COLLEGE_ACTIVITY_TYPES below). The Dean keeps it as a Draft until every required document is in, then
// submits it to CIRL; Administrator/Staff review it (Approved, or Returned with remarks so the Dean can fix
// and submit again). Files go through the normal Document Library archive (requestType 'college-activity').
//   Draft → Pending → Approved | Returned → (Dean edits) → Pending …
const COLLEGE_ACTIVITY_DOCS = {
  proposal: 'Activity Proposal / Concept Note',
  memo: 'Approved Memorandum / Office Order',
  travel: 'Travel Authority / Travel Order',
  attendance: 'Attendance Sheet',
  certificate: 'Certificate of Participation / Completion',
  output: 'Research Output / Progress Report',
  narrative: 'Narrative Report',
  photos: 'Photo Documentation'
};
const COLLEGE_ACTIVITY_TYPES = {
  'Seminar / Workshop / Training': ['proposal', 'memo', 'attendance', 'narrative', 'photos'],
  'Conference / Forum': ['proposal', 'memo', 'certificate', 'narrative', 'photos'],
  'Student Mobility / Exchange': ['proposal', 'memo', 'travel', 'certificate', 'narrative'],
  'Faculty / Staff Mobility': ['proposal', 'memo', 'travel', 'certificate', 'narrative'],
  'Research Collaboration': ['proposal', 'memo', 'output', 'narrative'],
  'Benchmarking / Visit': ['proposal', 'memo', 'attendance', 'narrative', 'photos'],
  'Extension / Community Outreach': ['proposal', 'memo', 'attendance', 'narrative', 'photos'],
  'Cultural / Sports Exchange': ['proposal', 'memo', 'attendance', 'narrative', 'photos'],
  'Other': ['proposal', 'memo', 'narrative', 'photos']
};
const COLLEGE_ACTIVITY_MODES = ['Face-to-face', 'Online', 'Hybrid'];
const COLLEGE_ACTIVITY_EDITABLE = ['Draft', 'Returned'];

// Adds the checklist the pages show: every required document with the files uploaded for it, plus any
// "Other supporting document" files, and how many required documents are still missing.
function collegeActivityView(a) {
  const docs = Array.isArray(a.documents) ? a.documents : [];
  const required = (COLLEGE_ACTIVITY_TYPES[a.activityType] || COLLEGE_ACTIVITY_TYPES.Other).map((key) => ({
    key, label: COLLEGE_ACTIVITY_DOCS[key], files: docs.filter((d) => d.key === key)
  }));
  const done = required.filter((r) => r.files.length).length;
  return {
    ...a,
    checklist: required,
    otherFiles: docs.filter((d) => d.key === 'other'),
    requiredCount: required.length,
    completedCount: done,
    complete: done === required.length
  };
}

function validateCollegeActivityInput(body) {
  const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
  const isoDate = (v) => { const t = str(v, 10); return /^\d{4}-\d{2}-\d{2}$/.test(t) && !isNaN(new Date(t)) ? t : ''; };
  const participants = parseInt(body.participants, 10);
  const value = {
    title: str(body.title, 300),
    activityType: str(body.activityType, 80),
    startDate: isoDate(body.startDate),
    endDate: isoDate(body.endDate),
    mode: COLLEGE_ACTIVITY_MODES.includes(body.mode) ? body.mode : 'Face-to-face',
    venue: str(body.venue, 300),
    partnerInstitution: str(body.partnerInstitution, 300),
    country: str(body.country, 100),
    participants: Number.isInteger(participants) && participants >= 0 && participants < 1000000 ? participants : null,
    description: str(body.description, 4000)
  };
  if (!value.title) return { error: 'Enter the activity title.' };
  if (!COLLEGE_ACTIVITY_TYPES[value.activityType]) return { error: 'Choose the type of activity.' };
  if (!value.startDate) return { error: 'Enter the date of the activity.' };
  if (value.endDate && value.endDate < value.startDate) return { error: 'The end date cannot be before the start date.' };
  return { value };
}

const isCollegeActivityReviewer = (user) => !!user && REQUEST_REVIEWER_ROLES.includes(user.role);

// Only the Dean who created it may change it; Administrator/Staff may read every submitted one.
async function loadCollegeActivityFor(req, res, { forEdit } = {}) {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) { res.status(400).json({ error: 'Invalid activity id.' }); return null; }
  const db = getDb();
  const act = await db.collection('collegeactivities').findOne({ id });
  const user = req.session.user;
  const isOwner = !!act && act.createdByEmail === user.email;
  if (!act || (!isOwner && !(isCollegeActivityReviewer(user) && act.status !== 'Draft'))) {
    res.status(404).json({ error: 'Activity not found.' });
    return null;
  }
  if (forEdit) {
    if (!isOwner) { res.status(403).json({ error: 'Only the college that recorded this activity can change it.' }); return null; }
    if (!COLLEGE_ACTIVITY_EDITABLE.includes(act.status)) {
      res.status(409).json({ error: `This activity is ${act.status === 'Pending' ? 'waiting for CIRL review' : act.status.toLowerCase()} and can no longer be changed.` });
      return null;
    }
  }
  return act;
}

function publishCollegeActivity(act, action) {
  try {
    realtime.publish('collegeActivity.updated', { id: act.id, status: act.status, action },
      realtime.audience.merge(realtime.audience.roles(REQUEST_REVIEWER_ROLES), realtime.audience.emails([act.createdByEmail])));
  } catch (_) { /* realtime is best-effort */ }
}

function requireCollegeDean(req, res, next) {
  const user = req.session && req.session.user;
  if (!user) return denyAccess(req, res, 401, '/');
  if (user.role === 'Auth. Personnel') return next();
  return res.status(403).json({ error: 'Only a College Dean account can record college activities.' });
}

function requireCollegeActivityAccess(req, res, next) {
  const user = req.session && req.session.user;
  if (!user) return denyAccess(req, res, 401, '/');
  if (user.role === 'Auth. Personnel' || isCollegeActivityReviewer(user)) return next();
  return denyAccess(req, res, 403, homeForRole(user.role));
}

app.get('/api/college-activities/types', requireCollegeActivityAccess, (req, res) => {
  res.json({
    types: Object.keys(COLLEGE_ACTIVITY_TYPES).map((name) => ({
      name, required: COLLEGE_ACTIVITY_TYPES[name].map((key) => ({ key, label: COLLEGE_ACTIVITY_DOCS[key] }))
    })),
    modes: COLLEGE_ACTIVITY_MODES
  });
});

// The Dean's own activities (every status).
app.get('/api/college-activities/mine', requireCollegeDean, async (req, res) => {
  try {
    const rows = await getDb().collection('collegeactivities').find({ createdByEmail: req.session.user.email })
      .sort({ startDate: -1, createdAt: -1 }).toArray();
    res.json(rows.map(collegeActivityView));
  } catch (err) {
    console.error('❌ College activities (mine) error:', err);
    res.status(500).json({ error: 'Unable to load your activities right now. Please try again.' });
  }
});

// Administrator/Staff: every activity a college has submitted (drafts stay private to the Dean).
app.get('/api/college-activities', requireStaffAccess, async (req, res) => {
  try {
    const rows = await getDb().collection('collegeactivities').find({ status: { $ne: 'Draft' } })
      .sort({ submittedAt: -1, startDate: -1 }).toArray();
    res.json(rows.map(collegeActivityView));
  } catch (err) {
    console.error('❌ College activities list error:', err);
    res.status(500).json({ error: 'Unable to load college activities right now. Please try again.' });
  }
});

app.get('/api/college-activities/:id', requireCollegeActivityAccess, async (req, res) => {
  try {
    const act = await loadCollegeActivityFor(req, res);
    if (act) res.json(collegeActivityView(act));
  } catch (err) {
    console.error('❌ College activity read error:', err);
    res.status(500).json({ error: 'Unable to load the activity right now. Please try again.' });
  }
});

app.post('/api/college-activities', requireCollegeDean, async (req, res) => {
  const { error, value } = validateCollegeActivityInput(req.body || {});
  if (error) return res.status(400).json({ error });
  try {
    const db = getDb();
    const me = await db.collection('users').findOne({ email: req.session.user.email }, { projection: { unit: 1 } });
    const now = new Date().toISOString();
    const entry = await insertWithNextId(db.collection('collegeactivities'), (id) => ({
      id, ...value, unit: (me && me.unit) || req.session.user.unit || '',
      status: 'Draft', documents: [], remarks: '', history: [{ status: 'Draft', at: now, by: req.session.user.name }],
      createdBy: req.session.user.name, createdByEmail: req.session.user.email, createdAt: now, updatedAt: now
    }));
    await logActivity(db, req.session.user, 'ADD', `College activity added: ${value.title} (${value.activityType})`, { category: 'College Activity', status: 'success' });
    res.json({ success: true, activity: collegeActivityView(entry) });
  } catch (err) {
    console.error('❌ College activity create error:', err);
    res.status(500).json({ error: 'Unable to save the activity right now. Please try again.' });
  }
});

app.patch('/api/college-activities/:id', requireCollegeDean, async (req, res) => {
  const { error, value } = validateCollegeActivityInput(req.body || {});
  if (error) return res.status(400).json({ error });
  try {
    const act = await loadCollegeActivityFor(req, res, { forEdit: true });
    if (!act) return;
    const db = getDb();
    const patch = { ...value, updatedAt: new Date().toISOString() };
    await db.collection('collegeactivities').updateOne({ id: act.id }, { $set: patch });
    await logActivity(db, req.session.user, 'EDIT', `College activity updated: ${value.title}`, { category: 'College Activity', status: 'success' });
    res.json({ success: true, activity: collegeActivityView({ ...act, ...patch }) });
  } catch (err) {
    console.error('❌ College activity update error:', err);
    res.status(500).json({ error: 'Unable to update the activity right now. Please try again.' });
  }
});

// Only a Draft can be deleted (once CIRL has seen it, it stays on record).
app.delete('/api/college-activities/:id', requireCollegeDean, async (req, res) => {
  try {
    const act = await loadCollegeActivityFor(req, res, { forEdit: true });
    if (!act) return;
    if (act.status !== 'Draft') return res.status(409).json({ error: 'Only a draft can be deleted. This activity has already been sent to CIRL.' });
    const db = getDb();
    const docIds = (act.documents || []).map((d) => d.documentId).filter((x) => x != null);
    if (docIds.length) await db.collection('documents').updateMany({ id: { $in: docIds } }, { $set: { archived: true } });
    await db.collection('collegeactivities').deleteOne({ id: act.id });
    await logActivity(db, req.session.user, 'DELETE', `College activity draft deleted: ${act.title}`, { category: 'College Activity', status: 'success' });
    res.json({ success: true });
  } catch (err) {
    console.error('❌ College activity delete error:', err);
    res.status(500).json({ error: 'Unable to delete the activity right now. Please try again.' });
  }
});

// Upload one file for one required document (field "file", body "key"). A requirement can hold several files
// (e.g. several photos); "other" is for any extra supporting document.
app.post('/api/college-activities/:id/documents', requireCollegeDean, (req, res) => {
  uploadDoc.single('file')(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File is too large. Maximum size is 10MB.' : err.message });
    }
    if (err) {
      if (!err.clientSafe) console.error('❌ College activity upload error:', err);
      return res.status(400).json({ error: err.clientSafe ? err.message : 'Upload failed. Please try again.' });
    }
    const drop = () => { if (req.file) fs.unlink(req.file.path, () => {}); };
    if (!req.file) return res.status(400).json({ error: 'Choose a file to upload.' });
    try {
      const act = await loadCollegeActivityFor(req, res, { forEdit: true });
      if (!act) return drop();
      const key = String((req.body && req.body.key) || '');
      const required = COLLEGE_ACTIVITY_TYPES[act.activityType] || COLLEGE_ACTIVITY_TYPES.Other;
      if (key !== 'other' && !required.includes(key)) { drop(); return res.status(400).json({ error: 'This document is not part of this activity\'s requirements.' }); }
      if ((act.documents || []).length >= 40) { drop(); return res.status(400).json({ error: 'This activity already has the maximum number of files (40).' }); }
      if (!verifyMagicBytes(req.file)) { drop(); return res.status(400).json({ error: 'Unsupported file type. Only PDF, JPG, JPEG, PNG, and DOCX are accepted.' }); }
      const label = key === 'other' ? 'Supporting Document' : COLLEGE_ACTIVITY_DOCS[key];
      const { documentId, fileLink } = await archiveToDocumentLibrary(req.file.path, req.file.originalname, {
        documentType: label,
        title: `${label} – ${act.title}`
      }, {
        uploadedBy: req.session.user.name,
        uploadedByEmail: req.session.user.email,
        requestId: act.id,
        requestType: 'college-activity',
        uploadOnly: true
      });
      const file = {
        key, label, documentId, fileLink,
        originalFilename: req.file.originalname,
        uploadedAt: new Date().toISOString(),
        uploadedBy: req.session.user.name
      };
      const db = getDb();
      await db.collection('collegeactivities').updateOne({ id: act.id }, { $push: { documents: file }, $set: { updatedAt: file.uploadedAt } });
      await logActivity(db, req.session.user, 'UPLOAD', `College activity document uploaded: ${label} — ${act.title}`, { category: 'College Activity', status: 'success' });
      res.json({ success: true, activity: collegeActivityView({ ...act, documents: [...(act.documents || []), file] }) });
    } catch (e) {
      drop();
      console.error('❌ College activity document save error:', e);
      if (!res.headersSent) res.status(500).json({ error: 'Unable to save the file right now. Please try again.' });
    }
  });
});

app.delete('/api/college-activities/:id/documents/:documentId', requireCollegeDean, async (req, res) => {
  try {
    const act = await loadCollegeActivityFor(req, res, { forEdit: true });
    if (!act) return;
    const documentId = parseInt(req.params.documentId, 10);
    const file = (act.documents || []).find((d) => d.documentId === documentId);
    if (!file) return res.status(404).json({ error: 'File not found on this activity.' });
    const db = getDb();
    const remaining = act.documents.filter((d) => d.documentId !== documentId);
    await db.collection('collegeactivities').updateOne({ id: act.id }, { $set: { documents: remaining, updatedAt: new Date().toISOString() } });
    await db.collection('documents').updateOne({ id: documentId }, { $set: { archived: true } });
    await logActivity(db, req.session.user, 'DELETE', `College activity document removed: ${file.label} — ${act.title}`, { category: 'College Activity', status: 'success' });
    res.json({ success: true, activity: collegeActivityView({ ...act, documents: remaining }) });
  } catch (err) {
    console.error('❌ College activity document remove error:', err);
    res.status(500).json({ error: 'Unable to remove the file right now. Please try again.' });
  }
});

// Send to CIRL — only when every required document has at least one file.
app.post('/api/college-activities/:id/submit', requireCollegeDean, async (req, res) => {
  try {
    const act = await loadCollegeActivityFor(req, res, { forEdit: true });
    if (!act) return;
    const view = collegeActivityView(act);
    if (!view.complete) {
      const missing = view.checklist.filter((r) => !r.files.length).map((r) => r.label);
      return res.status(400).json({ error: `Upload the remaining required documents first: ${missing.join(', ')}.` });
    }
    const db = getDb();
    const now = new Date().toISOString();
    const resubmitted = act.status === 'Returned';
    const historyEntry = { status: 'Pending', at: now, by: req.session.user.name, note: resubmitted ? 'Resubmitted' : 'Submitted to CIRL' };
    await db.collection('collegeactivities').updateOne({ id: act.id }, {
      $set: { status: 'Pending', submittedAt: now, updatedAt: now },
      $push: { history: historyEntry }
    });
    // include the new history entry, so the page (and live listeners) show it without a refresh
    const updated = { ...act, status: 'Pending', submittedAt: now, history: [...(act.history || []), historyEntry] };
    await announceCollegeActivitySubmitted(db, req.session.user, updated, resubmitted);
    res.json({ success: true, activity: collegeActivityView(updated) });
  } catch (err) {
    console.error('❌ College activity submit error:', err);
    res.status(500).json({ error: 'Unable to submit the activity right now. Please try again.' });
  }
});

async function announceCollegeActivitySubmitted(db, user, act, resubmitted) {
  await logActivity(db, user, 'SUBMIT', `College activity ${resubmitted ? 'resubmitted' : 'submitted'}: ${act.title}`, { category: 'College Activity', status: 'success' });
  const reviewers = await db.collection('users').find({ role: { $in: REQUEST_REVIEWER_ROLES }, status: { $ne: 'Inactive' } }).toArray();
  if (reviewers.length) {
    await notifyReviewers(db, reviewers, {
      module: 'lifecycle', tag: 'College Activity', icon: 'ri-calendar-check-line', color: 'primary',
      title: `College activity ${resubmitted ? 'resubmitted' : 'submitted'}: ${act.title}`,
      desc: `${user.name}${act.unit ? ' (' + act.unit + ')' : ''} ${resubmitted ? 'resubmitted' : 'submitted'} "${act.title}" (${act.activityType}) with its required documents for review.`
    }, (role) => (role === 'Staff' ? '/staff/lifecycle' : '/lifecycle') + '?tab=activities&id=' + act.id);
  }
  publishCollegeActivity(act, 'submitted');
}

// New activity, sent straight to CIRL in one step (2026-11-30): the details and every required document in one
// multipart request — no draft. Each file's field name is "doc_<key>" (doc_proposal, doc_photos, doc_other …).
// Everything is checked BEFORE anything is saved; the activity is created as Pending only once all files are archived.
app.post('/api/college-activities/submit-new', requireCollegeDean, (req, res) => {
  uploadDoc.any()(req, res, async (err) => {
    const files = Array.isArray(req.files) ? req.files : [];
    const dropAll = () => files.forEach((f) => fs.unlink(f.path, () => {}));
    if (err instanceof multer.MulterError) {
      dropAll();
      return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'A file is too large. Maximum size is 10MB per file.' : err.message });
    }
    if (err) {
      dropAll();
      if (!err.clientSafe) console.error('❌ College activity submit-new upload error:', err);
      return res.status(400).json({ error: err.clientSafe ? err.message : 'Upload failed. Please try again.' });
    }
    const { error, value } = validateCollegeActivityInput(req.body || {});
    if (error) { dropAll(); return res.status(400).json({ error }); }
    const required = COLLEGE_ACTIVITY_TYPES[value.activityType];
    const keyOf = (f) => String(f.fieldname || '').replace(/^doc_/, '');
    if (files.length > 40) { dropAll(); return res.status(400).json({ error: 'Too many files (40 at most).' }); }
    if (files.some((f) => { const k = keyOf(f); return k !== 'other' && !required.includes(k); })) {
      dropAll(); return res.status(400).json({ error: 'A file was attached to a document this activity type does not require.' });
    }
    const missing = required.filter((k) => !files.some((f) => keyOf(f) === k)).map((k) => COLLEGE_ACTIVITY_DOCS[k]);
    if (missing.length) { dropAll(); return res.status(400).json({ error: `Upload the remaining required documents first: ${missing.join(', ')}.` }); }
    const bad = files.find((f) => !verifyMagicBytes(f));
    if (bad) { dropAll(); return res.status(400).json({ error: `"${bad.originalname}" is not a valid PDF, JPG, PNG or DOCX file.` }); }
    let act = null;
    const documents = [];
    try {
      const db = getDb();
      const user = req.session.user;
      const me = await db.collection('users').findOne({ email: user.email }, { projection: { unit: 1 } });
      const now = new Date().toISOString();
      act = await insertWithNextId(db.collection('collegeactivities'), (id) => ({
        id, ...value, unit: (me && me.unit) || user.unit || '',
        status: 'Pending', documents: [], remarks: '', submittedAt: now,
        history: [{ status: 'Pending', at: now, by: user.name, note: 'Submitted to CIRL' }],
        createdBy: user.name, createdByEmail: user.email, createdAt: now, updatedAt: now
      }));
      for (const f of files) {
        const key = keyOf(f);
        const label = key === 'other' ? 'Supporting Document' : COLLEGE_ACTIVITY_DOCS[key];
        const { documentId, fileLink } = await archiveToDocumentLibrary(f.path, f.originalname, {
          documentType: label, title: `${label} – ${act.title}`
        }, { uploadedBy: user.name, uploadedByEmail: user.email, requestId: act.id, requestType: 'college-activity', uploadOnly: true });
        documents.push({ key, label, documentId, fileLink, originalFilename: f.originalname, uploadedAt: new Date().toISOString(), uploadedBy: user.name });
      }
      await db.collection('collegeactivities').updateOne({ id: act.id }, { $set: { documents } });
      act.documents = documents;
      await announceCollegeActivitySubmitted(db, user, act, false);
      res.json({ success: true, activity: collegeActivityView(act) });
    } catch (e) {
      dropAll();
      console.error('❌ College activity submit-new error:', e);
      // Never leave a half-sent activity behind: remove it and retire the files already archived for it.
      if (act) {
        const db = getDb();
        await db.collection('collegeactivities').deleteOne({ id: act.id }).catch(() => {});
        const ids = documents.map((d) => d.documentId);
        if (ids.length) await db.collection('documents').updateMany({ id: { $in: ids } }, { $set: { archived: true } }).catch(() => {});
      }
      res.status(500).json({ error: 'Unable to submit the activity right now. Please try again.' });
    }
  });
});

// CIRL review: Approved, or Returned (remarks required) so the Dean can fix it and submit again.
app.patch('/api/college-activities/:id/review', requireStaffAccess, async (req, res) => {
  const decision = String((req.body && req.body.decision) || '');
  const remarks = String((req.body && req.body.remarks) || '').trim().slice(0, 2000);
  if (!['Approved', 'Returned'].includes(decision)) return res.status(400).json({ error: 'Choose Approve or Return.' });
  if (decision === 'Returned' && !remarks) return res.status(400).json({ error: 'Tell the college what to fix (remarks are required when returning an activity).' });
  try {
    const act = await loadCollegeActivityFor(req, res);
    if (!act) return;
    if (act.status !== 'Pending') return res.status(409).json({ error: `This activity is already ${act.status.toLowerCase()}.` });
    const db = getDb();
    const now = new Date().toISOString();
    const patch = { status: decision, remarks, reviewedBy: req.session.user.name, reviewedByEmail: req.session.user.email, reviewedAt: now, updatedAt: now };
    const historyEntry = { status: decision, at: now, by: req.session.user.name, note: remarks };
    await db.collection('collegeactivities').updateOne({ id: act.id }, {
      $set: patch,
      $push: { history: historyEntry }
    });
    await logActivity(db, req.session.user, decision === 'Approved' ? 'APPROVE' : 'RETURN', `College activity ${decision.toLowerCase()}: ${act.title}`, { category: 'College Activity', status: 'success' });
    await notifyUsers(db, [act.createdByEmail], {
      module: 'lifecycle', tag: 'College Activity', icon: decision === 'Approved' ? 'ri-checkbox-circle-line' : 'ri-arrow-go-back-line',
      color: decision === 'Approved' ? 'success' : 'warning',
      title: decision === 'Approved' ? `Activity approved: ${act.title}` : `Activity returned for revision: ${act.title}`,
      desc: decision === 'Approved'
        ? `CIRL approved "${act.title}" and its documents.${remarks ? ' Remarks: ' + remarks : ''}`
        : `CIRL returned "${act.title}". What to fix: ${remarks}`,
      link: '/personnel/monitoring?tab=activities&id=' + act.id
    });
    // include the new history entry, so the page (and live listeners) show it without a refresh
    const updated = { ...act, ...patch, history: [...(act.history || []), historyEntry] };
    publishCollegeActivity(updated, 'reviewed');
    res.json({ success: true, activity: collegeActivityView(updated) });
  } catch (err) {
    console.error('❌ College activity review error:', err);
    res.status(500).json({ error: 'Unable to save the review right now. Please try again.' });
  }
});

app.get('/api/achievements', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const achievements = await db.collection('achievements').find({}).sort({ dateAchieved: -1, createdAt: -1 }).toArray();
    res.json(achievements);
  } catch (err) {
    console.error('❌ Achievements list error:', err);
    res.status(500).json({ error: 'Unable to load achievements right now. Please try again.' });
  }
});

app.post('/api/achievements', requireStaffAccess, (req, res) => {
  uploadDoc.single('file')(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large. Maximum size is 10MB.' : err.message;
      return res.status(400).json({ error: message });
    }
    if (err) {
      if (!err.clientSafe) console.error('❌ Achievement create upload error:', err);
      return res.status(400).json({ error: err.clientSafe ? err.message : 'Upload failed. Please try again.' });
    }
    const title = (req.body.title || '').trim();
    const category = (req.body.category || '').trim();
    const description = (req.body.description || '').trim().slice(0, 4000);
    const organization = (req.body.organization || '').trim().slice(0, 300);
    const dateAchieved = (req.body.dateAchieved || '').trim();
    const drive = parseAchievementDriveLink(req.body.driveLink);
    if (drive.error) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: drive.error });
    }
    if (!title) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: 'An achievement title is required.' });
    }
    if (!ACHIEVEMENT_CATEGORIES.includes(category)) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: `Category must be one of: ${ACHIEVEMENT_CATEGORIES.join(', ')}.` });
    }
    if (req.file && !verifyMagicBytes(req.file)) {
      return res.status(400).json({ error: 'Unsupported file type. Only PDF, JPG, JPEG, and PNG are accepted.' });
    }
    try {
      const db = getDb();
      const fileFields = { fileLink: null, originalFilename: null, fileType: null, driveFileId: null };
      const entry = await insertWithNextId(db.collection('achievements'), (id) => ({
        id,
        title: title.slice(0, 300),
        category,
        description,
        organization,
        dateAchieved,
        driveLink: drive.value,
        ...fileFields,
        createdBy: req.session.user.name,
        createdByEmail: req.session.user.email,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        updatedBy: null,
        updatedByEmail: null
      }));
      if (req.file) {
        // 2026-11 Document Library archiving: every achievement file now goes straight through the same
        // archive pipeline as Partner Activities (archiveToDocumentLibrary), not the old separate
        // uploads/achievements/+Drive pipeline below (saveAchievementFile/deleteAchievementFile are kept
        // only as the fallback path for achievements created before this change — see PATCH/DELETE).
        // meta.achievementId links the new Document Library entry back to this achievement.
        const { documentId, fileLink } = await archiveToDocumentLibrary(req.file.path, req.file.originalname, {
          documentType: 'Achievement Certificate',
          title: `${entry.title} – ${category}`
        }, {
          uploadedBy: req.session.user.name,
          uploadedByEmail: req.session.user.email,
          achievementId: entry.id
        });
        const saved = {
          documentId, fileLink,
          originalFilename: req.file.originalname,
          fileType: EXT_MIME_TYPES[path.extname(req.file.originalname).toLowerCase()] || req.file.mimetype
        };
        await db.collection('achievements').updateOne({ id: entry.id }, { $set: saved });
        Object.assign(entry, saved);
      }
      await logActivity(db, req.session.user, 'ADD', `Achievement added: ${entry.title}`, { category: 'Achievement', status: 'success' });
      // 2026-11 (email-for-every-notification audit): achievements had no notification at all — the only
      // other viewers are Admin/Staff colleagues (this section is staff-only), so this just lets them
      // know without having to notice it themselves on the Dashboard. Excludes the actor.
      const achColleagues = await db.collection('users').find({
        role: { $in: ADMIN_NOTIFY_ROLES }, email: { $ne: req.session.user.email }, status: { $ne: 'Inactive' }
      }).toArray();
      if (achColleagues.length) {
        await notifyReviewers(db, achColleagues, {
          module: 'system', tag: 'Achievement', icon: 'ri-trophy-line', color: 'success',
          title: `New achievement added: ${entry.title}`,
          desc: `${req.session.user.name} added a new institutional achievement (${category}): "${entry.title}".`
        }, role => homeForRole(role));
      }
      res.json({ success: true, achievement: entry });
    } catch (err) {
      console.error('❌ Achievement create error:', err);
      if (req.file) fs.unlink(req.file.path, () => {});
      res.status(500).json({ error: 'Unable to save the achievement right now. Please try again.' });
    }
  });
});

app.patch('/api/achievements/:id', requireStaffAccess, (req, res) => {
  uploadDoc.single('file')(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large. Maximum size is 10MB.' : err.message;
      return res.status(400).json({ error: message });
    }
    if (err) {
      if (!err.clientSafe) console.error('❌ Achievement edit upload error:', err);
      return res.status(400).json({ error: err.clientSafe ? err.message : 'Upload failed. Please try again.' });
    }
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: 'Invalid achievement id.' });
    }
    const title = (req.body.title || '').trim();
    const category = (req.body.category || '').trim();
    if (!title) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: 'An achievement title is required.' });
    }
    if (!ACHIEVEMENT_CATEGORIES.includes(category)) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: `Category must be one of: ${ACHIEVEMENT_CATEGORIES.join(', ')}.` });
    }
    if (req.file && !verifyMagicBytes(req.file)) {
      return res.status(400).json({ error: 'Unsupported file type. Only PDF, JPG, JPEG, and PNG are accepted.' });
    }
    try {
      const db = getDb();
      const existing = await db.collection('achievements').findOne({ id });
      const driveForPatch = parseAchievementDriveLink(req.body.driveLink);
      if (driveForPatch.error) {
        if (req.file) fs.unlink(req.file.path, () => {});
        return res.status(400).json({ error: driveForPatch.error });
      }
      if (!existing) {
        if (req.file) fs.unlink(req.file.path, () => {});
        return res.status(404).json({ error: 'Achievement not found.' });
      }
      const patch = {
        title: title.slice(0, 300),
        category,
        description: (req.body.description || '').trim().slice(0, 4000),
        organization: (req.body.organization || '').trim().slice(0, 300),
        dateAchieved: (req.body.dateAchieved || '').trim(),
        driveLink: driveForPatch.value,
        updatedAt: new Date().toISOString(),
        updatedBy: req.session.user.name,
        updatedByEmail: req.session.user.email
      };
      if (req.file) {
        // Save the NEW file first (via the same Document Library archive pipeline as create, above). If
        // this throws, we fall straight to the catch below without ever touching the old file/reference
        // or the DB — the existing achievement keeps exactly what it had. Only once the new file is
        // confirmed archived do we retire the old one, so a replace can never end up losing the old
        // reference without the new one actually taking its place.
        const { documentId, fileLink } = await archiveToDocumentLibrary(req.file.path, req.file.originalname, {
          documentType: 'Achievement Certificate',
          title: `${title} – ${category}`
        }, {
          uploadedBy: req.session.user.name,
          uploadedByEmail: req.session.user.email,
          achievementId: id
        });
        Object.assign(patch, {
          documentId, fileLink,
          originalFilename: req.file.originalname,
          fileType: EXT_MIME_TYPES[path.extname(req.file.originalname).toLowerCase()] || req.file.mimetype
        });
        if (existing.documentId) {
          // The old file already has its own Document Library entry — mark it superseded (never
          // deleted), same convention as supersedePreviousRequestDocuments() for request documents.
          await retireAchievementDocument(db, existing, documentId);
        } else {
          // Legacy achievement from before this change: its file is still only on local disk/Drive via
          // the old pipeline, with no Document Library entry to supersede — clean it up the old way.
          await deleteAchievementFile(db, existing);
        }
      } else if (req.body.removeFile === '1' || req.body.removeFile === 'true') {
        if (existing.documentId) {
          await retireAchievementDocument(db, existing); // keep the library entry, mark it archived
        } else {
          await deleteAchievementFile(db, existing);
        }
        Object.assign(patch, { fileLink: null, originalFilename: null, fileType: null, driveFileId: null, documentId: null });
      }
      await db.collection('achievements').updateOne({ id }, { $set: patch });
      const updated = await db.collection('achievements').findOne({ id });
      await logActivity(db, req.session.user, 'EDIT', `Achievement updated: ${updated.title}`, { category: 'Achievement', status: 'success' });
      res.json({ success: true, achievement: updated });
    } catch (err) {
      console.error('❌ Achievement edit error:', err);
      // Stale multer temp path once archiveToDocumentLibrary()/saveAchievementFile() has already moved
      // it — a harmless no-op in that case. If the archive call itself succeeded but a step after it
      // (retiring the old entry, this request's own database update) failed, the new Document Library
      // entry is simply left as a complete, valid, if not-yet-linked, archived copy — never deleted.
      if (req.file) fs.unlink(req.file.path, () => {});
      res.status(500).json({ error: 'Unable to save the achievement right now. Please try again.' });
    }
  });
});

app.delete('/api/achievements/:id', requireStaffAccess, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid achievement id.' });
  try {
    const db = getDb();
    const existing = await db.collection('achievements').findOne({ id });
    if (!existing) return res.status(404).json({ error: 'Achievement not found.' });
    // Deleting the achievement never deletes its file: a Document-Library-backed one (existing.documentId)
    // keeps its entry, marked archived rather than removed; a legacy, pre-migration one falls back to the
    // old local/Drive cleanup, same as before this change.
    if (existing.documentId) {
      await retireAchievementDocument(db, existing);
    } else {
      await deleteAchievementFile(db, existing);
    }
    await db.collection('achievements').deleteOne({ id });
    await logActivity(db, req.session.user, 'DELETE', `Achievement deleted: ${existing.title}`, { category: 'Achievement', status: 'success' });
    res.json({ success: true, message: 'Achievement deleted successfully.' });
  } catch (err) {
    console.error('❌ Achievement delete error:', err);
    res.status(500).json({ error: 'Unable to delete the achievement right now. Please try again.' });
  }
});

// Mirrors GET /uploads/documents/:filename's Drive-first/local-fallback pattern, scoped to the
// achievements collection and a simple role gate (no per-record ownership — achievements are an
// institution-wide record Administrator/Staff manage together, not a personal upload).
app.get('/uploads/achievements/:filename', requireStaffAccess, async (req, res) => {
  const filename = path.basename(req.params.filename);
  try {
    const db = getDb();
    const achievement = await db.collection('achievements').findOne({ fileLink: '/uploads/achievements/' + filename });
    if (achievement && achievement.driveFileId) {
      try {
        const stream = await documentStorageService.downloadDocument(db, achievement.driveFileId);
        res.set('Content-Type', achievement.fileType || EXT_MIME_TYPES[path.extname(filename).toLowerCase()] || 'application/octet-stream');
        stream.on('error', (err) => {
          if (!res.headersSent) {
            const { httpStatus, publicMessage } = documentStorageService.classifyGoogleError(err);
            res.status(httpStatus).send(publicMessage);
          }
        });
        stream.pipe(res);
      } catch (err) {
        console.error('❌ Achievements: Drive download failed:', documentStorageService.describeGoogleError(err));
        const { httpStatus, publicMessage } = documentStorageService.classifyGoogleError(err);
        res.status(httpStatus).send(publicMessage);
      }
      return;
    }
    res.sendFile(path.join(ACHIEVEMENTS_DIR, filename), (err) => {
      if (err && !res.headersSent) res.status(404).send('Not found');
    });
  } catch (err) {
    res.status(500).send('Server error');
  }
});

app.get('/dashboard', requireAdmin, async (req, res) => {
  try {
    const db = getDb();
    const stats = await computeDashboardStats(db);
    res.render('administrator/admin_dashboard', {
      activePage: 'dashboard',
      user: req.session.user,
      ...stats
    });
  } catch (err) {
    console.error('Dashboard render error:', err);
    // Fallback: render with empty/safe defaults so the page still loads
    res.render('administrator/admin_dashboard', {
      activePage: 'dashboard',
      user: req.session.user,
      dashActive: 0, dashExpiring: 0, dashExpired: 0, dashTotal: 0,
      activePartnerships: [],
      insightRenewal: 'Could not load renewal data.',
      insightOptimization: 'Could not load optimization data.',
      yearlyTargetYear: new Date().getFullYear(), yearlyTarget: null, yearlyTargetProgress: null,
      yearlyTargetStatus: null, yearlyTargetDays: null
    });
  }
});

// Registry — 2026-09-05: consolidated into Monitoring (see /lifecycle below)
// to remove the heavy overlap between the two pages (duplicate stat cards,
// duplicate Urgent/Overview panels, two separate partnership tables). This
// route is now a compatibility redirect only — nothing about the underlying
// Registry data, schema, or POST/PATCH/DELETE /api/partnerships changed;
// only the standalone page and its nav entry were removed. Administrator-only,
// matching the page it forwards to.
app.get('/registry', requireAdmin, (req, res) => {
  res.redirect('/lifecycle');
});

// Monitoring (Administrator) — the single consolidated partnership-management
// page: KPI cards, Overview, DSS Smart Alerts, Urgent, and the full
// Partnership Registry (filters/search/Add/Edit/Renew/Delete), all reading
// from the one /api/partnerships source of truth. Narrowed from
// requirePersonnel to requireAdmin as part of the 2026-09-05 consolidation —
// Auth. Personnel's own Monitoring experience is intentionally untouched and
// keeps living at /personnel/lifecycle (still the original, simpler
// administrator/lifecycle view), so this page's Add/Edit/Renew/Delete
// controls never became reachable to a role that shouldn't have them.
app.get('/lifecycle', requireAdmin, (req, res) => {
  res.render('administrator/monitoring', { activePage: 'lifecycle', user: req.session.user });
});

// Administrator's own Notifications/Document Library pages. Auth. Personnel,
// potential_partner, and Staff all have their own dedicated, correctly-scoped
// equivalents (/personnel/notifications, /personnel/documents,
// /partner/notifications, /partner/documents, /staff/notifications,
// /staff/documents) — these bare routes are not a shared fallback for other
// roles, so requireAdmin (not requireAuth) keeps Staff/partner from ever
// landing on the Administrator's own sidebar.
app.get('/notifications', requireAdmin, (req, res) => {
  res.render('administrator/notifications', { activePage: 'notifications', user: req.session.user });
});

app.get('/documents', requireAdmin, (req, res) => {
  res.render('administrator/documents', { activePage: 'documents', user: req.session.user });
});

app.get('/calendar', requirePersonnel, (req, res) => {
  res.render('administrator/calendar', { activePage: 'calendar', user: req.session.user });
});

// Auth. Personnel access removed 2026-07-23 — Reports & Audit Trails are
// Administrator-only now (personnel had their own /personnel/reports page,
// also removed in the same change).
app.get('/reports', requireAdmin, (req, res) => {
  res.render('administrator/reports', { activePage: 'reports', user: req.session.user });
});

app.get('/users', requireAdmin, (req, res) => {
  res.render('users', { activePage: 'users', user: req.session.user });
});

// ── UNIFIED PARTNERSHIP REQUESTS PAGE ────────────────────────────────────────
app.get('/partnership-requests', requireAdmin, (req, res) => {
  res.render('administrator/partnership_requests', {
    activePage: 'access-requests',
    user: req.session.user
  });
});

// ── COLLEGE DEAN REQUESTS PAGE (Administrator) ───────────────────────────────
app.get('/college-requests', requireAdmin, (req, res) => {
  res.render('administrator/college_requests', {
    activePage: 'college-requests',
    user: req.session.user
  });
});

app.get('/admin/settings', requireAdmin, (req, res) => {
  res.render('administrator/admin_settings', {
    activePage: 'settings',
    user: req.session.user,
    userEmail: req.session.user ? req.session.user.email : ''
  });
});

// ── AUTH. PERSONNEL ROUTES ────────────────────────────────────────────────────
// College Dean (stored role "Auth. Personnel") sees Monitoring, Requests, Calendar and Settings/Profile
// (plus the header Notifications bell). It has NO Dashboard page (the
// personnel_dashboard view was deliberately removed), and the Notifications
// PAGE and Document Library below are closed to that role via
// denyDepartmentPage (see its definition above).
//
// /personnel/dashboard is kept ONLY as a safe redirect so an old bookmark or
// link can never hit a missing view (500): Auth. Personnel lands on its
// Monitoring home; Administrator (also admitted by requirePersonnel) goes to
// its own dashboard. Nothing renders here.
app.get('/personnel/dashboard', requirePersonnel, (req, res) => {
  res.redirect(homeForRole(req.session.user.role));
});

app.get('/personnel/requests', requirePersonnel, async (req, res) => {
  // The request form's Contact No. starts as the number saved in Settings (still editable for this one request).
  let contactNumber = '';
  try {
    const doc = await getDb().collection('users').findOne({ id: req.session.user.id }, { projection: { contactNumber: 1 } });
    contactNumber = (doc && doc.contactNumber) || '';
  } catch (err) {
    console.error('Request form: could not read the saved contact number:', err.message);
  }
  res.render('auth. personnel/personnel_requests', {
    activePage: 'requests',
    sidebarPartial: 'sidebar_personnel',
    user: req.session.user,
    contactNumber
  });
});

// Request tracking, moved off the Requests page (2026-07-25) to match the
// potential_partner Requests/Monitoring split — same /mine endpoints, no new
// backend routes needed.
app.get('/personnel/monitoring', requirePersonnel, (req, res) => {
  res.render('auth. personnel/personnel_monitoring', {
    activePage: 'monitoring',
    sidebarPartial: 'sidebar_personnel',
    user: req.session.user
  });
});

app.get('/personnel/lifecycle', requirePersonnel, (req, res) => {
  res.render('administrator/lifecycle', {
    activePage: 'lifecycle',
    sidebarPartial: 'sidebar_personnel',
    user: req.session.user
  });
});

app.get('/personnel/calendar', requirePersonnel, (req, res) => {
  res.render('administrator/calendar', {
    activePage: 'calendar',
    sidebarPartial: 'sidebar_personnel',
    user: req.session.user
  });
});

// Open to College Dean again (2026-09-26) so the header bell's "View All Notifications" works for it like for every
// other staff role. Every notification API it calls is already scoped to the signed-in user's own notifications.
app.get('/personnel/notifications', requirePersonnel, (req, res) => {
  res.render('administrator/notifications', {
    activePage: 'notifications',
    sidebarPartial: 'sidebar_personnel',
    user: req.session.user
  });
});

app.get('/personnel/documents', requirePersonnel, denyDepartmentPage, (req, res) => {
  res.render('administrator/documents', {
    activePage: 'documents',
    sidebarPartial: 'sidebar_personnel',
    user: req.session.user
  });
});

// College Dean Requests (2026-11; folded into /personnel/requests as a tab 2026-11 follow-up) — requests
// Administrator/Staff assign to this Dean specifically (MOA/MOU/Accreditation). This route no longer
// renders its own page (views/auth. personnel/college_requests.ejs is now unused but left in place rather
// than deleted) — it redirects into the "College Requests" tab on the Dean's existing Requests page, the
// same role-permission check (requirePersonnel) still gating it, so no old bookmark/link 404s and the Dean
// no longer has a separate College Requests sidebar item or primary navigation destination.
app.get('/personnel/college-requests', requirePersonnel, (req, res) => {
  const id = parseInt(req.query.id);
  res.redirect('/personnel/requests?open=cdr' + (id ? '&id=' + id : ''));
});

app.get('/personnel/settings', requirePersonnel, (req, res) => {
  res.render('auth. personnel/personnel_settings', {
    activePage: 'settings',
    sidebarPartial: 'sidebar_personnel',
    user: req.session.user,
    userEmail: req.session.user ? req.session.user.email : ''
  });
});

// ── STAFF ROUTES (2026-08-27 View-Only → Staff migration) ────────────────────
// Staff gets the same major modules as Administrator, minus destructive/
// security-sensitive actions (enforced server-side, not just hidden in the
// UI — see requireAdmin-only mutation routes throughout this file). Most
// pages below reuse the exact same shared Administrator templates via the
// sidebarPartial override, the same pattern already used for Auth. Personnel
// (see the personnel routes above) — Dashboard, Requests, and Settings get
// their own Staff-specific views instead, mirroring Personnel's equivalents.
app.get('/staff', requireStaffAccess, (req, res) => res.redirect('/staff/dashboard'));

// Staff uses the exact same Dashboard implementation as Administrator
// (2026-08-27 full-parity revision — no more duplicate staff_dashboard.ejs)
// — only the sidebarPartial and role-aware links inside admin_dashboard.ejs
// (isStaffRole) differ per role.
app.get('/staff/dashboard', requireStaffAccess, async (req, res) => {
  try {
    const db = getDb();
    const stats = await computeDashboardStats(db);
    res.render('administrator/admin_dashboard', {
      activePage: 'dashboard',
      sidebarPartial: 'sidebar_staff',
      user: req.session.user,
      ...stats
    });
  } catch (err) {
    console.error('Staff dashboard render error:', err);
    res.render('administrator/admin_dashboard', {
      activePage: 'dashboard',
      sidebarPartial: 'sidebar_staff',
      user: req.session.user,
      dashActive: 0, dashExpiring: 0, dashExpired: 0, dashTotal: 0,
      activePartnerships: [],
      insightRenewal: 'Could not load renewal data.',
      insightOptimization: 'Could not load optimization data.',
      yearlyTargetYear: new Date().getFullYear(), yearlyTarget: null, yearlyTargetProgress: null,
      yearlyTargetStatus: null, yearlyTargetDays: null
    });
  }
});

app.get('/staff/calendar', requireStaffAccess, (req, res) => {
  res.render('administrator/calendar', {
    activePage: 'calendar',
    sidebarPartial: 'sidebar_staff',
    user: req.session.user
  });
});

// "Monitoring" — same consolidated Partnership Registry + Overview + DSS +
// Urgent page Administrator's own sidebar labels "Monitoring" (2026-09-05
// consolidation of the former separate Registry page into this one).
app.get('/staff/lifecycle', requireStaffAccess, (req, res) => {
  res.render('administrator/monitoring', {
    activePage: 'lifecycle',
    sidebarPartial: 'sidebar_staff',
    user: req.session.user
  });
});

// Requests — the same Administrator review page (partnership_requests.ejs
// role-gates its own Approve/Reject/Review actions to Administrator only).
// Staff sees a read-only "View" mode of their own submitted requests — as of
// 2026-08-27, Staff can no longer submit a Partnership or Document Request as themselves (the old
// "+ New Partnership Request" button and the staff_request_access.ejs form were removed; see
// requireRequester, which still excludes Staff from every request-mutating route). The one exception
// (2026-11) is starting a Partnership Request addressed to a chosen partner — see
// requireRequesterOrInstitutionInitiator and the "Request Partnership" button/modal below.
app.get('/staff/requests', requireStaffAccess, (req, res) => {
  res.render('administrator/partnership_requests', {
    activePage: 'access-requests',
    sidebarPartial: 'sidebar_staff',
    user: req.session.user
  });
});

// College Dean Requests (2026-11) — create/assign/monitor MOA, MOU, and Accreditation requests to a
// specific College Dean. Same shared-template-with-its-own-sidebar pattern as every other Staff page
// above; the Administrator-only equivalent (no sidebarPartial override) is registered below, next to
// /partnership-requests.
app.get('/staff/college-requests', requireStaffAccess, (req, res) => {
  res.render('administrator/college_requests', {
    activePage: 'college-requests',
    sidebarPartial: 'sidebar_staff',
    user: req.session.user
  });
});

// LAU (2026-10) — read-only Partnership Request monitoring. Reuses the exact same template Administrator/
// Staff use (administrator/partnership_requests) rather than a duplicate page, matching the pattern already
// established for Staff above. The template's own IS_ADMIN flag (false for LAU) already makes every
// write-capable element — Approve/Reject, the Google Docs draft-management box, the editable status badge
// — read-only with no further change; IS_LAU (see that template) additionally keeps this role to the
// Partnership Requests tab only, since Document Requests is a separate, out-of-scope workflow bundled into
// the same page. This is also LAU's home/landing page (homeForRole above) — like potential_partner, LAU has
// no separate Dashboard.
// LAU's Notifications page — the same page every other role uses; it only ever lists the user's own notifications.
app.get('/lau/notifications', requireLau, (req, res) => {
  res.render('administrator/notifications', {
    activePage: 'notifications',
    sidebarPartial: 'sidebar_lau',
    user: req.session.user
  });
});

app.get('/lau/monitoring', requireLau, (req, res) => {
  res.render('administrator/partnership_requests', {
    activePage: 'access-requests',
    sidebarPartial: 'sidebar_lau',
    user: req.session.user
  });
});

// Registry — 2026-09-05: consolidated into Monitoring, same as the
// Administrator /registry route above. Compatibility redirect only.
app.get('/staff/registry', requireStaffAccess, (req, res) => {
  res.redirect('/staff/lifecycle');
});

app.get('/staff/documents', requireStaffAccess, (req, res) => {
  res.render('administrator/documents', {
    activePage: 'documents',
    sidebarPartial: 'sidebar_staff',
    user: req.session.user
  });
});

// Reports & Analytics — Reports / Audit Trail / Strategic Insights (DSS) are
// all tabs within this one template. GET /api/activitylogs (the Audit Trail
// tab's data source) scopes Staff to their own records only — see that route.
app.get('/staff/reports', requireStaffAccess, (req, res) => {
  res.render('administrator/reports', {
    activePage: 'reports',
    sidebarPartial: 'sidebar_staff',
    user: req.session.user
  });
});

// User Management — view-only for Staff (users.ejs role-gates Add User/Edit/
// Deactivate to Administrator only); POST/PATCH/DELETE /api/users stay
// requireAdmin-only regardless of what the UI shows.
app.get('/staff/users', requireStaffAccess, (req, res) => {
  res.render('users', {
    activePage: 'users',
    sidebarPartial: 'sidebar_staff',
    user: req.session.user
  });
});

app.get('/staff/notifications', requireStaffAccess, (req, res) => {
  res.render('administrator/notifications', {
    activePage: 'notifications',
    sidebarPartial: 'sidebar_staff',
    user: req.session.user
  });
});

app.get('/staff/settings', requireStaffAccess, (req, res) => {
  res.render('staff/staff_settings', {
    activePage: 'settings',
    sidebarPartial: 'sidebar_staff',
    user: req.session.user,
    userEmail: req.session.user ? req.session.user.email : ''
  });
});

// ── POTENTIAL PARTNER ROUTES ──────────────────────────────────────────────────
// External organizations applying for / managing an official partnership with CSPC.
// Partner has NO Dashboard, Document Library or Notifications page (removed from
// its UI; the header Notifications bell remains). Requests, Monitoring, Calendar
// and Settings are what's left, and Monitoring is the landing page (homeForRole).
// The three removed URLs are kept ONLY as safe redirects so an old bookmark or
// notification link can never 404/500. The shared notification system, its APIs
// and the document APIs are untouched — Administrator/Staff/Department use them.
app.get('/partner', requirePartner, (req, res) => res.redirect(homeForRole(req.session.user.role)));
for (const removedPartnerPage of ['/partner/dashboard', '/partner/documents']) {
  app.get(removedPartnerPage, requirePartner, (req, res) => res.redirect(homeForRole(req.session.user.role)));
}

// Partner's Notifications page (2026-11, back again) — the same page every role uses; it only ever lists the
// Partner's OWN notifications (GET /api/notifications/mine is scoped to the signed-in user's e-mail).
app.get('/partner/notifications', requirePartner, (req, res) => {
  res.render('administrator/notifications', {
    activePage: 'notifications', sidebarPartial: 'sidebar_partner', user: req.session.user
  });
});

app.get('/partner/requests', requirePartner, (req, res) => {
  res.render('potential_partner/partner_requests', {
    activePage: 'requests', sidebarPartial: 'sidebar_partner', user: req.session.user
  });
});

app.get('/partner/calendar', requirePartner, (req, res) => {
  res.render('potential_partner/partner_calendar', {
    activePage: 'calendar', sidebarPartial: 'sidebar_partner', user: req.session.user
  });
});

app.get('/partner/monitoring', requirePartner, (req, res) => {
  res.render('potential_partner/partner_monitoring', {
    activePage: 'monitoring', sidebarPartial: 'sidebar_partner', user: req.session.user
  });
});

app.get('/partner/settings', requirePartner, (req, res) => {
  res.render('potential_partner/partner_settings', {
    activePage: 'settings', sidebarPartial: 'sidebar_partner', user: req.session.user,
    userEmail: req.session.user ? req.session.user.email : ''
  });
});

// ── PARTNER PROFILE / SETTINGS API ────────────────────────────────────────────
// Unlike the admin/personnel profile docs (keyed by `role` — shared by every
// user of that role), partner profiles are keyed by `email` since there can be
// many distinct partner organizations, each needing their own profile.
app.get('/api/partner/profile', requirePartner, async (req, res) => {
  try {
    const db = getDb();
    const doc = await db.collection('profiles').findOne({ email: req.session.user.email });
    const userDoc = await db.collection('users').findOne({ id: req.session.user.id }, { projection: { avatarUrl: 1, googleAvatarUrl: 1, contactNumber: 1, website: 1 } });
    // Contact Number and School / Institution Website are set during account setup and read-only here.
    res.json({ ...(doc ? doc.profile : {}), contactNumber: (userDoc && userDoc.contactNumber) || '', website: (userDoc && userDoc.website) || '', avatarUrl: avatarUrlFor(userDoc) });
  } catch (err) {
    console.error('❌ Partner profile load error:', err);
    res.status(500).json({ error: 'Unable to load your profile right now. Please try again.' });
  }
});

app.post('/api/partner/profile', requirePartner, async (req, res) => {
  // contactNumber is NOT taken from the request: it is set during account setup and cannot be changed here.
  const { organization, contactName, address, notifyRequestUpdates, notifyApprovals, notifyDocuments, notifyMeetings, notifyRenewals } = req.body;
  try {
    const db = getDb();
    const owner = await db.collection('users').findOne({ id: req.session.user.id }, { projection: { contactNumber: 1 } });
    const profile = {
      organization: organization || '',
      contactName: contactName || '',
      email: req.session.user.email,
      contactNumber: (owner && owner.contactNumber) || '',
      address: address || '',
      notifyRequestUpdates: notifyRequestUpdates !== false,
      notifyApprovals: notifyApprovals !== false,
      notifyDocuments: notifyDocuments !== false,
      notifyMeetings: notifyMeetings !== false,
      notifyRenewals: notifyRenewals !== false
    };
    await db.collection('profiles').updateOne(
      { email: req.session.user.email },
      { $set: { email: req.session.user.email, profile } },
      { upsert: true }
    );
    if (contactName) {
      req.session.user.name = contactName;
      await db.collection('users').updateOne({ email: req.session.user.email }, { $set: { name: contactName, organization: organization || '' } });
      await propagateRequestorName(db, req.session.user.email, contactName);
    }
    res.json({ success: true, profile });
  } catch (err) {
    console.error('❌ Partner profile save error:', err);
    res.status(500).json({ error: 'Unable to save your profile right now. Please try again.' });
  }
});

app.post('/api/partner/password', partnerPasswordLimiter, requirePartner, async (req, res) => {
  const { oldPassword, newPassword } = req.body;
  try {
    const db = getDb();
    // Look up by the stable numeric id, not email, for the same reason as the
    // admin/personnel password routes — id never drifts from the session.
    const userId = req.session.user.id;
    const userDoc = await db.collection('users').findOne({ id: userId });
    const passwordMatches = await verifyPassword(oldPassword, userDoc && userDoc.password);
    if (!passwordMatches)
      return res.status(400).json({ error: 'Current password is incorrect.' });
    if (!isStrongPassword(newPassword))
      return res.status(400).json({ error: PASSWORD_POLICY_MESSAGE });
    // $inc sessionVersion (2026-10 authentication hardening): revokes every OTHER already-open session for
    // this same account (picked up by the revalidation middleware above) — endSessionAfterPasswordChange()
    // below only ever ends THIS one request's own session, never reaches any other device/browser.
    await db.collection('users').updateOne({ id: userId }, { $set: { password: await hashPassword(newPassword) }, $inc: { sessionVersion: 1 } });
    return endSessionAfterPasswordChange(req, res);
  } catch (err) {
    console.error('❌ Partner password change error:', err);
    res.status(500).json({ error: 'Unable to update password right now. Please try again.' });
  }
});

// ── PROFILE PICTURE (every role) ──────────────────────────────────────────────
// The photo lives on the user's own `users` record (avatarUrl) and is copied into the session, so the header and
// sidebar of every page can show it. An account with no photo shows DEFAULT_AVATAR_URL. Uploading replaces the
// previous file on disk. Before this, only Partners could upload (stored in `profiles`, and wiped by the next profile
// save, which rewrites that whole document) and the other roles' Settings kept the photo in browser storage only.
// 2026-11 audit fix (High #3): the uploaded bytes are read from multer's temp disk file, stored
// directly in MongoDB (`avatars`, keyed by the same never-reused filename avatarUrl already embeds),
// and the temp file is then deleted — Mongo is the only persistent copy from this point on, immune to
// Render's free-plan disk wipe on every redeploy. avatarUrl itself keeps the exact same
// /uploads/avatars/<filename> shape as before, so nothing downstream (session, every <img src>) changes.
async function saveAvatarUpload(req, res) {
  uploadAvatar.single('avatar')(req, res, async (err) => {
    if (err) {
      if (!err.clientSafe) console.error('❌ Avatar upload error:', err);
      return res.status(400).json({ error: err.clientSafe ? err.message : 'Upload failed. Please try again.' });
    }
    if (!req.file) return res.status(400).json({ error: 'No image was uploaded.' });
    if (!verifyMagicBytes(req.file)) {
      return res.status(400).json({ error: 'Unsupported file type. Only JPG, JPEG, and PNG are accepted.' });
    }
    try {
      const db = getDb();
      const avatarUrl = `/uploads/avatars/${req.file.filename}`;
      const data = fs.readFileSync(req.file.path);
      await db.collection('avatars').insertOne({
        _id: req.file.filename, data: new Binary(data), mimetype: req.file.mimetype,
        uploadedBy: req.session.user.email, uploadedAt: new Date().toISOString()
      });
      fs.unlink(req.file.path, () => { }); // best-effort cleanup of our own transient temp file
      const previous = await db.collection('users').findOne({ id: req.session.user.id }, { projection: { avatarUrl: 1 } });
      await db.collection('users').updateOne({ id: req.session.user.id }, { $set: { avatarUrl } });
      req.session.user.avatarUrl = avatarUrl;
      // Unlike the Head's e-signature (which must keep every old version for a Completed form's
      // snapshot), an avatar has no such history requirement — the previous photo is deleted outright,
      // matching the original disk-based behavior exactly.
      await deleteUploadedAvatar(db, previous && previous.avatarUrl);
      res.json({ success: true, avatarUrl });
    } catch (e) {
      fs.unlink(req.file.path, () => { });
      console.error('❌ Avatar upload error:', e);
      res.status(500).json({ error: 'Unable to save the uploaded photo right now. Please try again.' });
    }
  });
}

// Only ids this app stored under /uploads/avatars/ are ever deleted — never the default image or any other path.
async function deleteUploadedAvatar(db, url) {
  const match = typeof url === 'string' && url.match(/^\/uploads\/avatars\/([A-Za-z0-9._-]+)$/);
  if (match) await db.collection('avatars').deleteOne({ _id: match[1] }).catch(() => {});
}

// Partner photos uploaded before avatarUrl moved onto the users record were kept in profiles.profile.avatarUrl.
// Copied over once at startup (idempotent: only users that have no avatarUrl yet are touched).
async function migrateLegacyPartnerAvatars() {
  const db = getDb();
  const legacy = await db.collection('profiles').find({ 'profile.avatarUrl': { $exists: true, $ne: '' } }, { projection: { email: 1, 'profile.avatarUrl': 1 } }).toArray();
  for (const doc of legacy) {
    await db.collection('users').updateOne(
      { email: doc.email, $or: [{ avatarUrl: { $exists: false } }, { avatarUrl: '' }] },
      { $set: { avatarUrl: doc.profile.avatarUrl } }
    );
  }
}

app.post('/api/profile/avatar', requireAuth, saveAvatarUpload);
app.post('/api/partner/avatar', requirePartner, saveAvatarUpload); // older URL used by Partner Settings; same handler

// ── 404 ───────────────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).send('<h2>404 — Page not found</h2><a href="/">Go home</a>');
});

// A failure reaching the global error handler whose root cause is "the database is not reachable" (the
// MongoDB driver's own error classes for a dropped/unreachable connection, a failed server-selection
// attempt, or an operation that timed out — plus getDb()'s own synchronous guard before connectDB() has
// ever completed). Deliberately narrow: only genuine connectivity failures qualify, never a validation or
// application-logic error that happens to come from a DB call, so this never masks a real bug as "DB is down".
const DB_DOWN_ERROR_NAMES = new Set([
  'MongoNetworkError', 'MongoServerSelectionError', 'MongoTimeoutError',
  'MongoNotConnectedError', 'MongoTopologyClosedError', 'MongoServerClosedError'
]);
function isDatabaseDownError(err) {
  if (!err) return false;
  if (err.message === 'Database not initialized. Call connectDB first.') return true;
  return !!(err.name && DB_DOWN_ERROR_NAMES.has(err.name));
}

// Self-contained — no layout/partials, no external stylesheet or font — so it still renders correctly even
// though the thing that just failed is the app's own data layer; the same copy/tone as the client-side
// system-status banner (public/js/ciprms-system-status.js), just as a full page for the case where the
// failure happened before that page (and its banner script) ever got to render at all.
function renderDatabaseDownPage(res) {
  res.status(503).send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>CIPRMS — Temporarily Unavailable</title>
<style>
  body{margin:0;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;background:#f8f9fa;color:#212529;
    display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;box-sizing:border-box;}
  .card{max-width:480px;background:#fff;border-top:4px solid #f06548;border-radius:6px;
    box-shadow:0 2px 10px rgba(0,0,0,.08);padding:32px;text-align:center;}
  .card h1{font-size:19px;margin:12px 0 8px;}
  .card p{font-size:14px;color:#495057;line-height:1.5;margin:0 0 20px;}
  .actions{display:flex;gap:10px;justify-content:center;}
  .btn{display:inline-block;padding:8px 18px;border-radius:4px;font-size:13.5px;text-decoration:none;cursor:pointer;border:1px solid #ced4da;}
  .btn-primary{background:#f06548;color:#fff;border-color:#f06548;}
  .btn-light{background:#fff;color:#212529;}
</style></head>
<body>
  <div class="card">
    <div style="font-size:32px;" role="img" aria-label="Warning">⚠️</div>
    <h1>CIPRMS is currently unavailable</h1>
    <p>The database is not responding, so most pages and actions will fail until it recovers. Please try again shortly.</p>
    <div class="actions">
      <button type="button" class="btn btn-primary" onclick="location.reload()">Retry</button>
      <a class="btn btn-light" href="/">Go home</a>
    </div>
  </div>
</body></html>`);
}

// ── GLOBAL ERROR HANDLER ────────────────────────────────────────────────────
// Last-resort fallback for anything not already caught by a route's own
// try/catch — every route here already handles its own expected failure
// modes (validation errors, etc.) and returns its own message, so this only
// fires for genuinely unexpected failures (a throw outside any try/catch, or
// — since Express 5 auto-forwards rejected promises from async handlers to
// error middleware — an unhandled async rejection). Logs the real error
// server-side but never leaks it to the client, regardless of NODE_ENV
// (S13, Roadmap v2 Phase G4, docs/SYSTEM_AUDIT_2026-07-16.md).
//
// A database-connectivity failure gets its own friendlier "service unavailable" response (matching the
// client-side status banner's look/copy) ahead of the generic 500 fallback below, since it's an expected,
// recoverable outage rather than an application bug — the plain 500 page remains the fallback for anything
// that isn't recognizably a DB-down condition.
app.use((err, req, res, next) => {
  console.error('❌ Unhandled error:', err);
  if (res.headersSent) return next(err);
  const wantsJson = req.path.startsWith('/api/') || req.xhr || (req.headers.accept || '').includes('application/json');
  const dbDown = isDatabaseDownError(err);
  if (wantsJson) {
    res.status(dbDown ? 503 : 500).json({
      error: dbDown ? 'The database is not responding. Please try again shortly.' : 'An unexpected server error occurred.',
      ...(dbDown ? { code: 'DB_UNAVAILABLE' } : {})
    });
  } else if (dbDown) {
    renderDatabaseDownPage(res);
  } else {
    res.status(500).send('<h2>500 — Something went wrong</h2><a href="/">Go home</a>');
  }
});

// ── START ─────────────────────────────────────────────────────────────────────
// Only actually bind/connect/open-a-browser when this file is run directly
// (`node cirl.js`) — not when required as a module (e.g. by the test suite),
// which just needs the bare `app` to drive with supertest against its own
// test-managed DB connection.
if (require.main === module) {
  // The port opens immediately — required for Render's (and similar platforms') liveness/port-scan check,
  // which cancels the deploy outright if no port is open within its own short window after boot. See the
  // DB READINESS GATE comment near the top of this file for the other half of this: real requests are held
  // off by that middleware, independently of when this socket itself opens.
  const url = `http://localhost:${PORT}`;
  app.listen(PORT, () => {
    console.log(`CIPRMS server running → ${url}`);
  });

  (async () => {
    try {
      await connectDB();
      await ensureBootstrapAdmins();
      appStartupReady = true;
    } catch (err) {
      // 2026-09-08 Phase 5 production-readiness fix: exiting (rather than logging and continuing) lets the
      // host's process supervisor (Render, systemd, Docker, etc.) restart the service and retry the
      // connection, instead of an outage persisting until someone notices the app is up but non-functional.
      // Matches the same fail-closed philosophy already applied to a missing MONGO_URI in db.js — a real DB
      // outage should surface as a restart, not silence. The port is already open at this point (by design,
      // above) — process.exit(1) still correctly takes it back down rather than leaving a zombie listener.
      console.error('❌ Failed to connect to MongoDB on startup — exiting so the process can be restarted:', err);
      process.exit(1);
    }
    // The DB READINESS GATE above now lets real requests through from this point on (it reads db.js's own
    // isConnected(), which connectDB() just satisfied) — nothing further to do to "turn it on".
    console.log(emailService.isConfigured()
      ? '✅ Email notifications configured (MAIL_USER set).'
      : '⚠️  Email notifications NOT configured — set RESEND_API_KEY and MAIL_USER to enable e-mail delivery (see .env.example).');
    console.log(require('./services/aiExtractionService').statusLine());
    validateGoogleCallbackUrlAtStartup();
    await migrateLegacyPartnerAvatars().catch(err => console.error('⚠️  Partner avatar migration skipped:', err.message));
    // Database backup copies for documents that only exist on this server's disk (see saveDbCopy).
    require('./services/documentLibraryService').backfillDbCopies(getDb())
      .then((n) => { if (n) console.log(`✓ Document Library: saved ${n} local-only file(s) to the database backup.`); })
      .catch((err) => console.error('⚠️  Document Library backup copy skipped:', err.message));
    await runLifecycleCheck(); // catch up immediately on startup, don't wait for the first interval tick
    setInterval(runLifecycleCheck, LIFECYCLE_CHECK_INTERVAL_MS);
    try {
      const { default: open } = await import('open');
      open(url);
    } catch (err) {
      console.log('Could not auto-open browser, but server is running');
    }
  })();
}

module.exports = app;