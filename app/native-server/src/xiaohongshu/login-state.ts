import type { XiaohongshuLoginState } from 'chrome-mcp-shared';

export type XiaohongshuRecoveryAction =
  | 'none'
  | 'open_qr_handoff'
  | 'complete_sms_login'
  | 'complete_login_in_profile'
  | 'solve_captcha_in_browser'
  | 'retry_after_load'
  | 'check_access_or_profile';

export interface XiaohongshuPageSignals {
  url?: string;
  httpStatus?: number;
  title?: string;
  bodyText?: string;
  hasLoginModal?: boolean;
  hasQrElement?: boolean;
  hasSmsInput?: boolean;
  hasCaptcha?: boolean;
  hasAuthenticatedSession?: boolean;
  hasContentItems?: boolean;
  hasEmptyStateMarker?: boolean;
  timedOut?: boolean;
  errorCode?: string | number;
}

export interface XiaohongshuLoginAssessment {
  state: XiaohongshuLoginState;
  authenticated: boolean;
  ready: boolean;
  qrAvailable: boolean;
  userActionRequired: boolean;
  isEmptyResult: boolean;
  recoveryAction: XiaohongshuRecoveryAction;
  recoveryMessage: string;
}

const CAPTCHA_PATTERN =
  /captcha|geetest|redcaptcha|website-login\/captcha|安全验证|人机验证|滑动验证|拖动滑块|行为验证|请完成验证/i;
const BLOCKED_PATTERN =
  /访问异常|账号异常|请求过于频繁|网络异常请稍后再试|内容无法查看|笔记不见了|300011|300031|461|forbidden|unsupported browser|access denied/i;
