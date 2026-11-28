'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const DPAPI_PREFIX = 'dpapi:v1:';
const AES_PREFIX = 'aes256gcm:v1:';
const MASTER_KEY_FILE = '.master.key';

const WIN_ENCRYPT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$b64 = [Console]::In.ReadToEnd().Trim()',
  '$plain = [Convert]::FromBase64String($b64)',
  '$enc = [System.Security.Cryptography.ProtectedData]::Protect($plain, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($enc))',
].join('; ');

const WIN_DECRYPT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$b64 = [Console]::In.ReadToEnd().Trim()',
  '$enc = [Convert]::FromBase64String($b64)',
  '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($plain))',
].join('; ');

function runPowerShell(script, inputBase64) {
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      input: inputBase64,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
    },
  ).trim();
}

function loadOrCreateMasterKey(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dataDir, MASTER_KEY_FILE);
  if (fs.existsSync(keyPath)) {
    const raw = fs.readFileSync(keyPath, 'utf8').trim();
    const buf = Buffer.from(raw, 'base64');
    if (buf.length === 32) return buf;
    throw new Error('本地主密钥文件已损坏，请检查数据目录权限或重新配置连接。');
  }
  const key = crypto.randomBytes(32);
  const tmp = `${keyPath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, key.toString('base64'), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, keyPath);
  return key;
}

function aesEncrypt(plaintext, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString('base64');
}

function aesDecrypt(payloadB64, key) {
  const buf = Buffer.from(payloadB64, 'base64');
  if (buf.length < 28) throw new Error('加密数据格式无效。');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ciphertext = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function maskSecret(secret) {
  if (!secret || typeof secret !== 'string') return '';
  const trimmed = secret.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 6) return '••••';
  if (trimmed.length <= 12) return `${trimmed.slice(0, 2)}••••${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

/**
 * Create a zero-Electron secret store compatible with `lab/siwc.cjs`'s encryption contract.
 * Uses Windows CurrentUser DPAPI when available on win32, falling back to local AES-256-GCM (0600).
 */
function createCryptoStore({ dataDir, preferDpapi = process.platform === 'win32' } = {}) {
  if (!dataDir) throw new Error('dataDir is required for crypto-store');
  const cache = new Map();
  let dpapiStatus = null; // null | true | false
  let aesKey = null;

  function checkDpapi() {
    if (!preferDpapi || process.platform !== 'win32') return false;
    if (dpapiStatus !== null) return dpapiStatus;
    try {
      const probe = Buffer.from('agy-lab-dpapi-probe', 'utf8').toString('base64');
      const enc = runPowerShell(WIN_ENCRYPT_SCRIPT, probe);
      const dec = runPowerShell(WIN_DECRYPT_SCRIPT, enc);
      dpapiStatus = dec === probe;
    } catch {
      dpapiStatus = false;
    }
    return dpapiStatus;
  }

  function getAesKey() {
    if (!aesKey) aesKey = loadOrCreateMasterKey(dataDir);
    return aesKey;
  }

  function encryptString(plaintext) {
    if (typeof plaintext !== 'string') throw new Error('encryptString requires a string');
    const encoded = checkDpapi()
      ? DPAPI_PREFIX + runPowerShell(WIN_ENCRYPT_SCRIPT, Buffer.from(plaintext, 'utf8').toString('base64'))
      : AES_PREFIX + aesEncrypt(plaintext, getAesKey());
    cache.set(encoded, plaintext);
    return encoded;
  }

  function decryptString(encoded) {
    if (!encoded || typeof encoded !== 'string') return '';
    if (cache.has(encoded)) return cache.get(encoded);
    let plaintext;
    if (encoded.startsWith(DPAPI_PREFIX)) {
      const raw = encoded.slice(DPAPI_PREFIX.length);
      const plainB64 = runPowerShell(WIN_DECRYPT_SCRIPT, raw);
      plaintext = Buffer.from(plainB64, 'base64').toString('utf8');
    } else if (encoded.startsWith(AES_PREFIX)) {
      plaintext = aesDecrypt(encoded.slice(AES_PREFIX.length), getAesKey());
    } else {
      throw new Error('不支持的凭据密文格式。');
    }
    cache.set(encoded, plaintext);
    return plaintext;
  }

  // Adapter matching lab/siwc.cjs: { isAvailable(), encrypt(str) -> Buffer, decrypt(buf) -> string }
  const siwcAdapter = {
    isAvailable: () => true,
    encrypt: (str) => Buffer.from(encryptString(str), 'utf8'),
    decrypt: (buf) => decryptString(Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf)),
  };

  function getBackendInfo() {
    const usesDpapi = checkDpapi();
    return {
      backend: usesDpapi ? 'windows-dpapi' : 'aes-256-gcm',
      label: usesDpapi ? 'Windows DPAPI (CurrentUser)' : '本地 AES-256-GCM (0600)',
    };
  }

  return {
    encryptString,
    decryptString,
    siwcAdapter,
    getBackendInfo,
    maskSecret,
  };
}

module.exports = { createCryptoStore, maskSecret, DPAPI_PREFIX, AES_PREFIX };
