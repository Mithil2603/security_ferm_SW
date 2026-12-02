/**
 * tests/services/licenseSystem.test.js
 * Self-contained unit tests for RSA-PSS SaaS licensing, expiry locking,
 * anti-clock-rollback, remote registry revocation/auto-renewal, and licenseGuard HTTP 402.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');

function stableStringify(obj) {
  if (typeof obj !== 'object' || obj === null) return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map(stableStringify).join(',')}]`;
  const keys = Object.keys(obj).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function signTestPayload(payload, privateKeyPem) {
  const signer = crypto.createSign('SHA256');
  signer.update(stableStringify(payload));
  signer.end();
  const signature = signer.sign({
    key: privateKeyPem,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  }, 'base64');
  return Buffer.from(JSON.stringify({ payload, signature }), 'utf8').toString('base64');
}

function loadLicenseKeysWithPublicKey(publicKeyPem) {
  const filePath = path.resolve(__dirname, '../../src/utils/licenseKeys.js');
  const rawSource = fs.readFileSync(filePath, 'utf8');
  const startMarker = '// === BEGIN PUBLIC KEY ===';
  const endMarker = '// === END PUBLIC KEY ===';
  const startIdx = rawSource.indexOf(startMarker);
  const endIdx = rawSource.indexOf(endMarker);
  if (startIdx === -1 || endIdx === -1) {
    throw new Error('Missing PUBLIC KEY markers in src/utils/licenseKeys.js');
  }
  const patchedSource =
    rawSource.slice(0, startIdx) +
    `${startMarker}\nconst PUBLIC_KEY = \`${publicKeyPem.trim()}\`;\n` +
    rawSource.slice(endIdx);

  const mod = new Module(filePath, module);
  mod.filename = filePath;
  mod.paths = Module._nodeModulePaths(path.dirname(filePath));
  mod._compile(patchedSource, filePath);
  return mod.exports;
}

describe('SaaS License Key Verification & Expiry System', () => {
  let publicKey;
  let privateKey;
  const originalFetch = global.fetch;

  beforeAll(() => {
    const pair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    publicKey = pair.publicKey;
    privateKey = pair.privateKey;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  const offlineFetch = async () => {
    throw new Error('offline');
  };

  function isoDaysFromNow(offsetDays) {
    const d = new Date(Date.now() + offsetDays * 86400_000);
    return d.toISOString().slice(0, 10);
  }

  test('verifies a valid 1-year wildcard SaaS key cleanly', async () => {
    const { verifyLicense } = loadLicenseKeysWithPublicKey(publicKey);

    const key = signTestPayload({
      licenseId: 'LIC-TEST-001',
      company: 'Apex Guards Pvt Ltd',
      hwid: '*',
      maxUsers: 15,
      issuedAt: isoDaysFromNow(-1),
      expiresAt: isoDaysFromNow(364),
      plan: 'annual-saas',
    }, privateKey);

    const res = await verifyLicense(key, 'HWID-1111-2222-3333', { skipRemote: true, fetchImpl: offlineFetch });
    expect(res.valid).toBe(true);
    expect(res.reason).toBeNull();
    expect(res.payload.company).toBe('Apex Guards Pvt Ltd');
    expect(res.daysRemaining).toBeGreaterThanOrEqual(363);
  });

  test('rejects an expired 1-year key with reason="expired"', async () => {
    const { verifyLicense } = loadLicenseKeysWithPublicKey(publicKey);

    const key = signTestPayload({
      licenseId: 'LIC-TEST-EXP',
      company: 'Expired Co',
      hwid: '*',
      maxUsers: 5,
      issuedAt: isoDaysFromNow(-370),
      expiresAt: isoDaysFromNow(-2),
      plan: 'annual-saas',
    }, privateKey);

    const res = await verifyLicense(key, 'HWID-ANY', { skipRemote: true, fetchImpl: offlineFetch });
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('expired');
    expect(res.daysRemaining).toBe(0);
  });

  test('enforces HWID lock when key specifies a specific Hardware ID', async () => {
    const { verifyLicense } = loadLicenseKeysWithPublicKey(publicKey);

    const key = signTestPayload({
      licenseId: 'LIC-TEST-HWID',
      company: 'Locked PC Co',
      hwid: 'HWID-AAAA-BBBB-CCCC',
      maxUsers: 5,
      issuedAt: isoDaysFromNow(-1),
      expiresAt: isoDaysFromNow(365),
    }, privateKey);

    const wrongPc = await verifyLicense(key, 'HWID-9999-8888-7777', { skipRemote: true, fetchImpl: offlineFetch });
    expect(wrongPc.valid).toBe(false);
    expect(wrongPc.reason).toBe('invalid_hwid');

    const rightPc = await verifyLicense(key, 'HWID-AAAA-BBBB-CCCC', { skipRemote: true, fetchImpl: offlineFetch });
    expect(rightPc.valid).toBe(true);
  });

  test('rejects tampered signature / altered expiry date', async () => {
    const { verifyLicense } = loadLicenseKeysWithPublicKey(publicKey);

    const key = signTestPayload({
      licenseId: 'LIC-TEST-SIG',
      company: 'Tamper Test Co',
      hwid: '*',
      issuedAt: isoDaysFromNow(-1),
      expiresAt: isoDaysFromNow(10),
    }, privateKey);

    const decoded = JSON.parse(Buffer.from(key, 'base64').toString('utf8'));
    decoded.payload.expiresAt = isoDaysFromNow(5000);
    const tamperedKey = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64');

    const res = await verifyLicense(tamperedKey, 'HWID-ANY', { skipRemote: true, fetchImpl: offlineFetch });
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('invalid');
  });

  test('detects system clock rollback offline via lastSeenMs watermark', async () => {
    const { verifyLicense } = loadLicenseKeysWithPublicKey(publicKey);

    const key = signTestPayload({
      licenseId: 'LIC-TEST-CLOCK',
      company: 'Clock Check Co',
      hwid: '*',
      issuedAt: isoDaysFromNow(-1),
      expiresAt: isoDaysFromNow(300),
    }, privateKey);

    const futureSeenMs = Date.now() + 3 * 86400_000;
    const res = await verifyLicense(key, 'HWID-ANY', {
      skipRemote: true,
      lastSeenMs: futureSeenMs,
      fetchImpl: offlineFetch,
    });
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('clock_tampered');
  });

  test('handles remote registry revocation and zero-touch key renewal', async () => {
    const { verifyLicense } = loadLicenseKeysWithPublicKey(publicKey);

    const expiredOldKey = signTestPayload({
      licenseId: 'LIC-TEST-RENEW',
      company: 'Auto Renew Co',
      hwid: '*',
      issuedAt: isoDaysFromNow(-370),
      expiresAt: isoDaysFromNow(-5),
      registryUrl: 'https://registry.example.test/licenses.json',
    }, privateKey);

    const freshRenewedKey = signTestPayload({
      licenseId: 'LIC-TEST-RENEW',
      company: 'Auto Renew Co',
      hwid: '*',
      issuedAt: isoDaysFromNow(0),
      expiresAt: isoDaysFromNow(365),
      registryUrl: 'https://registry.example.test/licenses.json',
    }, privateKey);

    const mockFetch = jest.fn(async (url) => {
      if (String(url).includes('registry.example.test')) {
        return {
          ok: true,
          json: async () => ({
            revoked: ['LIC-TEST-REVOKED'],
            renewals: { 'LIC-TEST-RENEW': freshRenewedKey },
          }),
        };
      }
      return {
        ok: true,
        headers: { get: () => new Date().toUTCString() },
      };
    });

    const renewedResult = await verifyLicense(expiredOldKey, 'HWID-ANY', { fetchImpl: mockFetch });
    expect(renewedResult.valid).toBe(true);
    expect(renewedResult.renewedKey).toBe(freshRenewedKey);

    const revokedKey = signTestPayload({
      licenseId: 'LIC-TEST-REVOKED',
      company: 'Revoked Co',
      hwid: '*',
      issuedAt: isoDaysFromNow(-1),
      expiresAt: isoDaysFromNow(300),
      registryUrl: 'https://registry.example.test/licenses.json',
    }, privateKey);

    const revokedResult = await verifyLicense(revokedKey, 'HWID-ANY', { fetchImpl: mockFetch });
    expect(revokedResult.valid).toBe(false);
    expect(revokedResult.reason).toBe('revoked');
  });
});

describe('licenseGuard Middleware HTTP 402 Locking', () => {
  beforeEach(() => {
    jest.resetModules();
  });

  function mockRes() {
    const res = {
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      },
    };
    return res;
  }

  test('blocks protected routes with HTTP 402 when license is expired', async () => {
    jest.doMock('../../src/utils/licenseStore', () => ({
      isEnforcementEnabled: () => true,
      getEffectiveLicenseStatus: async () => ({
        licensed: false,
        enforced: true,
        reason: 'expired',
        message: 'Subscription expired',
        hardwareId: 'HWID-TEST',
        license: { licenseId: 'LIC-1' },
      }),
    }));

    const { licenseGuard } = require('../../src/middleware/licenseGuard');
    const req = { path: '/invoices' };
    const res = mockRes();
    const next = jest.fn();

    await licenseGuard(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(402);
    expect(res.body.errorCode).toBe('LICENSE_LOCKED');
    expect(res.body.reason).toBe('expired');
  });

  test('exempts /license and setup routes even while locked', async () => {
    jest.doMock('../../src/utils/licenseStore', () => ({
      isEnforcementEnabled: () => true,
      getEffectiveLicenseStatus: async () => ({
        licensed: false,
        enforced: true,
        reason: 'expired',
      }),
    }));

    const { licenseGuard } = require('../../src/middleware/licenseGuard');
    for (const p of ['/license/status', '/license/activate', '/auth/setup-status']) {
      const req = { path: p };
      const res = mockRes();
      const next = jest.fn();
      await licenseGuard(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(res.statusCode).toBe(200);
    }
  });
});
