import { describe, expect, it, vi, type Mock } from 'vitest';
import {
  SELLER_AGREEMENT_VERSION,
  VendorApplicationSchema,
  type VendorApplication,
} from '@repo/core';
import { vendorPortalUrl } from '../src/lib/api/config';
import {
  KYC_MAX_BYTES,
  UploadError,
  checkKycFile,
  putHeaders,
  uploadKycFile,
  type UploadDeps,
} from '../src/lib/uploads';
import {
  EMPTY_APPLICATION_FORM,
  applicationView,
  canApply,
  suggestShopSlug,
  validateApplication,
  withShopName,
} from '../src/lib/vendor-application';

const ULID = (n: number) => `01JD${String(n).padStart(22, '0')}`;

function application(n: number, overrides: Partial<VendorApplication> = {}): VendorApplication {
  return VendorApplicationSchema.parse({
    id: ULID(n),
    applicantId: ULID(900),
    status: 'PENDING',
    displayName: 'Gốm Bát Tràng',
    slug: 'gom-bat-trang',
    businessLicenseKey: `kyc/${ULID(900)}/${ULID(n)}.pdf`,
    taxId: '0312345678',
    nationalIdNumber: '079123456789',
    nationalIdKey: `kyc/${ULID(900)}/${ULID(n + 50)}.png`,
    bankName: 'Vietcombank',
    bankAccountNumber: '0123456789',
    accountHolder: 'NGUYEN VAN A',
    bankVerified: false,
    reviewedAt: null,
    rejectReason: null,
    createdAt: '2026-11-20T08:00:00.000Z',
    sellerAgreementVersion: SELLER_AGREEMENT_VERSION,
    ...overrides,
  });
}

describe('checkKycFile', () => {
  it('accepts jpeg / png / webp / pdf up to 10 MB', () => {
    for (const type of ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']) {
      expect(checkKycFile({ type, size: 1024 })).toBeNull();
    }
    expect(checkKycFile({ type: 'image/png', size: KYC_MAX_BYTES })).toBeNull();
  });

  it('rejects other types, empty and oversized files', () => {
    expect(checkKycFile({ type: 'image/gif', size: 10 })).toBe('type');
    expect(checkKycFile({ type: '', size: 10 })).toBe('type');
    expect(checkKycFile({ type: 'application/pdf', size: 0 })).toBe('empty');
    expect(checkKycFile({ type: 'application/pdf', size: KYC_MAX_BYTES + 1 })).toBe('size');
  });
});

describe('uploadKycFile', () => {
  const file = { name: 'license.pdf', type: 'application/pdf', size: 2048 };
  const target = {
    url: 'http://s3.test/kyc/key',
    key: 'kyc/user/abc.pdf',
    headers: { 'content-type': 'application/pdf' },
    expiresAt: '2026-11-23T10:05:00.000Z',
  };

  function deps(): { presign: Mock<UploadDeps['presign']>; put: Mock<UploadDeps['put']> } {
    return {
      presign: vi.fn<UploadDeps['presign']>(() => Promise.resolve(target)),
      put: vi.fn<UploadDeps['put']>((_t, _f, onProgress) => {
        onProgress(0.5);
        return Promise.resolve();
      }),
    };
  }

  it('presigns (purpose kyc, content type, size), PUTs with the returned headers and resolves the key', async () => {
    const d = deps();
    const progress: number[] = [];
    const key = await uploadKycFile(file, d, (p) => progress.push(p));

    expect(key).toBe('kyc/user/abc.pdf');
    expect(d.presign).toHaveBeenCalledWith({
      purpose: 'kyc',
      contentType: 'application/pdf',
      size: 2048,
    });
    expect(d.put).toHaveBeenCalledWith(
      { url: target.url, headers: target.headers },
      file,
      expect.any(Function),
    );
    expect(progress).toEqual([0.5, 1]);
  });

  it('rejects a wrong type or size BEFORE calling the API', async () => {
    const d = deps();
    await expect(uploadKycFile({ ...file, type: 'text/plain' }, d)).rejects.toMatchObject({
      kind: 'invalid-file',
      problem: 'type',
    });
    await expect(uploadKycFile({ ...file, size: KYC_MAX_BYTES + 1 }, d)).rejects.toMatchObject({
      kind: 'invalid-file',
      problem: 'size',
    });
    expect(d.presign).not.toHaveBeenCalled();
    expect(d.put).not.toHaveBeenCalled();
  });

  it('turns a failed storage PUT into an UploadError and never returns a key', async () => {
    const d = deps();
    d.put.mockRejectedValueOnce(new Error('Storage replied 403'));
    const error = await uploadKycFile(file, d).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UploadError);
    expect(error).toMatchObject({ kind: 'put-failed' });
  });

  it('lets a presign API error through untouched (translated by the caller)', async () => {
    const d = deps();
    const apiError = new Error('too large');
    d.presign.mockRejectedValueOnce(apiError);
    await expect(uploadKycFile(file, d)).rejects.toBe(apiError);
    expect(d.put).not.toHaveBeenCalled();
  });
});

