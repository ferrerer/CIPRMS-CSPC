#!/usr/bin/env node
// Initial database seeder (2026-12) — creates the one Administrator account a brand-new (or freshly
// restored) CIPRMS database needs before anyone can sign in, and nothing else: required roles/permissions
// are code-defined (VALID_USER_ROLES in cirl.js — there is no "roles" collection to seed), and reference
// data (responsibleunits) is already seeded idempotently by db.js's own connectDB() on every app startup —
// this script calls that same connectDB(), so running it also gets that for free, exactly as a normal
// `node cirl.js` start would.
//
// SAFETY — read this before running:
//   - This script NEVER reads process.env.MONGO_URI from `.env`. The target database is ALWAYS an
//     explicitly supplied --uri (or SEED_MONGO_URI env var) — there is no default, and no fallback to
//     whatever the app itself is configured to use. `.env` is never touched.
//   - That URI is hard-gated by services/testDatabaseGuard.js's isLocalMongoUri() — true only for a
//     loopback host (127.0.0.1 / localhost / ::1). A non-local URI (including any Atlas mongodb+srv://
//     address) is refused outright unless --i-understand-this-is-production is ALSO passed explicitly.
//   - This script never requires ../cirl.js — requiring that file runs the whole Express app as a side
//     effect (including its own connectDB() call against .env's MONGO_URI), which would defeat every
//     safeguard above. It only ever requires ../db.js, after validating and installing the target URI into
//     process.env.MONGO_URI for THIS PROCESS ONLY.
//   - Password hashing uses bcrypt at the same cost factor (12) cirl.js's own BCRYPT_SALT_ROUNDS constant
//     uses (verified by reading cirl.js directly — not re-exported from it, to avoid the require() problem
//     above).
//   - Idempotent: if ANY Administrator account already exists, nothing is created and nothing is modified.
//     If --admin-email belongs to an existing (non-Administrator) account, the script refuses rather than
//     silently changing that account's role.
//
// Usage (local — the only mode this task asks to actually run):
//   node scripts/seed.js --uri="mongodb://127.0.0.1:27017/ciprms" --admin-email="you@example.com"
//
// Usage (production — NEVER run by an automated assistant; requires a second, explicit flag on top of the
// URI itself, and separate human approval before ever being executed):
//   node scripts/seed.js --uri="<the real Atlas URI>" --admin-email="..." --i-understand-this-is-production
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const { isLocalMongoUri } = require('../services/testDatabaseGuard');

// Matches cirl.js's own `const BCRYPT_SALT_ROUNDS = 12;` exactly — verified by reading cirl.js at the time
// this script was written. If that constant is ever changed there, update this one to match.
const BCRYPT_SALT_ROUNDS = 12;

function parseArgs(argv) {
  const args = {};
  for (const arg of argv) {
    const m = /^--([a-zA-Z0-9-]+)(?:=(.*))?$/.exec(arg);
    if (m) args[m[1]] = m[2] === undefined ? true : m[2];
  }
  return args;
}

