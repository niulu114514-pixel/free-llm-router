/**
 * ZCode 阿里云验证码独立承载页（**隔离 CSP**）。
 *
 * ⚠️ 刻意与主面板分开：
 * - 主面板 CSP 保持 `script-src 'self'`（`tests/panel.test.ts` 强制断言），
 *   不能为了验证码放开 `unsafe-inline` 或外域脚本；
 * - 验证码页需要加载 `o.alicdn.com` 的 AliyunCaptcha.js，因此给它一份
 *   **独立且最小**的 CSP，页面本身仍然**零内联脚本**、零内联事件处理器。
 */

export const ZCODE_CAPTCHA_PATH = '/zcode-captcha'
export const ZCODE_CAPTCHA_JS_PATH = '/zcode-captcha.js'

export const ZCODE_CAPTCHA_CSP = "default-src 'none'; script-src 'self' https://o.alicdn.com https://g.alicdn.com https://*.aliyuncs.com; style-src 'self' 'unsafe-inline' https://o.alicdn.com https://g.alicdn.com; img-src 'self' data: blob: https://*.alicdn.com https://*.aliyuncs.com; connect-src 'self' https://*.aliyuncs.com https://*.alicdn.com https://*.aliyun.com; font-src 'self' data: https://*.alicdn.com; form-action 'none'; frame-ancestors 'none'; base-uri 'none'"

export function zcodeCaptchaHeaders(contentType: string): Record<string, string> {
  return {
    'content-security-policy': ZCODE_CAPTCHA_CSP,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex, nofollow',
    'content-type': contentType,
  }
}

