import crypto from 'node:crypto';
import JSZip from 'jszip';
import { Parser } from 'htmlparser2';
import sharp from 'sharp';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  siteCollections,
  siteRecords,
  uploadSecurityScans,
  websiteRevisions,
  type UploadSecurityFinding,
  type WebsiteRevisionAsset,
  type WebsiteRevisionSection,
} from '../db/schema.ts';
import { createImageAssetForSite } from '../db/queries.ts';
import { scrubDangerousKeysDeep } from './bundleSync.ts';
import {
  MAX_IMAGE_UPLOAD_BYTES,
  storeValidatedImage,
} from './storageAdapter.ts';
import { sanitizeCssTokenValue } from '../lib/submoduleExport.ts';

export const WEBSITE_BUNDLE_SCHEMA_VERSION = 'portal-alpha-website/v1' as const;

export const DEFAULT_MAX_JSON_BYTES = 5 * 1024 * 1024; // 5 MB
export const DEFAULT_MAX_ZIP_COMPRESSED_BYTES = 15 * 1024 * 1024; // 15 MB
export const DEFAULT_MAX_ZIP_DECOMPRESSED_BYTES = 30 * 1024 * 1024; // 30 MB
export const DEFAULT_MAX_SINGLE_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
export const DEFAULT_MAX_ZIP_FILES = 80;
export const DEFAULT_MAX_IMAGE_WIDTH_PX = 1920;

const ALLOWED_EXTENSIONS = new Set([
  '.json',
  '.html',
  '.css',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.woff2',
]);

const RASTER_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

const BLOCKED_HTML_TAGS = new Set([
  'script',
  'iframe',
  'object',
  'embed',
  'applet',
  'base',
  'link',
  'style',
  'meta',
  'svg',
  'math',
  'template',
  'portal',
  'frame',
  'frameset',
  'noscript',
]);

const ALLOWED_HTML_TAGS = new Set([
  'section',
  'header',
  'footer',
  'nav',
  'main',
  'article',
  'aside',
  'div',
  'span',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'ul',
  'ol',
  'li',
  'a',
  'img',
  'picture',
  'source',
  'button',
  'figure',
  'figcaption',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'caption',
  'colgroup',
  'col',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'mark',
  'sub',
  'sup',
  'code',
  'pre',
  'blockquote',
  'cite',
  'q',
  'abbr',
  'br',
  'hr',
  'wbr',
  'time',
  'address',
  'small',
  'dl',
  'dt',
  'dd',
  'details',
  'summary',
  'form',
  'input',
  'textarea',
  'label',
  'select',
  'option',
  'optgroup',
  'fieldset',
  'legend',
  'meter',
  'progress',
  'output',
]);

const ALLOWED_STATIC_HTML_ATTRS = new Set([
  'role',
  'class',
  'id',
  'title',
  'lang',
  'dir',
  'alt',
  'loading',
  'decoding',
  'fetchpriority',
  'width',
  'height',
  'src',
  'srcset',
  'sizes',
  'media',
  'type',
  'href',
  'target',
  'rel',
  'download',
  'name',
  'value',
  'placeholder',
  'required',
  'disabled',
  'readonly',
  'checked',
  'selected',
  'multiple',
  'min',
  'max',
  'step',
  'minlength',
  'maxlength',
  'pattern',
  'rows',
  'cols',
  'for',
  'action',
  'method',
  'autocomplete',
  'inputmode',
  'tabindex',
  'hidden',
  'open',
  'colspan',
  'rowspan',
  'scope',
  'headers',
  'datetime',
  'cite',
  'start',
  'reversed',
  'style',
  'slot',
  'part',
  'draggable',
  'spellcheck',
  'translate',
  'novalidate',
]);

const BLOCKED_HTML_ATTRS = new Set([
  'srcdoc',
  'formaction',
  'xlink:href',
  'ping',
  'dynsrc',
  'lowsrc',
]);

export type WebsiteUploadInput =
  | {
      inputType: 'json';
      bundle: unknown;
      rawBytes?: number;
    }
  | {
      inputType: 'zip';
      zipBuffer?: Buffer;
      zipBase64?: string;
    };

export interface WebsiteUploadLimits {
  maxJsonBytes?: number;
  maxZipCompressedBytes?: number;
  maxZipDecompressedBytes?: number;
  maxSingleFileBytes?: number;
  maxZipFiles?: number;
  maxImageWidthPx?: number;
}

export interface SanitizedWebsiteAsset {
  originalName: string;
  outputFilename: string;
  mimeType: string;
  buffer: Buffer;
  sha256: string;
  bytes: number;
}

export interface SanitizedWebsiteBundle {
  schemaVersion: typeof WEBSITE_BUNDLE_SCHEMA_VERSION;
  manifest: Record<string, unknown>;
  content: Record<string, unknown>;
  stylesCss: string;
  sections: WebsiteRevisionSection[];
  assets: SanitizedWebsiteAsset[];
}

export type WebsiteUploadGateResult =
  | {
      ok: true;
      status: 'clean';
      inputType: 'zip' | 'json';
      sha256Hash: string;
      bundle: SanitizedWebsiteBundle;
      findings: UploadSecurityFinding[];
      warnings: UploadSecurityFinding[];
    }
  | {
      ok: false;
      status: 'rejected';
      inputType: 'zip' | 'json';
      sha256Hash: null;
      findings: UploadSecurityFinding[];
      warnings: UploadSecurityFinding[];
    };

class ZipBombLimitError extends Error {
  path: string;
  constructor(message: string, path: string) {
    super(message);
    this.name = 'ZipBombLimitError';
    this.path = path;
  }
}

function getExtensionLower(filePath: string): string {
  const base = filePath.split('/').pop() ?? '';
  const lastDot = base.lastIndexOf('.');
  if (lastDot <= 0) return '';
  return base.slice(lastDot).toLowerCase();
}

function hasPathTraversalOrUnsafePath(rawPath: string): {
  valid: boolean;
  reason?: string;
} {
  if (!rawPath || typeof rawPath !== 'string') {
    return { valid: false, reason: 'Leerer Dateipfad.' };
  }
  if (rawPath.includes('\0')) {
    return { valid: false, reason: 'Null-Byte im Dateipfad erkannt.' };
  }
  if (rawPath.includes('\\')) {
    return { valid: false, reason: 'Backslash (\\) im Dateipfad ist verboten.' };
  }
  if (rawPath.startsWith('/')) {
    return { valid: false, reason: 'Führender Slash (/) im Dateipfad ist verboten.' };
  }
  if (/^[a-zA-Z]:/.test(rawPath)) {
    return { valid: false, reason: 'Laufwerksbuchstabe im Dateipfad ist verboten.' };
  }
  const segments = rawPath.split('/');
  for (const seg of segments) {
    if (!seg) {
      return { valid: false, reason: 'Leeres Pfadsegment erkannt.' };
    }
    if (seg === '..' || seg === '.') {
      return {
        valid: false,
        reason: 'Path-Traversal-Segment (".." oder ".") im Dateipfad erkannt.',
      };
    }
    if (seg.startsWith('.')) {
      return {
        valid: false,
        reason: `Versteckte Datei oder versteckter Ordner ("${seg}") ist nicht erlaubt.`,
      };
    }
    if (/[\u0000-\u001F\u007F]/.test(seg)) {
      return { valid: false, reason: 'Steuerzeichen im Dateipfad erkannt.' };
    }
  }
  return { valid: true };
}

function validateAllowedExtension(
  relPath: string,
  findings: UploadSecurityFinding[]
): string | null {
  const ext = getExtensionLower(relPath);
  if (!ext || !ALLOWED_EXTENSIONS.has(ext)) {
    findings.push({
      stage: 1,
      severity: 'error',
      code: 'DISALLOWED_FILE_EXTENSION',
      path: relPath,
      message: `Stufe 1: Dateityp "${ext || '(ohne Endung)'}" in "${relPath}" ist nicht in der Sicherheits-Allowlist (.json, .html, .css, .png, .jpg, .jpeg, .webp, .woff2).`,
    });
    return null;
  }
  return ext;
}

function verifyMagicBytes(
  buf: Buffer,
  ext: string
): { valid: boolean; detected: string } {
  if (ext === '.png') {
    const ok =
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a;
    return { valid: ok, detected: ok ? 'PNG' : 'nicht-PNG' };
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    const ok =
      buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    return { valid: ok, detected: ok ? 'JPEG' : 'nicht-JPEG' };
  }
  if (ext === '.webp') {
    const ok =
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP';
    return { valid: ok, detected: ok ? 'WebP' : 'nicht-WebP' };
  }
  if (ext === '.woff2') {
    const ok =
      buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'wOF2';
    return { valid: ok, detected: ok ? 'WOFF2' : 'nicht-WOFF2' };
  }
  return { valid: false, detected: 'unbekannt' };
}