function printUsageAndExit(message) {
  if (message) console.error(`❌ ${message}\n`);
  console.error(`Usage:
  node scripts/seed.js --uri="mongodb://127.0.0.1:27017/ciprms" --admin-email="you@example.com" [--admin-name="Name"]

Required:
  --uri            Target MongoDB URI. Must be a loopback address (127.0.0.1 / localhost / ::1) unless
                    --i-understand-this-is-production is ALSO passed. NEVER read from .env/MONGO_URI.
  --admin-email     Email for the initial Administrator account — must be the exact address you (or whoever
                    will administer CIPRMS) will sign in with, whether via Google or a password. No account
                    is created without this; nothing is ever guessed or defaulted.

Optional:
  --admin-name      Display name for the admin account (default: "Administrator").
  --i-understand-this-is-production
                    Required IN ADDITION to --uri to target any non-local database. Without it, a non-local
                    --uri is refused outright before anything else runs.
`);
  process.exit(1);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const uri = args.uri || process.env.SEED_MONGO_URI;
  if (!uri) printUsageAndExit('--uri (or SEED_MONGO_URI) is required. This is never inferred from .env.');
  if (!args['admin-email']) printUsageAndExit('--admin-email is required.');

  const targetUri = String(uri);
  const isLocal = isLocalMongoUri(targetUri);
  if (!isLocal && !args['i-understand-this-is-production']) {
    printUsageAndExit(
      'The supplied --uri is not a loopback (local) MongoDB address. Refusing to proceed. ' +
      'If you have separately decided and been approved to seed production, re-run with ' +
      '--i-understand-this-is-production added. Otherwise, use a local MongoDB URI instead.'
    );
  }

  // Installed into process.env for THIS PROCESS ONLY, after the validation above — db.js reads
  // process.env.MONGO_URI at connectDB() time (not at require time), so this never touches the real .env
  // file on disk and cannot leak into any other process.
  process.env.MONGO_URI = targetUri;
  if (!process.env.NODE_ENV) process.env.NODE_ENV = isLocal ? 'development' : 'production';

  // Required here, not at the top of the file — db.js validates MONGO_URI as soon as it is required, so it
  // must only ever be loaded AFTER the safety checks above have already decided what MONGO_URI is.
  const { connectDB, closeDB, insertWithNextId } = require('../db');

  console.log(isLocal ? '🧪 Target: LOCAL MongoDB' : '⚠️  Target: NON-LOCAL MongoDB (production-flagged)');
  if (!isLocal) console.log('⚠️  --i-understand-this-is-production was supplied. Proceeding against a NON-LOCAL database.');

  const db = await connectDB(); // also runs db.js's own idempotent reference-data/index seeding (responsibleunits, etc.)
  console.log(`✓ Connected. Database name: ${db.databaseName}`); // db.js's own log line already masks the host/credentials

  const email = String(args['admin-email']).trim().toLowerCase();
  const name = args['admin-name'] ? String(args['admin-name']).trim() : 'Administrator';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    console.error(`❌ "${email}" does not look like a valid email address.`);
    await closeDB();
    process.exit(1);
  }

  try {
    const existingAdmin = await db.collection('users').findOne({ role: 'Administrator' });
    if (existingAdmin) {
      console.log(`✓ An Administrator account already exists (${existingAdmin.email}) — no account created. The seeder is idempotent: nothing to do.`);
      return;
    }

    const existingByEmail = await db.collection('users').findOne({ email });
    if (existingByEmail) {
      console.error(
        `❌ An account already exists for ${email} with role "${existingByEmail.role}" — refusing to overwrite ` +
        'it or change its role. Choose a different --admin-email, or change this account’s role through the ' +
        'app’s own User Management if that is what you actually intend.'
      );
      process.exitCode = 1;
      return;
    }

    // Generated fresh every run — never hardcoded, never reused, never written to a file or logged anywhere
    // except this one console line, shown exactly once.
    const tempPassword = crypto.randomBytes(18).toString('base64url');
    const passwordHash = await bcrypt.hash(tempPassword, BCRYPT_SALT_ROUNDS);

    // Mirrors POST /api/users' own record shape (cirl.js) — the normal path an Administrator uses to create
    // any other account — except `activated` is left unset rather than explicitly false: this account is a
    // bootstrap record, not someone invited through the app, so it behaves like any pre-existing account
    // (isActivated() in cirl.js treats "no activated field at all" as already activated) instead of forcing
    // an /activate detour whose only purpose is collecting Unit/Institution/Position for a brand-new invitee.
    const admin = await insertWithNextId(db.collection('users'), (id) => ({
      id, name, email, role: 'Administrator', status: 'Active',
      unit: '', institution: '', position: '', contactNumber: '',
      password: passwordHash,
      createdAt: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    }));

    console.log('\n✓ Created the initial Administrator account:');
    console.log(`  Email: ${admin.email}`);
    console.log(`  Temporary password (shown once — save it now, it is not stored anywhere else): ${tempPassword}`);
    console.log('  Sign in with this password, or with “Continue with Google” using this exact email if it is a real Google account.');
    console.log('  There is no forced-password-change flow in the app — change it yourself after first login if you want a different one.\n');
  } finally {
    await closeDB();
  }
}

main().catch((err) => {
  console.error('❌ Seeder failed:', err && err.message);
  process.exitCode = 1;
});
