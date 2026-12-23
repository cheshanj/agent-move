/**
 * The vault: API keys, tokens and (optionally) sign-ins, encrypted with a password and carried
 * inside the bundle as vault.enc. The readable files in the bundle keep blanks; the vault holds
 * the original versions of those files, so import can put every value back exactly.
 *
 * Encryption: scrypt (N=2^17, r=8, p=1) derives a 256-bit key from the password and a random
 * salt; AES-256-GCM encrypts and authenticates. A wrong password or a changed file fails the
 * authentication check, never decrypts to garbage. Only Node's built-in crypto is used.
 */
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt) as (pw: string, salt: Buffer, len: number, opts: crypto.ScryptOptions) => Promise<Buffer>;

export const VAULT_FILE = 'vault.enc';
export const MIN_PASSWORD_LENGTH = 12;

const KDF = { N: 1 << 17, r: 8, p: 1 };

export interface VaultData {
  /**
   * Bundle path ('/'-separated, e.g. "codex/config.toml" or "claude/config/.credentials.json")
   * to the file's original content, base64. On import these replace the blanked copies, or are
   * added when the bundle has no copy (sign-ins and secret files).
   */
  files: Record<string, string>;
}

interface Envelope {
  format: 1;
  kdf: 'scrypt';
  N: number;
  r: number;
  p: number;
  salt: string;
  iv: string;
  tag: string;
  data: string;
}

export class VaultPasswordError extends Error {
  constructor() {
    super('Wrong password for the vault (or the vault was changed). Nothing was written.');
    this.name = 'VaultPasswordError';
  }
}

async function deriveKey(password: string, salt: Buffer, kdf: { N: number; r: number; p: number }): Promise<Buffer> {
  return scrypt(password.normalize('NFC'), salt, 32, { ...kdf, maxmem: 256 * 1024 * 1024 });
}

export function checkPassword(password: string): void {
  if ([...password].length < MIN_PASSWORD_LENGTH)
    throw new Error(`The vault password must be at least ${MIN_PASSWORD_LENGTH} characters. A few unrelated words work well.`);
}

export async function encryptVault(data: VaultData, password: string): Promise<Buffer> {
  checkPassword(password);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = await deriveKey(password, salt, KDF);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  const env: Envelope = {
    format: 1,
    kdf: 'scrypt',
    ...KDF,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: ct.toString('base64'),
  };
  return Buffer.from(JSON.stringify(env));
}

export async function decryptVault(buf: Buffer, password: string): Promise<VaultData> {
  let env: Envelope;
  try {
    env = JSON.parse(buf.toString('utf8')) as Envelope;
  } catch {
    throw new Error('The vault in this bundle is damaged.');
  }
  if (env.format !== 1 || env.kdf !== 'scrypt') throw new Error('This vault was made by a newer agent-move. Update agent-move.');
  // Refuse absurd parameters from a crafted file (they would hang or exhaust memory).
  if (env.N > 1 << 20 || env.r > 16 || env.p > 4) throw new Error('The vault in this bundle has unsupported settings.');
  const key = await deriveKey(password, Buffer.from(env.salt, 'base64'), env);
  let text: string;
  try {
    // Only a full 16-byte tag: Node would otherwise accept a shortened one, which is easier to forge.
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'), { authTagLength: 16 });
    decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
    text = Buffer.concat([decipher.update(Buffer.from(env.data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new VaultPasswordError();
  }
  return JSON.parse(text) as VaultData;
}

const WORDS = (
  'amber anchor apple arrow aspen atlas autumn badge bamboo banner basil beacon birch bison blossom bolt bramble breeze ' +
  'bridge brook cabin cactus candle canyon carbon cedar chalk cherry cinder citrus cliff clover cobalt comet copper coral ' +
  'cotton crater crystal dawn delta denim desert dune echo ember falcon fern fjord flint forest fossil galaxy garnet ' +
  'glacier granite harbor hazel heron hollow horizon island ivory jasper juniper kettle lagoon lantern lava ledger lemon ' +
  'lilac linen lotus lunar maple marble meadow meteor mint mosaic moss nectar nickel oasis ocean olive onyx orbit orchid ' +
  'otter pebble pepper pine planet plum prairie quartz quill raven reef ridge river rocket saffron sage sapphire ' +
  'sierra silver slate sparrow spruce summit sunset tango thistle thunder timber topaz tundra velvet violet walnut willow'
).split(' ');

/** A random six-word password, e.g. "cedar-orbit-lagoon-quill-amber-tundra" (about 46 bits). */
export function generatePassword(words = 6): string {
  return Array.from({ length: words }, () => WORDS[crypto.randomInt(WORDS.length)]).join('-');
}