function decodeCssEscapes(css: string): string {
  // Decode CSS hex escapes (\XX to \XXXXXX + optional whitespace) and backslash-escaped chars
  return css
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g, (_m, hex: string) => {
      const codePoint = parseInt(hex, 16);
      if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
        return '';
      }
      return String.fromCodePoint(codePoint);
    })
    .replace(/\\([^\r\n\f0-9a-fA-F])/g, '$1');
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, ' ');
}

function inspectCssSafety(
  rawCss: string,
  filePath: string,
  findings: UploadSecurityFinding[],
  warnings: UploadSecurityFinding[],
  options?: { isInlineStyle?: boolean }
): void {
  const withoutComments = stripCssComments(rawCss);
  const decoded = decodeCssEscapes(withoutComments);
  const combinedSamples = [withoutComments, decoded];

  const rules: Array<{ re: RegExp; code: string; msg: string }> = [
    {
      re: /@import\b/i,
      code: 'CSS_IMPORT_FORBIDDEN',
      msg: 'CSS @import ist aus Sicherheits- und DSGVO-Gründen verboten.',
    },
    {
      re: /expression\s*\(/i,
      code: 'CSS_EXPRESSION_FORBIDDEN',
      msg: 'CSS expression() ist aus Sicherheitsgründen verboten.',
    },
    {
      re: /behavior\s*:/i,
      code: 'CSS_BEHAVIOR_FORBIDDEN',
      msg: 'CSS behavior: ist aus Sicherheitsgründen verboten.',
    },
    {
      re: /-moz-binding\s*:/i,
      code: 'CSS_MOZ_BINDING_FORBIDDEN',
      msg: 'CSS -moz-binding: ist aus Sicherheitsgründen verboten.',
    },
    {
      re: /javascript\s*:/i,
      code: 'CSS_JAVASCRIPT_URI',
      msg: 'javascript:-URI in CSS ist verboten.',
    },
    {
      re: /vbscript\s*:/i,
      code: 'CSS_VBSCRIPT_URI',
      msg: 'vbscript:-URI in CSS ist verboten.',
    },
    {
      re: /data\s*:\s*text\/html/i,
      code: 'CSS_DATA_HTML_URI',
      msg: 'data:text/html-URI in CSS ist verboten.',
    },
    {
      re: /data\s*:\s*image\/svg/i,
      code: 'CSS_DATA_SVG_URI',
      msg: 'data:image/svg+xml-URI in CSS ist verboten.',
    },
    {
      re: /url\s*\(\s*['"]?\s*(?:https?:|\/\/)/i,
      code: 'CSS_EXTERNAL_URL_FORBIDDEN',
      msg: 'Externe url(http://... / https://...) in CSS sind verboten (AT-DSGVO-Schutz gegen externe CDNs/Exfiltration). Nur lokale assets/ oder /_fonts/ erlaubt.',
    },
    {
      re: /<\/?style\b|<script\b/i,
      code: 'CSS_TAG_INJECTION',
      msg: 'HTML-Tag-Sequenz (<script>/</style>) in CSS erkannt.',
    },
  ];

  const reportedCodes = new Set<string>();
  for (const sample of combinedSamples) {
    for (const rule of rules) {
      if (!reportedCodes.has(rule.code) && rule.re.test(sample)) {
        reportedCodes.add(rule.code);
        findings.push({
          stage: 3,
          severity: 'error',
          code: rule.code,
          path: filePath,
          message: `Stufe 3 (${filePath}): ${rule.msg}`,
        });
      }
    }
  }

  // Helpful non-blocking warning for hardcoded hex colors outside :root
  if (!options?.isInlineStyle) {
    const withoutRoot = withoutComments.replace(/:root\s*\{[^}]*\}/gi, ' ');
    const hexMatches = withoutRoot.match(/#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g);
    if (hexMatches && hexMatches.length > 0) {
      const uniqueHex = Array.from(new Set(hexMatches)).slice(0, 6);
      warnings.push({
        stage: 3,
        severity: 'warning',
        code: 'CSS_HARDCODED_HEX_COLOR',
        path: filePath,
        message: `Hinweis (${filePath}): Feste Hex-Farben außerhalb von :root gefunden (${uniqueHex.join(', ')}). Empfohlen: var(--...) Design-Tokens verwenden.`,
      });
    }
  }
}

function normalizeUrlSchemeForCheck(raw: string): string {
  // Remove ASCII whitespace and control chars that browsers ignore inside URL schemes
  return raw.replace(/[\u0000-\u0020\u007F]+/g, '').toLowerCase();
}

function isAllowedHrefValue(rawHref: string): { valid: boolean; reason?: string } {
  const trimmed = rawHref.trim();
  if (!trimmed) return { valid: true };
  const normalized = normalizeUrlSchemeForCheck(trimmed);

  if (
    normalized.startsWith('javascript:') ||
    normalized.startsWith('vbscript:') ||
    normalized.startsWith('data:')
  ) {
    return { valid: false, reason: `Unsicheres Link-Schema in href="${trimmed.slice(0, 60)}".` };
  }
  if (
    normalized.startsWith('http://') ||
    normalized.startsWith('https://') ||
    normalized.startsWith('//')
  ) {
    return {
      valid: false,
      reason: `Externe URL in href="${trimmed.slice(0, 60)}" nicht erlaubt (nur relative Pfade, #, tel:, mailto:).`,
    };
  }
  if (normalized.startsWith('tel:') || normalized.startsWith('mailto:')) {
    return { valid: true };
  }
  if (trimmed.startsWith('#') || trimmed.startsWith('?')) {
    return { valid: true };
  }
  if (trimmed.includes('..')) {
    return { valid: false, reason: 'Path-Traversal ("..") in href nicht erlaubt.' };
  }
  // Reject any other unknown scheme like file:, ftp:, blob:
  if (/^[a-z][a-z0-9+.-]*:/i.test(normalized)) {
    return { valid: false, reason: `Nicht erlaubtes Protokoll in href="${trimmed.slice(0, 60)}".` };
  }
  return { valid: true };
}

function isAllowedLocalAssetSrc(rawSrc: string): { valid: boolean; reason?: string } {
  const trimmed = rawSrc.trim();
  if (!trimmed) return { valid: true };
  const normalized = normalizeUrlSchemeForCheck(trimmed);

  if (
    normalized.startsWith('javascript:') ||
    normalized.startsWith('vbscript:') ||
    normalized.startsWith('data:')
  ) {
    return { valid: false, reason: `Unsichere URI in src="${trimmed.slice(0, 60)}".` };
  }
  if (
    normalized.startsWith('http://') ||
    normalized.startsWith('https://') ||
    normalized.startsWith('//')
  ) {
    return {
      valid: false,
      reason: `Externe Medien-URL in src="${trimmed.slice(0, 60)}" ist verboten (nur lokale Paket-Assets erlaubt).`,
    };
  }
  if (trimmed.includes('..') || trimmed.includes('\\')) {
    return { valid: false, reason: 'Path-Traversal in src nicht erlaubt.' };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(normalized)) {
    return { valid: false, reason: `Nicht erlaubtes Protokoll in src="${trimmed.slice(0, 60)}".` };
  }
  return { valid: true };
}

function isAllowedFormAction(rawAction: string): { valid: boolean; reason?: string } {
  const trimmed = rawAction.trim();
  if (!trimmed || trimmed === '#') return { valid: true };
  const normalized = normalizeUrlSchemeForCheck(trimmed);
  if (
    normalized.startsWith('http://') ||
    normalized.startsWith('https://') ||
    normalized.startsWith('//') ||
    normalized.startsWith('javascript:') ||
    normalized.startsWith('vbscript:') ||
    normalized.startsWith('data:')
  ) {
    return {
      valid: false,
      reason: `Externe oder unsichere Form-Action "${trimmed.slice(0, 60)}" ist verboten.`,
    };
  }
  if (trimmed.includes('..')) {
    return { valid: false, reason: 'Path-Traversal in form action nicht erlaubt.' };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(normalized)) {
    return { valid: false, reason: `Nicht erlaubtes Protokoll in form action="${trimmed.slice(0, 60)}".` };
  }
  return { valid: true };
}

function inspectHtmlSection(
  html: string,
  filePath: string,
  findings: UploadSecurityFinding[],
  warnings: UploadSecurityFinding[]
): void {
  const parser = new Parser(
    {
      onprocessinginstruction(name, data) {
        const lowerName = name.toLowerCase();
        // Reject <?php ... ?>, <?xml ... ?>, etc.; only reject doctype if suspicious
        if (lowerName.startsWith('?') || /php/i.test(data)) {
          findings.push({
            stage: 3,
            severity: 'error',
            code: 'HTML_PROCESSING_INSTRUCTION_FORBIDDEN',
            path: filePath,
            message: `Stufe 3 (${filePath}): Verarbeitungsanweisung ("<${name}>") ist nicht erlaubt.`,
          });
        }
      },
      onopentag(rawTagName, attribs) {
        const tag = rawTagName.toLowerCase();
        if (BLOCKED_HTML_TAGS.has(tag)) {
          findings.push({
            stage: 3,
            severity: 'error',
            code: 'HTML_BLOCKED_TAG',
            path: filePath,
            message: `Stufe 3 (${filePath}): Verbotenes HTML-Tag <${tag}> erkannt.`,
          });
          return;
        }
        if (!ALLOWED_HTML_TAGS.has(tag)) {
          findings.push({
            stage: 3,
            severity: 'error',
            code: 'HTML_DISALLOWED_TAG',
            path: filePath,
            message: `Stufe 3 (${filePath}): Nicht freigegebenes HTML-Tag <${tag}> erkannt.`,
          });
          return;
        }

        for (const [rawAttrName, rawAttrVal] of Object.entries(attribs)) {
          const attrName = rawAttrName.toLowerCase();
          const attrVal = String(rawAttrVal ?? '');

          if (/^on[a-z]/i.test(attrName)) {
            findings.push({
              stage: 3,
              severity: 'error',
              code: 'HTML_EVENT_HANDLER_FORBIDDEN',
              path: filePath,
              message: `Stufe 3 (${filePath}): Event-Handler-Attribut "${attrName}" auf <${tag}> ist verboten.`,
            });
            continue;
          }

          if (BLOCKED_HTML_ATTRS.has(attrName)) {
            findings.push({
              stage: 3,
              severity: 'error',
              code: 'HTML_BLOCKED_ATTR',
              path: filePath,
              message: `Stufe 3 (${filePath}): Verbotenes Attribut "${attrName}" auf <${tag}> erkannt.`,
            });
            continue;
          }

          const isDataAttr = /^data-[a-z0-9_-]{1,80}$/.test(attrName);
          const isAriaAttr = /^aria-[a-z0-9_-]{1,60}$/.test(attrName);
          if (!isDataAttr && !isAriaAttr && !ALLOWED_STATIC_HTML_ATTRS.has(attrName)) {
            findings.push({
              stage: 3,
              severity: 'error',
              code: 'HTML_DISALLOWED_ATTR',
              path: filePath,
              message: `Stufe 3 (${filePath}): Nicht freigegebenes Attribut "${attrName}" auf <${tag}> erkannt.`,
            });
            continue;
          }

          // Check dangerous URI schemes across ALL attributes
          const compactVal = normalizeUrlSchemeForCheck(attrVal);
          if (
            compactVal.includes('javascript:') ||
            compactVal.includes('vbscript:') ||
            compactVal.includes('data:text/html') ||
            compactVal.includes('data:image/svg')
          ) {
            findings.push({
              stage: 3,
              severity: 'error',
              code: 'HTML_DANGEROUS_URI_SCHEME',
              path: filePath,
              message: `Stufe 3 (${filePath}): Gefährliches URI-Schema in Attribut "${attrName}" auf <${tag}> erkannt.`,
            });
            continue;
          }

          if (attrName === 'href') {
            const check = isAllowedHrefValue(attrVal);
            if (!check.valid) {
              findings.push({
                stage: 3,
                severity: 'error',
                code: 'HTML_FORBIDDEN_HREF',
                path: filePath,
                message: `Stufe 3 (${filePath}): ${check.reason}`,
              });
            }
          } else if (attrName === 'src') {
            const check = isAllowedLocalAssetSrc(attrVal);
            if (!check.valid) {
              findings.push({
                stage: 3,
                severity: 'error',
                code: 'HTML_FORBIDDEN_SRC',
                path: filePath,
                message: `Stufe 3 (${filePath}): ${check.reason}`,
              });
            }
          } else if (attrName === 'srcset') {
            const candidates = attrVal.split(',').map((s) => s.trim().split(/\s+/)[0] ?? '');
            for (const cand of candidates) {
              if (!cand) continue;
              const check = isAllowedLocalAssetSrc(cand);
              if (!check.valid) {
                findings.push({
                  stage: 3,
                  severity: 'error',
                  code: 'HTML_FORBIDDEN_SRCSET',
                  path: filePath,
                  message: `Stufe 3 (${filePath}): ${check.reason}`,
                });
              }
            }
          } else if (attrName === 'action') {
            const check = isAllowedFormAction(attrVal);
            if (!check.valid) {
              findings.push({
                stage: 3,
                severity: 'error',
                code: 'HTML_FORBIDDEN_ACTION',
                path: filePath,
                message: `Stufe 3 (${filePath}): ${check.reason}`,
              });
            }
          } else if (attrName === 'style') {
            inspectCssSafety(attrVal, `${filePath} [style]`, findings, warnings, {
              isInlineStyle: true,
            });
          }
        }
      },
    },
    {
      decodeEntities: true,
      lowerCaseTags: true,
      lowerCaseAttributeNames: true,
    }
  );

  parser.write(html);
  parser.end();
}

function validateAndSanitizeThemeTokens(
  rawTokens: unknown,
  findings: UploadSecurityFinding[],
  depth = 0
): unknown {
  if (depth > 4) {
    findings.push({
      stage: 5,
      severity: 'error',
      code: 'MANIFEST_THEME_TOKENS_TOO_DEEP',
      path: 'manifest.json',
      message: 'Stufe 5 (manifest.json): themeTokens sind zu tief verschachtelt.',
    });
    return {};
  }
  if (rawTokens === null || rawTokens === undefined) return undefined;
  if (typeof rawTokens === 'string') {
    const sentinel = '__INVALID_CSS_TOKEN__';
    const sanitized = sanitizeCssTokenValue(rawTokens, sentinel);
    if (sanitized === sentinel) {
      findings.push({
        stage: 5,
        severity: 'error',
        code: 'MANIFEST_UNSAFE_THEME_TOKEN',
        path: 'manifest.json',
        message: `Stufe 5 (manifest.json): Unsicherer CSS-Token-Wert erkannt ("${rawTokens.slice(0, 60)}").`,
      });
      return '';
    }
    return sanitized;
  }
  if (typeof rawTokens === 'number' || typeof rawTokens === 'boolean') {
    return rawTokens;
  }
  if (typeof rawTokens !== 'object' || Array.isArray(rawTokens)) {
    findings.push({
      stage: 5,
      severity: 'error',
      code: 'MANIFEST_INVALID_THEME_TOKENS',
      path: 'manifest.json',
      message: 'Stufe 5 (manifest.json): themeTokens muss ein Objekt sein.',
    });
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawTokens as Record<string, unknown>)) {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(k)) {
      findings.push({
        stage: 5,
        severity: 'error',
        code: 'MANIFEST_INVALID_THEME_TOKEN_KEY',
        path: 'manifest.json',
        message: `Stufe 5 (manifest.json): Ungültiger themeTokens-Schlüssel "${k.slice(0, 40)}".`,
      });
      continue;
    }
    out[k] = validateAndSanitizeThemeTokens(v, findings, depth + 1);
  }
  return out;
}

function canonicalizeForHash(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForHash(item));
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const val = (value as Record<string, unknown>)[key];
    if (val !== undefined) {
      sorted[key] = canonicalizeForHash(val);
    }
  }
  return sorted;
}