const LOGIN_URL_PATTERN = /\/(?:login|signin|website-login)(?:[/?#]|$)/i;
const LOGIN_TEXT_PATTERN =
  /登录后查看|扫码登录|手机号登录|登录小红书|请先登录|login to view|sign in to continue/i;
const QR_TEXT_PATTERN = /扫码登录|微信扫码|小红书\s*app\s*扫码|scan\s+qr|qr\s*code/i;
const SMS_TEXT_PATTERN = /获取验证码|短信验证码|输入验证码|手机号登录|verification code|sms code/i;
const EMPTY_RESULT_PATTERN =
  /没有找到相关|暂无相关笔记|换个关键词试试|no matching notes|no results found/i;
const BLOCKED_ERROR_CODES = new Set(['403', '412', '429', '461', '300011', '300031', 'blocked']);

function isXiaohongshuHost(rawUrl: string | undefined): boolean {
  if (!rawUrl) return true;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return (
      host === 'xiaohongshu.com' ||
      host.endsWith('.xiaohongshu.com') ||
      host === 'xhslink.com' ||
      host.endsWith('.xhslink.com')
    );
  } catch {
    return false;
  }
}

/**
 * Classifies Xiaohongshu page signals into one of the 8 frozen
 * XiaohongshuLoginState values. Never confuses authentication gates, captcha,
 * or blocks with an empty search result.
 */
export function classifyXiaohongshuLoginState(
  signals: XiaohongshuPageSignals,
): XiaohongshuLoginAssessment {
  const url = signals.url ?? '';
  const combinedText = `${signals.title ?? ''}\n${signals.bodyText ?? ''}`;
  const normalizedError = signals.errorCode !== undefined ? String(signals.errorCode).trim() : '';

  if (
    signals.hasCaptcha === true ||
    CAPTCHA_PATTERN.test(url) ||
    CAPTCHA_PATTERN.test(combinedText)
  ) {
    return {
      state: 'captcha_required',
      authenticated: false,
      ready: false,
      qrAvailable: false,
      userActionRequired: true,
      isEmptyResult: false,
      recoveryAction: 'solve_captcha_in_browser',
      recoveryMessage:
        'Xiaohongshu requested human verification (captcha). Complete the verification in the selected Chrome Profile and retry.',
    };
  }

  if (
    !isXiaohongshuHost(signals.url) ||
    (typeof signals.httpStatus === 'number' &&
      (signals.httpStatus === 403 ||
        signals.httpStatus === 412 ||
        signals.httpStatus === 429 ||
        signals.httpStatus === 461 ||
        signals.httpStatus >= 500)) ||
    BLOCKED_ERROR_CODES.has(normalizedError.toLowerCase()) ||
    (!signals.hasContentItems &&
      !signals.hasLoginModal &&
      !signals.hasQrElement &&
      !signals.hasSmsInput &&
      BLOCKED_PATTERN.test(combinedText))
  ) {
    return {
      state: 'blocked_or_unsupported',
      authenticated: false,
      ready: false,
      qrAvailable: false,
      userActionRequired: true,
      isEmptyResult: false,
      recoveryAction: 'check_access_or_profile',
      recoveryMessage:
        'Xiaohongshu blocked this request or returned an unsupported page. Verify network access and the selected Chrome Profile before retrying.',
    };
  }

  const loginDetected =
    signals.hasLoginModal === true ||
    LOGIN_URL_PATTERN.test(url) ||
    (!signals.hasContentItems && LOGIN_TEXT_PATTERN.test(combinedText));

  if (signals.hasQrElement === true || (loginDetected && QR_TEXT_PATTERN.test(combinedText))) {
    return {
      state: 'qr_login_available',
      authenticated: false,
      ready: false,
      qrAvailable: true,
      userActionRequired: true,
      isEmptyResult: false,
      recoveryAction: 'open_qr_handoff',
      recoveryMessage:
        'Scan the QR code in the local BrowserPaw handoff surface to sign in with the selected Chrome Profile.',
    };
  }

  if (signals.hasSmsInput === true || (loginDetected && SMS_TEXT_PATTERN.test(combinedText))) {
    return {
      state: 'sms_login_available',
      authenticated: false,
      ready: false,
      qrAvailable: false,
      userActionRequired: true,
      isEmptyResult: false,
      recoveryAction: 'complete_sms_login',
      recoveryMessage:
        'Complete SMS or verification-code login directly in the selected Chrome Profile and retry.',
    };
  }

  if (loginDetected) {
    return {
      state: 'login_page_detected',
      authenticated: false,
      ready: false,
      qrAvailable: false,
      userActionRequired: true,
      isEmptyResult: false,
      recoveryAction: 'complete_login_in_profile',
      recoveryMessage:
        'Xiaohongshu requires login. Sign in inside the selected Chrome Profile and retry.',
    };
  }

  if (signals.timedOut === true && !signals.hasContentItems && !signals.hasEmptyStateMarker) {
    return {
      state: 'loading_timeout',
      authenticated: signals.hasAuthenticatedSession === true,
      ready: false,
      qrAvailable: false,
      userActionRequired: false,
      isEmptyResult: false,
      recoveryAction: 'retry_after_load',
      recoveryMessage:
        'Xiaohongshu content did not finish loading within the time budget. Wait for the page to settle and retry.',
    };
  }

  const isEmptyResult =
    !signals.hasContentItems &&
    (signals.hasEmptyStateMarker === true || EMPTY_RESULT_PATTERN.test(combinedText));

  if (signals.hasAuthenticatedSession === true) {
    return {
      state: 'ready_authenticated',
      authenticated: true,
      ready: true,
      qrAvailable: false,
      userActionRequired: false,
      isEmptyResult,
      recoveryAction: 'none',
      recoveryMessage: isEmptyResult
        ? 'Authenticated Xiaohongshu session is ready; no matching items were found.'
        : 'Authenticated Xiaohongshu session is ready.',
    };
  }

  if (signals.hasContentItems === true || isEmptyResult) {
    return {
      state: 'ready_public',
      authenticated: false,
      ready: true,
      qrAvailable: false,
      userActionRequired: false,
      isEmptyResult,
      recoveryAction: 'none',
      recoveryMessage: isEmptyResult
        ? 'Public Xiaohongshu page loaded; no matching items were found.'
        : 'Public Xiaohongshu content is ready.',
    };
  }

  return {
    state: 'loading_timeout',
    authenticated: false,
    ready: false,
    qrAvailable: false,
    userActionRequired: false,
    isEmptyResult: false,
    recoveryAction: 'retry_after_load',
    recoveryMessage:
      'Xiaohongshu page rendered without visible results or a login gate. Wait for loading and retry.',
  };
}
