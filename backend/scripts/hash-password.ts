// Prints ADMIN_PASSWORD_HASH for a password read from a file (never pass passwords as argv).
//   node scripts/hash-password.ts /path/to/password-file
import { readFileSync } from 'node:fs';
import { hashPassword } from '../src/platform/auth.ts';

const file = process.argv[2];
if (!file) { console.error('usage: node scripts/hash-password.ts <password-file>'); process.exit(1); }
const pw = readFileSync(file, 'utf8').trim();
if (pw.length < 12) { console.error('password must be at least 12 characters'); process.exit(1); }
console.log(hashPassword(pw));