function computeCanonicalBundleSha256(bundle: SanitizedWebsiteBundle): string {
  const canonicalPayload = canonicalizeForHash({
    schemaVersion: bundle.schemaVersion,
    manifest: bundle.manifest,
    content: bundle.content,
    sections: bundle.sections.map((s) => ({
      id: s.id,
      filename: s.filename,
      sectionType: s.sectionType,
      html: s.html,
    })),
    stylesCss: bundle.stylesCss,
    assets: [...bundle.assets]
      .map((a) => ({
        originalName: a.originalName,
        outputFilename: a.outputFilename,
        mimeType: a.mimeType,
        sha256: a.sha256,
        bytes: a.bytes,
      }))
      .sort((a, b) => a.originalName.localeCompare(b.originalName)),
  });
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalPayload), 'utf8')
    .digest('hex');
}

async function readZipEntryStreamingWithLimit(
  entry: JSZip.JSZipObject,
  maxSingleFileBytes: number,
  remainingTotalBytes: number,
  displayPath: string
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const stream = entry.nodeStream('nodebuffer');
    const chunks: Buffer[] = [];
    let entryBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        stream.pause();
        stream.removeAllListeners('data');
        if (typeof (stream as unknown as { destroy?: () => void }).destroy === 'function') {
          (stream as unknown as { destroy: () => void }).destroy();
        }
      } catch {
        // ignore stream teardown errors
      }
      reject(err);
    };

    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      entryBytes += buf.length;
      if (entryBytes > maxSingleFileBytes) {
        fail(
          new ZipBombLimitError(
            `Stufe 1 (ZIP-Bomb-Schutz): Einzeldatei "${displayPath}" überschreitet das Limit von ${Math.round(maxSingleFileBytes / (1024 * 1024))} MB beim Entpacken.`,
            displayPath
          )
        );
        return;
      }
      if (entryBytes > remainingTotalBytes) {
        fail(
          new ZipBombLimitError(
            `Stufe 1 (ZIP-Bomb-Schutz): Entpackte Gesamtgröße des ZIP-Pakets überschreitet das zulässige Limit bei "${displayPath}".`,
            displayPath
          )
        );
        return;
      }
      chunks.push(buf);
    });

    stream.on('error', (err: Error) => {
      fail(err);
    });

    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, entryBytes));
    });
  });
}

