/**
 * Recommended iframe sandbox attribute for rendering untrusted HTML previews.
 * NEVER combine "allow-scripts" with "allow-same-origin" for untrusted HTML!
 */
export const SAFE_HTML_PREVIEW_SANDBOX = 'allow-scripts';

export function isSafePreviewHref(rawHref: unknown): boolean {
  if (typeof rawHref !== 'string') return false;
  const trimmed = rawHref.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#') || trimmed.startsWith('/')) {
    return !trimmed.startsWith('//');
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function wrapSafeHtmlPreview(htmlContent: string): string {
  if (!htmlContent) return '';

  // a) Remove foreign <base href="..."> tags and <meta http-equiv="refresh"> redirects
  let cleaned = htmlContent
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, '');

  // b) Restrictive CSP meta tag to prevent data exfiltration / form hijacking inside sandboxed preview
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; font-src https: data:; script-src 'unsafe-inline'; form-action 'none'; base-uri 'none';">`;

  // c) Inject global link intercept script that validates href protocols before posting to parent
  const linkInterceptorScript = `
    <script>
      document.addEventListener('click', function(e) {
        var anchor = e.target && e.target.closest ? e.target.closest('a') : null;
        if (anchor) {
          e.preventDefault();
          var href = (anchor.getAttribute('href') || '').trim();
          var lower = href.toLowerCase();
          if (!href || lower.indexOf('javascript:') === 0 || lower.indexOf('data:') === 0 || lower.indexOf('vbscript:') === 0) {
            return;
          }
          if (href.charAt(0) === '#' || (href.charAt(0) === '/' && href.charAt(1) !== '/') || lower.indexOf('https://') === 0 || lower.indexOf('http://') === 0) {
            window.parent.postMessage({ type: 'frozen_core_iframe_link', href: href }, '*');
          }
        }
      }, true);
    </script>
  `;

  // d) Force common scroll-reveal classes ([data-aos], .wow, .elementor-invisible) visible via CSS
  const scrollRevealCss = `
    <style>
      [data-aos], .wow, .elementor-invisible {
        opacity: 1 !important;
        visibility: visible !important;
        transform: none !important;
        transition: none !important;
      }
    </style>
  `;

  const hasOpenHead = /<head\b[^>]*>/i.test(cleaned);
  const hasCloseHead = /<\/head>/i.test(cleaned);
  const hasOpenBody = /<body\b[^>]*>/i.test(cleaned);

  if (hasOpenHead) {
    // Place CSP immediately after opening <head...> so all subsequent tags/scripts are governed by it
    cleaned = cleaned.replace(/<head\b[^>]*>/i, (match) => `${match}${cspMeta}`);
    if (hasCloseHead) {
      cleaned = cleaned.replace(
        /<\/head>/i,
        (match) => `${scrollRevealCss}${linkInterceptorScript}${match}`
      );
    } else if (hasOpenBody) {
      cleaned = cleaned.replace(
        /<body\b[^>]*>/i,
        (match) => `${match}${scrollRevealCss}${linkInterceptorScript}`
      );
    } else {
      cleaned = `${cleaned}${scrollRevealCss}${linkInterceptorScript}`;
    }
  } else if (hasCloseHead) {
    cleaned = cleaned.replace(
      /<\/head>/i,
      (match) => `${cspMeta}${scrollRevealCss}${linkInterceptorScript}${match}`
    );
  } else if (hasOpenBody) {
    cleaned = cleaned.replace(
      /<body\b[^>]*>/i,
      (match) => `${match}${cspMeta}${scrollRevealCss}${linkInterceptorScript}`
    );
  } else {
    cleaned = `${cspMeta}${scrollRevealCss}${linkInterceptorScript}${cleaned}`;
  }

  return cleaned;
}