export function renderZcodeCaptchaHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<title>ZCode 人机验证</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; min-height: 100%; }
  body {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #f5f5f7;
    color: #1d1d1f;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
    padding: 24px;
  }
  .card {
    width: 100%;
    max-width: 420px;
    background: #ffffff;
    border-radius: 18px;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.04), 0 12px 32px rgba(0, 0, 0, 0.08);
    padding: 28px 24px 24px;
    text-align: center;
  }
  h1 {
    margin: 0 0 8px;
    font-size: 19px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  .status {
    margin: 0 0 18px;
    font-size: 14px;
    line-height: 1.5;
    color: #6e6e73;
    min-height: 21px;
    overflow-wrap: anywhere;
  }
  .mount {
    min-height: 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    margin-bottom: 12px;
  }
  button {
    appearance: none;
    border: 0;
    border-radius: 12px;
    background: #0071e3;
    color: #ffffff;
    font-size: 15px;
    font-weight: 500;
    padding: 11px 22px;
    min-width: 132px;
    cursor: pointer;
    transition: background 0.15s ease, transform 0.1s ease;
  }
  button:hover { background: #0077ed; }
  button:active { transform: scale(0.98); }
  button:disabled { opacity: 0.5; cursor: default; }
  .fallback {
    margin-top: 20px;
    padding-top: 18px;
    border-top: 1px solid #e5e5ea;
    text-align: left;
  }
  .fallback[hidden] { display: none; }
  .fallback label {
    display: block;
    font-size: 12px;
    color: #6e6e73;
    margin-bottom: 6px;
  }
  .fallback input {
    width: 100%;
    border: 1px solid #d2d2d7;
    border-radius: 10px;
    padding: 9px 11px;
    font-size: 12px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    color: #1d1d1f;
    background: #fafafa;
    margin-bottom: 10px;
  }
  .fallback button {
    width: 100%;
    background: #1d1d1f;
    font-size: 14px;
  }
  .fallback button:hover { background: #333336; }
  .hint {
    margin: 14px 0 0;
    font-size: 12px;
    line-height: 1.5;
    color: #86868b;
    overflow-wrap: anywhere;
  }
</style>
</head>
<body>
  <main class="card">
    <h1>ZCode 人机验证</h1>
    <p id="zcode-captcha-status" class="status">正在加载验证组件…</p>
    <div id="zcode-captcha-mount" class="mount"></div>
    <button id="zcode-captcha-trigger" type="button">开始验证</button>
    <div id="zcode-captcha-fallback" class="fallback" hidden>
      <label for="zcode-captcha-param">验证参数（只读，可复制粘贴回面板）</label>
      <input id="zcode-captcha-param" type="text" readonly value="">
      <button id="zcode-captcha-copy" type="button">复制验证参数</button>
    </div>
    <p class="hint">验证通过后会自动回传结果；若窗口未自动关闭，请复制上方验证参数返回原面板。</p>
  </main>
  <script src="/zcode-captcha.js" defer></script>
</body>
</html>`
}

export function renderZcodeCaptchaJs(): string {
  return `(function () {
  'use strict';
  var params = new URLSearchParams(location.search);
  function pick(name, pattern, fallback, lower) {
    var raw = params.get(name) || '';
    if (!pattern.test(raw)) return fallback;
    return lower ? raw.toLowerCase() : raw;
  }
  var sceneId = pick('sceneId', /^[A-Za-z0-9_-]{4,64}$/, '11xygtvd', false);
  var prefix = pick('prefix', /^[A-Za-z0-9_-]{2,64}$/, 'no8xfe', false);
  var region = pick('region', /^(cn|sgp|sg)$/i, 'cn', true);
  var nonce = pick('nonce', /^[A-Za-z0-9_-]{0,128}$/, '', false);

  var statusEl = document.getElementById('zcode-captcha-status');
  var mountEl = document.getElementById('zcode-captcha-mount');
  var triggerEl = document.getElementById('zcode-captcha-trigger');
  var fallbackEl = document.getElementById('zcode-captcha-fallback');
  var paramEl = document.getElementById('zcode-captcha-param');
  var copyEl = document.getElementById('zcode-captcha-copy');

  function setStatus(text) {
    if (statusEl) statusEl.textContent = text;
  }

  function showFallback(value) {
    if (paramEl) paramEl.value = value;
    if (fallbackEl) fallbackEl.hidden = false;
  }

  if (copyEl && paramEl) {
    copyEl.addEventListener('click', function () {
      var value = paramEl.value || '';
      if (value === '') return;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(value).then(function () {
          setStatus('验证参数已复制到剪贴板。');
        }).catch(function () {
          paramEl.focus();
          paramEl.select();
          setStatus('请手动选中上方文本框并复制验证参数。');
        });
      } else {
        paramEl.focus();
        paramEl.select();
        setStatus('请手动选中上方文本框并复制验证参数。');
      }
    });
  }

  function extractErrorCode(err) {
    if (typeof err === 'string') return err;
    if (err && typeof err === 'object') {
      if (typeof err.errorCode === 'string') return err.errorCode;
      if (typeof err.code === 'string') return err.code;
    }
    return '';
  }

  window.AliyunCaptchaConfig = { region: region, prefix: prefix };

  var instance = null;

  function handleSuccess(param) {
    if (typeof param !== 'string' || param.trim() === '') {
      setStatus('验证回调未返回有效参数，请重试。');
      return;
    }
    var value = param.trim();
    setStatus('验证通过，正在回传结果…');
    showFallback(value);
    var opened = false;
    try {
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage({
          type: 'zcode-captcha-ok',
          nonce: nonce,
          captchaVerifyParam: value,
          captchaRegion: region,
        }, window.location.origin);
        opened = true;
      }
    } catch (e) {
      opened = false;
    }
    if (opened) {
      setTimeout(function () {
        try { window.close(); } catch (e) {}
      }, 800);
    } else {
      setStatus('验证通过。请复制验证参数返回原面板。');
    }
  }

  function handleFail(err) {
    var code = extractErrorCode(err);
    if (code === 'F001' || code.indexOf('F001') === 0) {
      setStatus('请在弹出的验证框中完成验证');
      return;
    }
    if (code === 'F008' || code.indexOf('F008') === 0) {
      setStatus('当前网络/浏览器环境触发阿里云风控（F008），请切换网络或在官方 ZCode 桌面端领取');
      return;
    }
    setStatus(code === '' ? '验证失败，请重试。' : '验证失败（' + code + '），请重试。');
  }

  function handleError(err) {
    var code = extractErrorCode(err);
    if (code === 'F008' || code.indexOf('F008') === 0) {
      setStatus('当前网络/浏览器环境触发阿里云风控（F008），请切换网络或在官方 ZCode 桌面端领取');
      return;
    }
    setStatus(code === '' ? '验证组件异常，请重试。' : '验证组件异常（' + code + '），请重试。');
  }

  function handleClose() {
    if (statusEl && statusEl.textContent === '正在加载验证组件…') {
      setStatus('验证框已关闭，可点击「开始验证」重试。');
    }
  }

  function getInstance(inst) {
    instance = inst;
    setStatus('请点击「开始验证」完成人机验证。');
    setTimeout(function () {
      try {
        if (inst && typeof inst.startTracelessVerification === 'function') {
          inst.startTracelessVerification();
        } else if (triggerEl) {
          triggerEl.click();
        }
      } catch (e) {}
    }, 1500);
  }

  function initCaptcha() {
    if (typeof window.initAliyunCaptcha !== 'function') {
      setStatus('验证组件加载失败，请检查网络后刷新重试。');
      return;
    }
    try {
      window.initAliyunCaptcha({
        SceneId: sceneId,
        mode: 'popup',
        language: 'cn',
        element: '#zcode-captcha-mount',
        button: '#zcode-captcha-trigger',
        delayBeforeSuccess: false,
        getInstance: getInstance,
        success: handleSuccess,
        fail: handleFail,
        onError: handleError,
        onClose: handleClose,
      });
    } catch (e) {
      setStatus('验证组件初始化失败，请刷新重试。');
    }
  }

  var script = document.createElement('script');
  script.src = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
  script.async = true;
  script.onload = initCaptcha;
  script.onerror = function () {
    setStatus('验证组件加载失败，请检查网络后刷新重试。');
  };
  document.head.appendChild(script);
})();`
}