function detectSmartBundlePrefix(entryNames: string[]): string {
  const nonDirNames = entryNames.map((n) => n.replace(/^\.\//, ''));
  // Direct root folder: portal-alpha-bundle/...
  if (nonDirNames.some((n) => n.startsWith('portal-alpha-bundle/'))) {
    return 'portal-alpha-bundle/';
  }
  // Single wrapper directory (e.g. ai-studio-export/portal-alpha-bundle/...)
  const nestedMatches = new Set<string>();
  for (const name of nonDirNames) {
    const match = /^([^/\\]+\/portal-alpha-bundle\/)/.exec(name);
    if (match && !match[1].startsWith('.') && !match[1].includes('..')) {
      nestedMatches.add(match[1]);
    }
  }
  if (nestedMatches.size === 1) {
    return Array.from(nestedMatches)[0];
  }
  return '';
}

function inferSectionMetaFromFilename(relPath: string): {
  id: string;
  filename: string;
  sectionType: string;
} {
  const baseName = relPath.split('/').pop() ?? relPath;
  const stem = baseName.replace(/\.html$/i, '');
  const cleanId = stem.replace(/[^a-zA-Z0-9_-]+/g, '-').toLowerCase() || 'section';
  const sectionType =
    stem.replace(/^\d+[-_]?/, '').replace(/[^a-zA-Z0-9_-]+/g, '_').toLowerCase() ||
    cleanId;
  return {
    id: cleanId,
    filename: baseName,
    sectionType,
  };
}

async function reencodeImageToCleanWebp(
  rawBuf: Buffer,
  assetPath: string,
  maxWidthPx: number,
  findings: UploadSecurityFinding[]
): Promise<Buffer | null> {
  try {
    const pipeline = sharp(rawBuf, {
      failOn: 'error',
      limitInputPixels: 268402689,
    });
    const meta = await pipeline.metadata();
    if (!meta.width || !meta.height || !meta.format) {
      findings.push({
        stage: 4,
        severity: 'error',
        code: 'IMAGE_CORRUPT_METADATA',
        path: assetPath,
        message: `Stufe 4 (${assetPath}): Bild konnte nicht als gültiges Rasterbild dekodiert werden.`,
      });
      return null;
    }

    // Re-encoding strips all EXIF, GPS, XMP, ICC and destroys appended polyglot payloads.
    let webpBuf = await sharp(rawBuf, {
      failOn: 'error',
      limitInputPixels: 268402689,
    })
      .rotate()
      .resize({ width: maxWidthPx, withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();

    if (webpBuf.length > MAX_IMAGE_UPLOAD_BYTES) {
      webpBuf = await sharp(rawBuf, {
        failOn: 'error',
        limitInputPixels: 268402689,
      })
        .rotate()
        .resize({ width: maxWidthPx, withoutEnlargement: true })
        .webp({ quality: 68 })
        .toBuffer();
    }

    if (webpBuf.length > MAX_IMAGE_UPLOAD_BYTES) {
      findings.push({
        stage: 4,
        severity: 'error',
        code: 'IMAGE_EXCEEDS_2MB_AFTER_WEBP',
        path: assetPath,
        message: `Stufe 4 (${assetPath}): Neu kodiertes WebP überschreitet das maximale Bildlimit von 2 MB.`,
      });
      return null;
    }

    return webpBuf;
  } catch (err: any) {
    findings.push({
      stage: 4,
      severity: 'error',
      code: 'IMAGE_REENCODE_FAILED',
      path: assetPath,
      message: `Stufe 4 (${assetPath}): Bild-Neucodierung fehlgeschlagen (${String(err?.message || 'beschädigte Bilddaten').slice(0, 120)}).`,
    });
    return null;
  }
}

interface RawExtractedBundle {
  topLevelSchemaVersion?: unknown;
  manifestRaw: unknown;
  contentRaw: unknown;
  stylesCssRaw: unknown;
  sectionsRaw: Array<{
    id: string;
    filename: string;
    sectionType: string;
    html: string;
    pathLabel: string;
  }>;
  assetsRaw: Array<{
    originalName: string;
    ext: string;
    buffer: Buffer;
  }>;
}

/**
 * 6-Stage Website Upload Malware & Integrity Inspection Gate (`portal-alpha-website/v1`).
 * Runs completely in RAM before anything is persisted to PostgreSQL or Object Storage.
 */
export async function inspectAndSanitizeWebsiteUpload(
  input: WebsiteUploadInput,
  options?: WebsiteUploadLimits
): Promise<WebsiteUploadGateResult> {
  const limits = {
    maxJsonBytes: options?.maxJsonBytes ?? DEFAULT_MAX_JSON_BYTES,
    maxZipCompressedBytes:
      options?.maxZipCompressedBytes ?? DEFAULT_MAX_ZIP_COMPRESSED_BYTES,
    maxZipDecompressedBytes:
      options?.maxZipDecompressedBytes ?? DEFAULT_MAX_ZIP_DECOMPRESSED_BYTES,
    maxSingleFileBytes:
      options?.maxSingleFileBytes ?? DEFAULT_MAX_SINGLE_FILE_BYTES,
    maxZipFiles: options?.maxZipFiles ?? DEFAULT_MAX_ZIP_FILES,
    maxImageWidthPx: options?.maxImageWidthPx ?? DEFAULT_MAX_IMAGE_WIDTH_PX,
  };

  const findings: UploadSecurityFinding[] = [];
  const warnings: UploadSecurityFinding[] = [];
  const inputType = input.inputType;

  const rejectNow = (): WebsiteUploadGateResult => ({
    ok: false,
    status: 'rejected',
    inputType,
    sha256Hash: null,
    findings: [...findings, ...warnings],
    warnings,
  });

  let extracted: RawExtractedBundle;

  // =========================================================================
  // STUFE 1 & 2: Input-Parsing, Pfad-/Datei-Allowlist, ZIP-Bomb-Schutz & Magic-Bytes
  // =========================================================================
  if (input.inputType === 'json') {
    if (
      typeof input.rawBytes === 'number' &&
      input.rawBytes > limits.maxJsonBytes
    ) {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'JSON_SIZE_EXCEEDED',
        message: `Stufe 1: JSON-Paket überschreitet das Limit von ${Math.round(limits.maxJsonBytes / (1024 * 1024))} MB.`,
      });
      return rejectNow();
    }

    if (
      !input.bundle ||
      typeof input.bundle !== 'object' ||
      Array.isArray(input.bundle)
    ) {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'JSON_INVALID_ROOT',
        message: 'Stufe 1: JSON-Upload muss ein gültiges Paket-Objekt sein.',
      });
      return rejectNow();
    }

    let serializedBytes = 0;
    try {
      serializedBytes = Buffer.byteLength(JSON.stringify(input.bundle), 'utf8');
    } catch {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'JSON_UNSERIALIZABLE',
        message: 'Stufe 1: JSON-Paket ist nicht serialisierbar.',
      });
      return rejectNow();
    }
    if (serializedBytes > limits.maxJsonBytes) {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'JSON_SIZE_EXCEEDED',
        message: `Stufe 1: JSON-Paket (${(serializedBytes / (1024 * 1024)).toFixed(2)} MB) überschreitet das Limit von ${Math.round(limits.maxJsonBytes / (1024 * 1024))} MB.`,
      });
      return rejectNow();
    }

    const obj = input.bundle as Record<string, unknown>;
    const rawSections = Array.isArray(obj.sections) ? obj.sections : [];
    const sectionsRaw: RawExtractedBundle['sectionsRaw'] = [];

    if (rawSections.length === 0) {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'SECTIONS_MISSING',
        message: 'Stufe 1: Mindestens eine HTML-Sektion unter "sections" ist erforderlich.',
      });
    }
    if (rawSections.length > limits.maxZipFiles) {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'TOO_MANY_SECTIONS',
        message: `Stufe 1: Maximal ${limits.maxZipFiles} Sektionen pro Paket erlaubt.`,
      });
    }

    for (let i = 0; i < rawSections.length; i++) {
      const s = rawSections[i];
      if (!s || typeof s !== 'object' || Array.isArray(s)) {
        findings.push({
          stage: 1,
          severity: 'error',
          code: 'SECTION_INVALID_ENTRY',
          message: `Stufe 1: Sektion #${i + 1} ist ungültig.`,
        });
        continue;
      }
      const secObj = s as Record<string, unknown>;
      const filename = String(secObj.filename ?? '').trim();
      const pathCheck = hasPathTraversalOrUnsafePath(filename);
      if (!pathCheck.valid) {
        findings.push({
          stage: 1,
          severity: 'error',
          code: 'SECTION_UNSAFE_PATH',
          path: filename,
          message: `Stufe 1: Ungültiger Sektions-Dateiname "${filename}": ${pathCheck.reason}`,
        });
        continue;
      }
      const ext = validateAllowedExtension(filename, findings);
      if (ext !== '.html') {
        if (ext) {
          findings.push({
            stage: 1,
            severity: 'error',
            code: 'SECTION_MUST_BE_HTML',
            path: filename,
            message: `Stufe 1: Sektionsdatei "${filename}" muss die Endung .html haben.`,
          });
        }
        continue;
      }
      const html = typeof secObj.html === 'string' ? secObj.html : '';
      if (!html.trim()) {
        findings.push({
          stage: 1,
          severity: 'error',
          code: 'SECTION_EMPTY_HTML',
          path: filename,
          message: `Stufe 1: Sektion "${filename}" enthält keinen HTML-Inhalt.`,
        });
        continue;
      }
      if (Buffer.byteLength(html, 'utf8') > limits.maxSingleFileBytes) {
        findings.push({
          stage: 1,
          severity: 'error',
          code: 'SECTION_TOO_LARGE',
          path: filename,
          message: `Stufe 1: Sektion "${filename}" überschreitet das Einzeldatei-Limit.`,
        });
        continue;
      }
      const inferred = inferSectionMetaFromFilename(filename);
      sectionsRaw.push({
        id: String(secObj.id ?? inferred.id).trim().slice(0, 80) || inferred.id,
        filename,
        sectionType:
          String(secObj.sectionType ?? inferred.sectionType).trim().slice(0, 80) ||
          inferred.sectionType,
        html,
        pathLabel: filename.startsWith('sections/') ? filename : `sections/${filename}`,
      });
    }

    const rawAssets = Array.isArray(obj.assets) ? obj.assets : [];
    const assetsRaw: RawExtractedBundle['assetsRaw'] = [];
    if (rawAssets.length > limits.maxZipFiles) {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'TOO_MANY_ASSETS',
        message: `Stufe 1: Maximal ${limits.maxZipFiles} Assets pro Paket erlaubt.`,
      });
    }

    for (let i = 0; i < rawAssets.length; i++) {
      const a = rawAssets[i];
      if (!a || typeof a !== 'object' || Array.isArray(a)) {
        findings.push({
          stage: 1,
          severity: 'error',
          code: 'ASSET_INVALID_ENTRY',
          message: `Stufe 1: Asset #${i + 1} ist ungültig.`,
        });
        continue;
      }
      const assetObj = a as Record<string, unknown>;
      const filename = String(assetObj.filename ?? '').trim();
      const pathCheck = hasPathTraversalOrUnsafePath(filename);
      if (!pathCheck.valid) {
        findings.push({
          stage: 1,
          severity: 'error',
          code: 'ASSET_UNSAFE_PATH',
          path: filename,
          message: `Stufe 1: Ungültiger Asset-Pfad "${filename}": ${pathCheck.reason}`,
        });
        continue;
      }
      const ext = validateAllowedExtension(filename, findings);
      if (!ext) continue;
      if (!RASTER_IMAGE_EXTENSIONS.has(ext) && ext !== '.woff2') {
        findings.push({
          stage: 1,
          severity: 'error',
          code: 'ASSET_DISALLOWED_TYPE',
          path: filename,
          message: `Stufe 1: Asset "${filename}" darf nur ein Bild (.png/.jpg/.jpeg/.webp) oder .woff2 sein.`,
        });
        continue;
      }
      const rawB64 = String(assetObj.base64 ?? '')
        .trim()
        .replace(/^data:[^;]+;base64,/i, '');
      if (!rawB64 || !/^[A-Za-z0-9+/=\s]+$/.test(rawB64)) {
        findings.push({
          stage: 2,
          severity: 'error',
          code: 'ASSET_INVALID_BASE64',
          path: filename,
          message: `Stufe 2: Asset "${filename}" enthält ungültige Base64-Daten.`,
        });
        continue;
      }
      const buf = Buffer.from(rawB64.replace(/\s+/g, ''), 'base64');
      if (buf.length === 0 || buf.length > limits.maxSingleFileBytes) {
        findings.push({
          stage: 1,
          severity: 'error',
          code: 'ASSET_SIZE_EXCEEDED',
          path: filename,
          message: `Stufe 1: Asset "${filename}" ist leer oder überschreitet das Einzeldatei-Limit.`,
        });
        continue;
      }
      const magic = verifyMagicBytes(buf, ext);
      if (!magic.valid) {
        findings.push({
          stage: 2,
          severity: 'error',
          code: 'MAGIC_BYTES_MISMATCH',
          path: filename,
          message: `Stufe 2: Dateiinhalt von "${filename}" stimmt nicht mit den erwarteten Magic-Bytes für ${ext} überein (${magic.detected}).`,
        });
        continue;
      }
      assetsRaw.push({ originalName: filename, ext, buffer: buf });
    }

    extracted = {
      topLevelSchemaVersion: obj.schemaVersion,
      manifestRaw: obj.manifest,
      contentRaw: obj.content,
      stylesCssRaw: obj.stylesCss,
      sectionsRaw,
      assetsRaw,
    };
  } else {
    // ZIP Input
    let zipBuf: Buffer;
    if (Buffer.isBuffer(input.zipBuffer)) {
      zipBuf = input.zipBuffer;
    } else if (typeof input.zipBase64 === 'string' && input.zipBase64.trim()) {
      const cleaned = input.zipBase64
        .trim()
        .replace(/^data:[^;]+;base64,/i, '')
        .replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
        findings.push({
          stage: 1,
          severity: 'error',
          code: 'ZIP_INVALID_BASE64',
          message: 'Stufe 1: Ungültige Base64-Kodierung für ZIP-Upload.',
        });
        return rejectNow();
      }
      zipBuf = Buffer.from(cleaned, 'base64');
    } else {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'ZIP_MISSING',
        message: 'Stufe 1: Kein ZIP-Archiv übergeben.',
      });
      return rejectNow();
    }

    if (zipBuf.length === 0 || zipBuf.length > limits.maxZipCompressedBytes) {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'ZIP_COMPRESSED_SIZE_EXCEEDED',
        message: `Stufe 1: ZIP-Datei ist leer oder überschreitet das komprimierte Limit von ${Math.round(limits.maxZipCompressedBytes / (1024 * 1024))} MB.`,
      });
      return rejectNow();
    }

    // ZIP Magic bytes: PK\x03\x04, PK\x05\x06, or PK\x07\x08
    const isZipMagic =
      zipBuf.length >= 4 &&
      zipBuf[0] === 0x50 &&
      zipBuf[1] === 0x4b &&
      (zipBuf[2] === 0x03 || zipBuf[2] === 0x05 || zipBuf[2] === 0x07);
    if (!isZipMagic) {
      findings.push({
        stage: 2,
        severity: 'error',
        code: 'ZIP_INVALID_MAGIC_BYTES',
        message: 'Stufe 2: Hochgeladene Datei hat keine gültigen ZIP-Magic-Bytes.',
      });
      return rejectNow();
    }

    let zip: JSZip;
    try {
      zip = await JSZip.loadAsync(zipBuf, { checkCRC32: true });
    } catch (err: any) {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'ZIP_PARSE_FAILED',
        message: `Stufe 1: ZIP-Archiv konnte nicht gelesen werden (${String(err?.message || 'beschädigtes Archiv').slice(0, 120)}).`,
      });
      return rejectNow();
    }

    const allRawEntries = Object.values(zip.files).filter((e) => !e.dir);
    const smartPrefix = detectSmartBundlePrefix(allRawEntries.map((e) => e.name));

    const candidateEntries: Array<{ relPath: string; entry: JSZip.JSZipObject }> = [];
    for (const entry of allRawEntries) {
      const normalizedRaw = entry.name.replace(/^\.\//, '');
      if (smartPrefix) {
        if (!normalizedRaw.startsWith(smartPrefix)) {
          // Smart-Folder mode: ignore outer AI-Studio / Vite / React files outside portal-alpha-bundle/
          continue;
        }
        const rel = normalizedRaw.slice(smartPrefix.length);
        if (!rel) continue;
        candidateEntries.push({ relPath: rel, entry });
      } else {
        candidateEntries.push({ relPath: normalizedRaw, entry });
      }
    }

    if (candidateEntries.length === 0) {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'ZIP_EMPTY',
        message: 'Stufe 1: Das ZIP-Paket enthält keine auswertbaren Dateien.',
      });
      return rejectNow();
    }

    if (candidateEntries.length > limits.maxZipFiles) {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'ZIP_TOO_MANY_FILES',
        message: `Stufe 1: ZIP-Paket enthält ${candidateEntries.length} Dateien (max. ${limits.maxZipFiles} erlaubt).`,
      });
      return rejectNow();
    }

    // Stage 1 pre-scan BEFORE decompressing any bytes!
    const validEntries: Array<{
      relPath: string;
      ext: string;
      entry: JSZip.JSZipObject;
    }> = [];

    for (const { relPath, entry } of candidateEntries) {
      const pathCheck = hasPathTraversalOrUnsafePath(relPath);
      if (!pathCheck.valid) {
        findings.push({
          stage: 1,
          severity: 'error',
          code: 'ZIP_UNSAFE_PATH',
          path: relPath,
          message: `Stufe 1: Unsicherer Dateipfad "${relPath}": ${pathCheck.reason}`,
        });
        continue;
      }

      const ext = validateAllowedExtension(relPath, findings);
      if (!ext) continue;

      // Enforce expected bundle folder structure so uninspected files cannot sneak through
      const isRootManifest = relPath === 'manifest.json';
      const isRootContent = relPath === 'content.json';
      const isRootStyles = relPath === 'styles.css';
      const isSectionHtml =
        relPath.startsWith('sections/') &&
        relPath.split('/').length === 2 &&
        ext === '.html';
      const isAssetFile =
        relPath.startsWith('assets/') &&
        (RASTER_IMAGE_EXTENSIONS.has(ext) || ext === '.woff2');

      if (
        !isRootManifest &&
        !isRootContent &&
        !isRootStyles &&
        !isSectionHtml &&
        !isAssetFile
      ) {
        findings.push({
          stage: 1,
          severity: 'error',
          code: 'ZIP_UNEXPECTED_FILE_LOCATION',
          path: relPath,
          message: `Stufe 1: Unerwartete Datei "${relPath}". Erlaubt sind nur manifest.json, content.json, styles.css, sections/*.html sowie assets/* (.png/.jpg/.jpeg/.webp/.woff2).`,
        });
        continue;
      }

      validEntries.push({ relPath, ext, entry });
    }

    // Hard fail immediately if Stage 1 caught any forbidden path/extension
    if (findings.length > 0) {
      return rejectNow();
    }

    // Streaming decompression with hard ZIP-bomb byte counter
    let totalDecompressedBytes = 0;
    const fileBuffers = new Map<string, { ext: string; buffer: Buffer }>();

    for (const item of validEntries) {
      const remaining = limits.maxZipDecompressedBytes - totalDecompressedBytes;
      if (remaining <= 0) {
        findings.push({
          stage: 1,
          severity: 'error',
          code: 'ZIP_BOMB_TOTAL_LIMIT',
          path: item.relPath,
          message: `Stufe 1 (ZIP-Bomb-Schutz): Entpackte Gesamtgröße überschreitet das Limit von ${Math.round(limits.maxZipDecompressedBytes / (1024 * 1024))} MB.`,
        });
        return rejectNow();
      }

      try {
        const buf = await readZipEntryStreamingWithLimit(
          item.entry,
          limits.maxSingleFileBytes,
          remaining,
          item.relPath
        );
        totalDecompressedBytes += buf.length;
        fileBuffers.set(item.relPath, { ext: item.ext, buffer: buf });
      } catch (err: any) {
        if (err instanceof ZipBombLimitError) {
          findings.push({
            stage: 1,
            severity: 'error',
            code: 'ZIP_BOMB_LIMIT_EXCEEDED',
            path: err.path,
            message: err.message,
          });
          return rejectNow();
        }
        findings.push({
          stage: 1,
          severity: 'error',
          code: 'ZIP_ENTRY_DECOMPRESS_ERROR',
          path: item.relPath,
          message: `Stufe 1: Fehler beim Entpacken von "${item.relPath}": ${String(err?.message || 'Entpackfehler').slice(0, 120)}`,
        });
        return rejectNow();
      }
    }

    // Parse required core files from ZIP
    const manifestEntry = fileBuffers.get('manifest.json');
    const contentEntry = fileBuffers.get('content.json');
    const stylesEntry = fileBuffers.get('styles.css');

    let manifestRaw: unknown = null;
    if (!manifestEntry) {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'MANIFEST_MISSING',
        path: 'manifest.json',
        message: 'Stufe 1: Pflichtdatei "manifest.json" fehlt im ZIP-Paket.',
      });
    } else {
      try {
        manifestRaw = JSON.parse(manifestEntry.buffer.toString('utf8'));
      } catch {
        findings.push({
          stage: 5,
          severity: 'error',
          code: 'MANIFEST_INVALID_JSON',
          path: 'manifest.json',
          message: 'Stufe 5: "manifest.json" enthält ungültiges JSON.',
        });
      }
    }

    let contentRaw: unknown = null;
    if (!contentEntry) {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'CONTENT_MISSING',
        path: 'content.json',
        message: 'Stufe 1: Pflichtdatei "content.json" fehlt im ZIP-Paket.',
      });
    } else {
      try {
        contentRaw = JSON.parse(contentEntry.buffer.toString('utf8'));
      } catch {
        findings.push({
          stage: 5,
          severity: 'error',
          code: 'CONTENT_INVALID_JSON',
          path: 'content.json',
          message: 'Stufe 5: "content.json" enthält ungültiges JSON.',
        });
      }
    }

    let stylesCssRaw: unknown = null;
    if (!stylesEntry) {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'STYLES_MISSING',
        path: 'styles.css',
        message: 'Stufe 1: Pflichtdatei "styles.css" fehlt im ZIP-Paket.',
      });
    } else {
      stylesCssRaw = stylesEntry.buffer.toString('utf8');
    }

    const sectionsRaw: RawExtractedBundle['sectionsRaw'] = [];
    const assetsRaw: RawExtractedBundle['assetsRaw'] = [];

    const sortedPaths = Array.from(fileBuffers.keys()).sort((a, b) =>
      a.localeCompare(b)
    );
    for (const relPath of sortedPaths) {
      const entry = fileBuffers.get(relPath)!;
      if (relPath.startsWith('sections/')) {
        const html = entry.buffer.toString('utf8');
        if (!html.trim()) {
          findings.push({
            stage: 1,
            severity: 'error',
            code: 'SECTION_EMPTY_HTML',
            path: relPath,
            message: `Stufe 1: Sektion "${relPath}" ist leer.`,
          });
          continue;
        }
        const meta = inferSectionMetaFromFilename(relPath);
        sectionsRaw.push({
          id: meta.id,
          filename: meta.filename,
          sectionType: meta.sectionType,
          html,
          pathLabel: relPath,
        });
      } else if (relPath.startsWith('assets/')) {
        const magic = verifyMagicBytes(entry.buffer, entry.ext);
        if (!magic.valid) {
          findings.push({
            stage: 2,
            severity: 'error',
            code: 'MAGIC_BYTES_MISMATCH',
            path: relPath,
            message: `Stufe 2: Dateiinhalt von "${relPath}" stimmt nicht mit den erwarteten Magic-Bytes für ${entry.ext} überein (${magic.detected}).`,
          });
          continue;
        }
        assetsRaw.push({
          originalName: relPath,
          ext: entry.ext,
          buffer: entry.buffer,
        });
      }
    }

    if (sectionsRaw.length === 0) {
      findings.push({
        stage: 1,
        severity: 'error',
        code: 'SECTIONS_MISSING',
        message: 'Stufe 1: Mindestens eine HTML-Sektion unter "sections/*.html" ist erforderlich.',
      });
    }

    const manifestObj =
      manifestRaw && typeof manifestRaw === 'object' && !Array.isArray(manifestRaw)
        ? (manifestRaw as Record<string, unknown>)
        : null;

    extracted = {
      topLevelSchemaVersion: manifestObj?.schemaVersion,
      manifestRaw,
      contentRaw,
      stylesCssRaw,
      sectionsRaw,
      assetsRaw,
    };
  }

  if (findings.length > 0) {
    return rejectNow();
  }

  // =========================================================================
  // STUFE 3: Strikter HTML- & CSS-Parser
  // =========================================================================
  if (typeof extracted.stylesCssRaw !== 'string') {
    findings.push({
      stage: 3,
      severity: 'error',
      code: 'STYLES_NOT_STRING',
      path: 'styles.css',
      message: 'Stufe 3: styles.css muss eine Zeichenkette sein.',
    });
  } else {
    inspectCssSafety(extracted.stylesCssRaw, 'styles.css', findings, warnings);
  }

  for (const sec of extracted.sectionsRaw) {
    inspectHtmlSection(sec.html, sec.pathLabel, findings, warnings);
  }

  if (findings.length > 0) {
    return rejectNow();
  }

  // =========================================================================
  // STUFE 5 (vor Bild-Neucodierung für schnelles Fail-Fast):
  // JSON-Validierung, Schema-Version, Prototype-Scrubbing & CSS-Token-Sanitizer
  // =========================================================================
  if (
    !extracted.manifestRaw ||
    typeof extracted.manifestRaw !== 'object' ||
    Array.isArray(extracted.manifestRaw)
  ) {
    findings.push({
      stage: 5,
      severity: 'error',
      code: 'MANIFEST_NOT_OBJECT',
      path: 'manifest.json',
      message: 'Stufe 5: manifest.json muss ein JSON-Objekt sein.',
    });
  }
  if (
    !extracted.contentRaw ||
    typeof extracted.contentRaw !== 'object' ||
    Array.isArray(extracted.contentRaw)
  ) {
    findings.push({
      stage: 5,
      severity: 'error',
      code: 'CONTENT_NOT_OBJECT',
      path: 'content.json',
      message: 'Stufe 5: content.json muss ein JSON-Objekt sein.',
    });
  }

  if (findings.length > 0) {
    return rejectNow();
  }

  const scrubbedManifest = scrubDangerousKeysDeep(
    extracted.manifestRaw
  ) as Record<string, unknown>;
  const scrubbedContent = scrubDangerousKeysDeep(
    extracted.contentRaw
  ) as Record<string, unknown>;

  const effectiveSchemaVersion =
    extracted.topLevelSchemaVersion ?? scrubbedManifest.schemaVersion;
  if (effectiveSchemaVersion !== WEBSITE_BUNDLE_SCHEMA_VERSION) {
    findings.push({
      stage: 5,
      severity: 'error',
      code: 'INVALID_SCHEMA_VERSION',
      path: 'manifest.json',
      message: `Stufe 5: Ungültige schemaVersion "${String(effectiveSchemaVersion ?? '')}". Erwartet wird exakt "${WEBSITE_BUNDLE_SCHEMA_VERSION}".`,
    });
  } else if (
    scrubbedManifest.schemaVersion !== undefined &&
    scrubbedManifest.schemaVersion !== WEBSITE_BUNDLE_SCHEMA_VERSION
  ) {
    findings.push({
      stage: 5,
      severity: 'error',
      code: 'INVALID_MANIFEST_SCHEMA_VERSION',
      path: 'manifest.json',
      message: `Stufe 5: manifest.schemaVersion "${String(scrubbedManifest.schemaVersion)}" weicht von "${WEBSITE_BUNDLE_SCHEMA_VERSION}" ab.`,
    });
  }

  // Normalize manifest.schemaVersion
  scrubbedManifest.schemaVersion = WEBSITE_BUNDLE_SCHEMA_VERSION;

  if (scrubbedManifest.themeTokens !== undefined) {
    scrubbedManifest.themeTokens = validateAndSanitizeThemeTokens(
      scrubbedManifest.themeTokens,
      findings
    );
  }

  if (findings.length > 0) {
    return rejectNow();
  }

  // =========================================================================
  // STUFE 4: Bild-Neucodierung (Polyglot- & EXIF-/GPS-Schutz via sharp -> WebP)
  // =========================================================================
  const sanitizedAssets: SanitizedWebsiteAsset[] = [];

  for (const rawAsset of extracted.assetsRaw) {
    if (RASTER_IMAGE_EXTENSIONS.has(rawAsset.ext)) {
      const reencoded = await reencodeImageToCleanWebp(
        rawAsset.buffer,
        rawAsset.originalName,
        limits.maxImageWidthPx,
        findings
      );
      if (!reencoded) continue;

      const sha256 = crypto.createHash('sha256').update(reencoded).digest('hex');
      const outputFilename = rawAsset.originalName.replace(
        /\.(png|jpe?g|webp)$/i,
        '.webp'
      );
      sanitizedAssets.push({
        originalName: rawAsset.originalName,
        outputFilename,
        mimeType: 'image/webp',
        buffer: reencoded,
        sha256,
        bytes: reencoded.length,
      });
    } else if (rawAsset.ext === '.woff2') {
      const sha256 = crypto
        .createHash('sha256')
        .update(rawAsset.buffer)
        .digest('hex');
      sanitizedAssets.push({
        originalName: rawAsset.originalName,
        outputFilename: rawAsset.originalName,
        mimeType: 'font/woff2',
        buffer: rawAsset.buffer,
        sha256,
        bytes: rawAsset.buffer.length,
      });
    }
  }

  if (findings.length > 0) {
    return rejectNow();
  }

  // =========================================================================
  // STUFE 6: Deterministischer kryptografischer SHA-256-Hash
  // =========================================================================
  const sanitizedSections: WebsiteRevisionSection[] = extracted.sectionsRaw.map(
    (s) => ({
      id: s.id,
      filename: s.filename,
      sectionType: s.sectionType,
      html: s.html,
    })
  );

  const cleanBundle: SanitizedWebsiteBundle = {
    schemaVersion: WEBSITE_BUNDLE_SCHEMA_VERSION,
    manifest: scrubbedManifest,
    content: scrubbedContent,
    stylesCss: String(extracted.stylesCssRaw),
    sections: sanitizedSections,
    assets: sanitizedAssets,
  };

  const sha256Hash = computeCanonicalBundleSha256(cleanBundle);

  const summaryFinding: UploadSecurityFinding = {
    stage: 6,
    severity: 'info',
    code: 'UPLOAD_GATE_PASSED',
    message: `Alle 6 Sicherheitsstufen bestanden (${sanitizedSections.length} Sektionen, ${sanitizedAssets.length} Assets, SHA-256: ${sha256Hash.slice(0, 16)}…).`,
  };

  return {
    ok: true,
    status: 'clean',
    inputType,
    sha256Hash,
    bundle: cleanBundle,
    findings: [summaryFinding, ...warnings],
    warnings,
  };
}