describe('putHeaders', () => {
  it('drops headers the browser owns (content-length, host) and keeps the rest', () => {
    expect(
      putHeaders({
        'Content-Length': '10',
        host: 's3',
        'content-type': 'image/png',
        'x-amz-meta': '1',
      }),
    ).toEqual([
      ['content-type', 'image/png'],
      ['x-amz-meta', '1'],
    ]);
  });
});

describe('applicationView', () => {
  it('no applications → none, form available', () => {
    const view = applicationView({ latest: null, history: [] });
    expect(view).toEqual({ kind: 'none', history: [] });
    expect(canApply(view)).toBe(true);
  });

  it('maps the latest status and lists only older rows as history', () => {
    const rejected = application(1, { status: 'REJECTED', rejectReason: 'Blurry document' });
    const pending = application(2);
    const view = applicationView({ latest: pending, history: [pending, rejected] });
    expect(view.kind).toBe('pending');
    expect(view.history.map((a) => a.id)).toEqual([rejected.id]);
    expect(canApply(view)).toBe(false);
  });

  it('REJECTED allows re-applying and keeps the reason; APPROVED does not', () => {
    const rejected = application(1, { status: 'REJECTED', rejectReason: 'Blurry document' });
    const view = applicationView({ latest: rejected, history: [rejected] });
    expect(view).toMatchObject({
      kind: 'rejected',
      application: { rejectReason: 'Blurry document' },
    });
    expect(canApply(view)).toBe(true);

    const approved = application(3, { status: 'APPROVED' });
    const approvedView = applicationView({ latest: approved, history: [approved, rejected] });
    expect(approvedView.kind).toBe('approved');
    expect(canApply(approvedView)).toBe(false);
  });
});

