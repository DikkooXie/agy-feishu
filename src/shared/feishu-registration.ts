import QRCode from 'qrcode';

export type FeishuBrand = 'feishu' | 'lark';

export interface QrBeginResult {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  qrSvg: string;
  expiresIn: number;
  interval: number;
  domain: FeishuBrand;
}

export interface QrPollResult {
  status: 'pending' | 'slow_down' | 'completed' | 'expired' | 'denied' | 'error';
  clientId?: string;
  clientSecret?: string;
  userOpenId?: string;
  tenantBrand?: FeishuBrand;
  error?: string;
}

function getRegistrationUrl(domain: FeishuBrand): string {
  return domain === 'lark'
    ? 'https://accounts.larksuite.com/oauth/v1/app/registration'
    : 'https://accounts.feishu.cn/oauth/v1/app/registration';
}

export function normalizeBrand(raw: unknown, fallback: FeishuBrand): FeishuBrand {
  if (typeof raw === 'string') {
    const lower = raw.toLowerCase();
    if (lower.includes('lark')) return 'lark';
    if (lower.includes('feishu')) return 'feishu';
  }
  return fallback;
}

export async function beginFeishuQrRegistration(
  domain: FeishuBrand = 'feishu',
  fetchImpl: typeof fetch = fetch,
): Promise<QrBeginResult> {
  const url = getRegistrationUrl(domain);
  const body = new URLSearchParams({
    action: 'begin',
    archetype: 'PersonalAgent',
    auth_method: 'client_secret',
    request_user_info: 'open_id',
  });

  const resp = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(12_000),
  });

  const data = (await resp.json()) as Record<string, unknown>;
  const deviceCode = String(data.device_code || '');
  const verificationUriComplete = String(
    data.verification_uri_complete || data.verification_uri || '',
  );

  if (!resp.ok || !deviceCode || !verificationUriComplete) {
    throw new Error(
      String(data.error_description || data.error || `Feishu registration begin failed (${resp.status})`),
    );
  }

  const qrSvg = await QRCode.toString(verificationUriComplete, {
    type: 'svg',
    margin: 2,
    width: 220,
    color: { dark: '#111827', light: '#ffffff' },
  });

  return {
    deviceCode,
    userCode: String(data.user_code || ''),
    verificationUri: String(data.verification_uri || verificationUriComplete),
    verificationUriComplete,
    qrSvg,
    expiresIn: Number(data.expires_in || 600),
    interval: Math.max(3, Number(data.interval || 5)),
    domain,
  };
}

export async function pollFeishuQrRegistration(
  deviceCode: string,
  domain: FeishuBrand = 'feishu',
  fetchImpl: typeof fetch = fetch,
): Promise<QrPollResult> {
  const url = getRegistrationUrl(domain);
  const body = new URLSearchParams({
    action: 'poll',
    device_code: deviceCode,
  });

  const resp = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(12_000),
  });

  const data = (await resp.json()) as Record<string, unknown>;

  if (typeof data.client_id === 'string' && typeof data.client_secret === 'string') {
    const userInfo =
      data.user_info && typeof data.user_info === 'object'
        ? (data.user_info as Record<string, unknown>)
        : {};
    const userOpenId =
      typeof userInfo.open_id === 'string' && userInfo.open_id ? userInfo.open_id : undefined;
    const tenantBrand = normalizeBrand(userInfo.tenant_brand ?? data.tenant_brand, domain);

    return {
      status: 'completed',
      clientId: data.client_id,
      clientSecret: data.client_secret,
      userOpenId,
      tenantBrand,
    };
  }

  const errCode = String(data.error || '');
  if (errCode === 'authorization_pending') {
    return { status: 'pending' };
  }
  if (errCode === 'slow_down') {
    return { status: 'slow_down' };
  }
  if (errCode === 'expired_token') {
    return { status: 'expired', error: '二维码已过期，请重新生成。' };
  }
  if (errCode === 'access_denied') {
    return { status: 'denied', error: '已在飞书端取消创建。' };
  }

  return {
    status: 'error',
    error: String(data.error_description || errCode || `Poll failed (${resp.status})`),
  };
}