// ============================================================================
// DB & Storage Service Helpers (used by thin routes in server.ts)
// ============================================================================

async function findWebsiteRecordForSite(
  siteId: number,
  websiteRecordId: number
): Promise<typeof siteRecords.$inferSelect | null> {
  const [websitesCol] = await db
    .select()
    .from(siteCollections)
    .where(
      and(
        eq(siteCollections.siteId, siteId),
        eq(siteCollections.name, 'websites')
      )
    );
  if (!websitesCol) return null;

  const [record] = await db
    .select()
    .from(siteRecords)
    .where(
      and(
        eq(siteRecords.id, websiteRecordId),
        eq(siteRecords.siteId, siteId),
        eq(siteRecords.collectionId, websitesCol.id)
      )
    );
  return record ?? null;
}

export async function processWebsiteRevisionUpload(params: {
  siteId: number;
  websiteRecordId: number;
  userId: number;
  actorEmail: string;
  body: Record<string, unknown>;
}): Promise<
  | { kind: 'not_found'; error: string }
  | { kind: 'bad_request'; error: string }
  | {
      kind: 'rejected';
      scanId: number;
      findings: UploadSecurityFinding[];
    }
  | {
      kind: 'clean';
      revision: {
        id: number;
        siteId: number;
        websiteRecordId: number;
        version: number;
        status: string;
        sha256Hash: string;
        sectionCount: number;
        assetCount: number;
        createdByEmail: string | null;
        createdAt: Date;
      };
      sha256Hash: string;
      scanId: number;
      warnings: UploadSecurityFinding[];
      assets: WebsiteRevisionAsset[];
    }