describe('validateApplication', () => {
  const ok = {
    ...EMPTY_APPLICATION_FORM,
    displayName: 'Gốm Bát Tràng',
    slug: 'gom-bat-trang',
    businessLicenseKey: 'kyc/u/a.pdf',
    nationalIdKey: 'kyc/u/b.png',
    taxId: '0312345678',
    nationalIdNumber: '079123456789',
    bankName: 'Vietcombank',
    bankAccountNumber: '0123456789',
    accountHolder: 'NGUYEN VAN A',
    sellerAgreementAccepted: true,
  };
  const { sellerAgreementAccepted: _accepted, ...sent } = ok;

  it('accepts a complete application and sends the current seller agreement version', () => {
    expect(validateApplication(ok)).toEqual({
      ok: true,
      value: { ...sent, sellerAgreementVersion: SELLER_AGREEMENT_VERSION },
    });
  });

  it('requires accepting the Seller Agreement', () => {
    expect(validateApplication({ ...ok, sellerAgreementAccepted: false })).toEqual({
      ok: false,
      errors: { sellerAgreement: 'form.required' },
    });
    expect(validateApplication({ ...ok, sellerAgreementAccepted: false, taxId: '' })).toEqual({
      ok: false,
      errors: { taxId: 'form.required', sellerAgreement: 'form.required' },
    });
  });

  it('requires both uploaded documents and flags bad fields with translatable keys', () => {
    const result = validateApplication({
      ...ok,
      businessLicenseKey: '',
      nationalIdKey: '',
      taxId: '',
      bankAccountNumber: '12-34',
    });
    expect(result).toEqual({
      ok: false,
      errors: {
        businessLicenseKey: 'form.required',
        nationalIdKey: 'form.required',
        taxId: 'form.required',
        bankAccountNumber: 'form.invalid',
      },
    });
  });

  it('requires a shop name and a well-formed slug', () => {
    expect(validateApplication({ ...ok, displayName: '   ', slug: '' })).toEqual({
      ok: false,
      errors: { displayName: 'form.required', slug: 'form.required' },
    });
    expect(validateApplication({ ...ok, slug: 'Gốm Bát Tràng' })).toEqual({
      ok: false,
      errors: { slug: 'form.invalid' },
    });
    expect(validateApplication({ ...ok, displayName: 'x'.repeat(121) })).toEqual({
      ok: false,
      errors: { displayName: 'form.tooLong' },
    });
  });

  it('trims the shop name before sending', () => {
    const result = validateApplication({ ...ok, displayName: '  Gốm Bát Tràng ' });
    expect(result).toMatchObject({ ok: true, value: { displayName: 'Gốm Bát Tràng' } });
  });

  it('refuses the same file used for both documents', () => {
    expect(validateApplication({ ...ok, nationalIdKey: ok.businessLicenseKey })).toEqual({
      ok: false,
      errors: { nationalIdKey: 'form.invalid' },
    });
  });
});

describe('suggestShopSlug', () => {
  it('strips Vietnamese diacritics (incl. đ), lowercases and hyphenates', () => {
    expect(suggestShopSlug('Gốm Bát Tràng')).toBe('gom-bat-trang');
    expect(suggestShopSlug('  Đồ Gỗ & Nội Thất 2026!  ')).toBe('do-go-noi-that-2026');
  });

  it('always yields a slug the core schema accepts, or an empty string', () => {
    expect(suggestShopSlug('***')).toBe('');
    const long = suggestShopSlug(`${'a'.repeat(159)} b c`);
    expect(long).toBe(`${'a'.repeat(159)}`);
    expect(long.length).toBeLessThanOrEqual(160);
  });
});

describe('withShopName', () => {
  it('suggests the slug while the applicant has not typed their own', () => {
    const first = withShopName(EMPTY_APPLICATION_FORM, 'Gốm');
    expect(first).toMatchObject({ displayName: 'Gốm', slug: 'gom' });
    expect(withShopName(first, 'Gốm Bát Tràng').slug).toBe('gom-bat-trang');
  });

  it('keeps a slug the applicant edited, and follows again once it is cleared', () => {
    const edited = { ...withShopName(EMPTY_APPLICATION_FORM, 'Gốm'), slug: 'my-shop' };
    const renamed = withShopName(edited, 'Gốm Bát Tràng');
    expect(renamed).toMatchObject({ displayName: 'Gốm Bát Tràng', slug: 'my-shop' });
    expect(withShopName({ ...renamed, slug: '' }, 'Gốm Sứ').slug).toBe('gom-su');
  });

  it('changes nothing else in the form', () => {
    const values = {
      ...EMPTY_APPLICATION_FORM,
      taxId: '0312345678',
      businessLicenseKey: 'kyc/u/a.pdf',
    };
    expect(withShopName(values, 'A')).toEqual({ ...values, displayName: 'A', slug: 'a' });
  });
});

describe('vendorPortalUrl', () => {
  it('appends /vendor to the configured admin origin (trailing slash tolerated)', () => {
    expect(vendorPortalUrl('https://admin.elma.vn/')).toBe('https://admin.elma.vn/vendor');
  });

  it('falls back to the local admin app outside production', () => {
    expect(vendorPortalUrl('')).toBe('http://localhost:5173/vendor');
  });
});
