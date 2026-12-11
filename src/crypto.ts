// تشفير المفاتيح + الهاش + توليد التوكنز
const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function sha256Hex(input: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(input));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function aesKey(masterB64: string): Promise<CryptoKey> {
  const raw = unb64(masterB64);
  if (raw.length !== 32) throw new Error('MASTER_KEY لازم يكون 32 بايت base64');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptSecret(masterB64: string, plaintext: string) {
  const key = await aesKey(masterB64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plaintext));
  return { ct: b64(new Uint8Array(ct)), iv: b64(iv) };
}

export async function decryptSecret(masterB64: string, ctB64: string, ivB64: string): Promise<string> {
  const key = await aesKey(masterB64);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(ivB64) }, key, unb64(ctB64));
  return dec.decode(pt);
}

export function randomToken(nbytes = 32): string {
  const b = crypto.getRandomValues(new Uint8Array(nbytes));
  return b64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function newId(prefix: string): string {
  return `${prefix}_${randomToken(12)}`;
}

export function hintOf(secret: string): string {
  const s = secret.trim();
  return s.length <= 6 ? '••••' : `••••${s.slice(-4)}`;
}

// مقارنة بوقت ثابت نسبيًا لتوكن الإدارة
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}