> {
  const { siteId, websiteRecordId, userId, actorEmail, body } = params;

  const websiteRecord = await findWebsiteRecordForSite(siteId, websiteRecordId);
  if (!websiteRecord) {
    return {
      kind: 'not_found',
      error: 'Website-Datensatz in dieser Site (Collection "websites") nicht gefunden.',
    };
  }

  const rawInputType = String(body?.inputType ?? '').trim().toLowerCase();
  if (rawInputType !== 'json' && rawInputType !== 'zip') {
    return {
      kind: 'bad_request',
      error: 'inputType muss "json" oder "zip" sein.',
    };
  }

  const gateInput: WebsiteUploadInput =
    rawInputType === 'json'
      ? { inputType: 'json', bundle: body.bundle }
      : {
          inputType: 'zip',
          zipBase64: typeof body.zipBase64 === 'string' ? body.zipBase64 : '',
        };

  const result = await inspectAndSanitizeWebsiteUpload(gateInput);

  if (!result.ok) {
    // REJECTED: Store ONLY an audit entry in upload_security_scans — 0 bytes in website_revisions or storage!
    const [scanRow] = await db
      .insert(uploadSecurityScans)
      .values({
        siteId,
        websiteRecordId,
        revisionId: null,
        inputType: result.inputType,
        status: 'rejected',
        findingsJson: result.findings,
        sha256Hash: null,
        actorEmail,
      })
      .returning();

    return {
      kind: 'rejected',
      scanId: scanRow.id,
      findings: result.findings,
    };
  }

  // CLEAN: Persist re-encoded WebP assets privately via existing storageAdapter + site_assets
  const persistedAssets: WebsiteRevisionAsset[] = [];
  for (const asset of result.bundle.assets) {
    const safeFileName = asset.outputFilename
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .slice(0, 120);

    if (asset.mimeType === 'image/webp') {
      const stored = await storeValidatedImage({
        siteId,
        buffer: asset.buffer,
        mimeType: 'image/webp',
        isPublic: false,
      });
      const createdAsset = await createImageAssetForSite({
        siteId,
        uploadedByUserId: userId,
        fileName: safeFileName || 'asset.webp',
        mimeType: 'image/webp',
        sizeBytes: asset.bytes,
        dataBase64: stored.dataBase64,
        storageProvider: stored.provider,
        storageKey: stored.storageKey,
        externalUrl: null,
      });
      persistedAssets.push({
        originalName: asset.originalName,
        storageUrl: `/api/sites/${siteId}/assets/${createdAsset.id}`,
        sha256: asset.sha256,
        mimeType: asset.mimeType,
        bytes: asset.bytes,
      });
    } else {
      // .woff2 font stored privately in PostgreSQL site_assets
      const createdAsset = await createImageAssetForSite({
        siteId,
        uploadedByUserId: userId,
        fileName: safeFileName || 'font.woff2',
        mimeType: asset.mimeType,
        sizeBytes: asset.bytes,
        dataBase64: asset.buffer.toString('base64'),
        storageProvider: 'postgres',
        storageKey: null,
        externalUrl: null,
      });
      persistedAssets.push({
        originalName: asset.originalName,
        storageUrl: `/api/sites/${siteId}/assets/${createdAsset.id}`,
        sha256: asset.sha256,
        mimeType: asset.mimeType,
        bytes: asset.bytes,
      });
    }
  }

  // Atomic transaction: compute next strictly monotonic version, insert revision + clean scan, update website record
  const { createdRevision, createdScan } = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${siteId}::int, ${websiteRecordId}::int)`
    );

    const [maxRow] = await tx
      .select({
        maxVersion: sql<number>`COALESCE(MAX(${websiteRevisions.version}), 0)::int`,
      })
      .from(websiteRevisions)
      .where(
        and(
          eq(websiteRevisions.siteId, siteId),
          eq(websiteRevisions.websiteRecordId, websiteRecordId)
        )
      );

    const nextVersion = Number(maxRow?.maxVersion ?? 0) + 1;

    const [rev] = await tx
      .insert(websiteRevisions)
      .values({
        siteId,
        websiteRecordId,
        version: nextVersion,
        status: 'clean',
        sha256Hash: result.sha256Hash,
        manifestJson: result.bundle.manifest,
        contentJson: result.bundle.content,
        sectionsJson: result.bundle.sections,
        stylesCss: result.bundle.stylesCss,
        assetsJson: persistedAssets,
        storageBundlePath: null,
        createdByEmail: actorEmail,
      })
      .returning();

    const [scan] = await tx
      .insert(uploadSecurityScans)
      .values({
        siteId,
        websiteRecordId,
        revisionId: rev.id,
        inputType: result.inputType,
        status: 'clean',
        findingsJson: result.findings,
        sha256Hash: result.sha256Hash,
        actorEmail,
      })
      .returning();

    const [latestRecord] = await tx
      .select()
      .from(siteRecords)
      .where(
        and(
          eq(siteRecords.id, websiteRecordId),
          eq(siteRecords.siteId, siteId)
        )
      );

    if (latestRecord) {
      const updatedData: Record<string, unknown> = {
        ...(latestRecord.dataJson ?? {}),
        aktuelle_revision: nextVersion,
        security_scan_status: 'clean',
        revision_sha256: result.sha256Hash,
      };
      await tx
        .update(siteRecords)
        .set({
          dataJson: updatedData,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(siteRecords.id, websiteRecordId),
            eq(siteRecords.siteId, siteId)
          )
        );
    }

    return { createdRevision: rev, createdScan: scan };
  });

  return {
    kind: 'clean',
    revision: {
      id: createdRevision.id,
      siteId: createdRevision.siteId,
      websiteRecordId: createdRevision.websiteRecordId,
      version: createdRevision.version,
      status: createdRevision.status,
      sha256Hash: createdRevision.sha256Hash,
      sectionCount: createdRevision.sectionsJson.length,
      assetCount: createdRevision.assetsJson.length,
      createdByEmail: createdRevision.createdByEmail,
      createdAt: createdRevision.createdAt,
    },
    sha256Hash: createdRevision.sha256Hash,
    scanId: createdScan.id,
    warnings: result.warnings,
    assets: persistedAssets,
  };
}

export async function listWebsiteRevisionsForRecord(
  siteId: number,
  websiteRecordId: number
) {
  const websiteRecord = await findWebsiteRecordForSite(siteId, websiteRecordId);
  if (!websiteRecord) return null;

  const rows = await db
    .select({
      id: websiteRevisions.id,
      version: websiteRevisions.version,
      status: websiteRevisions.status,
      sha256Hash: websiteRevisions.sha256Hash,
      createdByEmail: websiteRevisions.createdByEmail,
      createdAt: websiteRevisions.createdAt,
      sectionsJson: websiteRevisions.sectionsJson,
      assetsJson: websiteRevisions.assetsJson,
    })
    .from(websiteRevisions)
    .where(
      and(
        eq(websiteRevisions.siteId, siteId),
        eq(websiteRevisions.websiteRecordId, websiteRecordId)
      )
    )
    .orderBy(desc(websiteRevisions.version));

  return rows.map((r) => ({
    id: r.id,
    version: r.version,
    status: r.status,
    sha256Hash: r.sha256Hash,
    createdByEmail: r.createdByEmail,
    createdAt: r.createdAt,
    sectionCount: Array.isArray(r.sectionsJson) ? r.sectionsJson.length : 0,
    assetCount: Array.isArray(r.assetsJson) ? r.assetsJson.length : 0,
  }));
}

export async function pullWebsiteRevisionBundle(
  siteId: number,
  websiteRecordId: number,
  revisionId: number
) {
  const websiteRecord = await findWebsiteRecordForSite(siteId, websiteRecordId);
  if (!websiteRecord) return null;

  const [rev] = await db
    .select()
    .from(websiteRevisions)
    .where(
      and(
        eq(websiteRevisions.id, revisionId),
        eq(websiteRevisions.siteId, siteId),
        eq(websiteRevisions.websiteRecordId, websiteRecordId)
      )
    );
  if (!rev) return null;

  return {
    schemaVersion: WEBSITE_BUNDLE_SCHEMA_VERSION,
    revision: {
      id: rev.id,
      siteId: rev.siteId,
      websiteRecordId: rev.websiteRecordId,
      version: rev.version,
      status: rev.status,
      sha256Hash: rev.sha256Hash,
      createdByEmail: rev.createdByEmail,
      createdAt: rev.createdAt,
    },
    manifest: rev.manifestJson,
    content: rev.contentJson,
    stylesCss: rev.stylesCss,
    sections: rev.sectionsJson,
    assets: rev.assetsJson,
  };
}

export async function listUploadSecurityScansForSite(
  siteId: number,
  limit = 50
) {
  const safeLimit = Math.min(50, Math.max(1, Math.floor(limit)));
  return db
    .select({
      id: uploadSecurityScans.id,
      siteId: uploadSecurityScans.siteId,
      websiteRecordId: uploadSecurityScans.websiteRecordId,
      revisionId: uploadSecurityScans.revisionId,
      inputType: uploadSecurityScans.inputType,
      status: uploadSecurityScans.status,
      findingsJson: uploadSecurityScans.findingsJson,
      sha256Hash: uploadSecurityScans.sha256Hash,
      actorEmail: uploadSecurityScans.actorEmail,
      scannedAt: uploadSecurityScans.scannedAt,
    })
    .from(uploadSecurityScans)
    .where(eq(uploadSecurityScans.siteId, siteId))
    .orderBy(desc(uploadSecurityScans.scannedAt), desc(uploadSecurityScans.id))
    .limit(safeLimit);
}
