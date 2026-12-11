#!/usr/bin/env node

// Seeds five Administrator accounts into a local CIPRMS MongoDB database.
// The target URI must be supplied explicitly. This script never reads MONGO_URI
// from .env and never requires cirl.js.

const bcrypt = require('bcrypt');
const crypto = require('crypto');
const { isLocalMongoUri } = require('../services/testDatabaseGuard');

const BCRYPT_SALT_ROUNDS = 12;

const USERS = [
  { name: 'Raven Ferrer', email: 'ravenferrer0328@gmail.com' },
  { name: 'joshua Baliber', email: 'josbaliber@my.cspc.edu.ph' },
  { name: 'Lui Brinas', email: 'lubrinas@my.cspc.edu.ph' },
  { name: 'Begie Golpe', email: 'begolpe@my.cspc.edu.ph' },
  { name: 'Zyra Malto', email: 'zymalto@my.cspc.edu.ph' }
];

function parseArgs(argv) {
  const args = {};

  for (const arg of argv) {
    const match = /^--([a-zA-Z0-9-]+)(?:=(.*))?$/.exec(arg);
    if (match) {
      args[match[1]] = match[2] === undefined ? true : match[2];
    }
  }

  return args;
}

function printUsageAndExit(message) {
  if (message) console.error(`❌ ${message}\n`);

  console.error(
    'Usage:\n' +
    '  node scripts/seed.js --uri="mongodb://127.0.0.1:27017/ciprms"\n\n' +
    'Or set SEED_MONGO_URI to the local MongoDB URI.'
  );

  process.exit(1);
}

function validateUsers() {
  if (USERS.length !== 5) {
    throw new Error('USERS must contain exactly five accounts.');
  }

  const users = USERS.map(user => ({
    name: String(user.name || '').trim(),
    email: String(user.email || '').trim().toLowerCase(),
    role: 'Administrator'
  }));

  for (const user of users) {
    if (!user.name) {
      throw new Error('Each user must have a name.');
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user.email)) {
      throw new Error(`Invalid email address: ${user.email}`);
    }
  }

  if (new Set(users.map(user => user.email)).size !== 5) {
    throw new Error('All five users must have different email addresses.');
  }

  if (users.some(user => user.email.endsWith('@example.com'))) {
    throw new Error(
      'Replace all sample @example.com addresses in USERS with real email addresses before running.'
    );
  }

  return users;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const uri = args.uri || process.env.SEED_MONGO_URI;

  if (!uri) {
    printUsageAndExit(
      '--uri (or SEED_MONGO_URI) is required. The seeder will not read MONGO_URI from .env.'
    );
  }

  const targetUri = String(uri);
  const isLocal = isLocalMongoUri(targetUri);

  if (!isLocal && !args['i-understand-this-is-production']) {
    printUsageAndExit(
      'The URI is not a local MongoDB address. Refusing to proceed. ' +
      'Use a local URI, or explicitly pass --i-understand-this-is-production ' +
      'if production seeding has been separately approved.'
    );
  }

  const users = validateUsers();

  // Set the URI only for this process, after checking it.
  process.env.MONGO_URI = targetUri;

  if (!process.env.NODE_ENV) {
    process.env.NODE_ENV = isLocal ? 'development' : 'production';
  }

  // Require db.js only after setting the validated target URI.
  const {
    connectDB,
    closeDB,
    insertWithNextId
  } = require('../db');

  let db;

  try {
    console.log(
      isLocal
        ? '🧪 Target: LOCAL MongoDB'
        : '⚠️ Target: NON-LOCAL MongoDB'
    );

    db = await connectDB();
    console.log(`✓ Connected to database: ${db.databaseName}`);

    const emails = users.map(user => user.email);

    // Check every requested email before inserting anything.
    const existingUsers = await db.collection('users')
      .find({ email: { $in: emails } })
      .toArray();

    const existingByEmail = new Map(
      existingUsers.map(user => [
        String(user.email).trim().toLowerCase(),
        user
      ])
    );

    const conflictingUsers = users.filter(user => {
      const existing = existingByEmail.get(user.email);
      return existing && existing.role !== 'Administrator';
    });

    if (conflictingUsers.length > 0) {
      throw new Error(
        'These email addresses already belong to non-Administrator accounts. ' +
        'No users were added or changed: ' +
        conflictingUsers.map(user => user.email).join(', ')
      );
    }

    const usersToCreate = users.filter(
      user => !existingByEmail.has(user.email)
    );

    if (usersToCreate.length === 0) {
      console.log(
        '✓ All five Administrator accounts already exist. Nothing was changed.'
      );
      return;
    }

    for (const user of usersToCreate) {
      const temporaryPassword = crypto.randomBytes(18).toString('base64url');
      const passwordHash = await bcrypt.hash(
        temporaryPassword,
        BCRYPT_SALT_ROUNDS
      );

      const createdUser = await insertWithNextId(
        db.collection('users'),
        id => ({
          id,
          name: user.name,
          email: user.email,
          role: 'Administrator',
          status: 'Active',
          unit: '',
          institution: '',
          position: '',
          contactNumber: '',
          password: passwordHash,
          createdAt: new Date().toLocaleDateString('en-US', {
            month: 'short',
            day: 'numeric',
            year: 'numeric'
          })
        })
      );

      console.log(`\n✓ Created Administrator: ${createdUser.email}`);
      console.log(`  Temporary password: ${temporaryPassword}`);
      console.log('  Save this password now; it will not be shown again.');
    }

    const alreadyPresent = users.length - usersToCreate.length;
    if (alreadyPresent > 0) {
      console.log(`\nSkipped ${alreadyPresent} existing Administrator account(s).`);
    }

    console.log('\n✓ Seeder finished.');
  } finally {
    if (db) {
      await closeDB();
    }
  }
}

main().catch(error => {
  console.error('❌ Seeder failed:', error.message);
  process.exitCode = 1;
});