// The secrets scanner for the scan funnel (hackme.si, decision 026).
//
// Two entry points, so the funnel can run one without the other:
//   scanClientCode  — the page, its same-apex scripts and their source maps (inline, or public at a
//                     URL the script or its `SourceMap` header names). Passive: it
//                     reads only what a browser loading the page would read.
//   probeLeakPaths  — one GET for each path on a fixed list (`/.env`, `/.git/config`, ...).
// Every request goes through `scopedGet`, so every URL and redirect hop passes the scope guard.
//
// Evidence never holds a secret: rule id, URL, a SHA-256 fingerprint and the last four characters.
// For an exposed `.env` file it holds the key names, never the values.

import { fingerprint, type EvidenceValue } from "../detectors/finding.js";
import { reportUrl, resolveLimits, scannableUrl, scopedGet, type ScopedFetchOptions } from "./fetch.js";

export type ScanSeverity = "critical" | "high" | "medium" | "low" | "info";

const RANK: Record<ScanSeverity, number> = { critical: 5, high: 4, medium: 3, low: 2, info: 1 };

// One row for `supahound.scan_findings`, without the ids the repository adds.
export interface ScanFindingInput {
  severity: ScanSeverity;
  type: string;
  endpoint: string;
  evidence: Record<string, EvidenceValue | string[]>;
  fix: string;
  supahoundMonitor: string | null;
}

export type SecretSource = "page" | "script" | "source-map" | "leak-path";

interface Accepted {
  severity?: ScanSeverity;
  extra?: Record<string, EvidenceValue>;
}

export interface SecretRule {
  id: string;
  name: string;
  severity: ScanSeverity;
  // Must be global. When `secretGroup` is set, that group is the secret; otherwise the whole match.
  pattern: RegExp;
  secretGroup?: number;
  fix: string;
  monitor?: string;
  // A second check on the secret. Return null to reject the match.
  accept?: (secret: string) => Accepted | null;
}

const ROTATE =
  "Revoke and rotate this credential at its provider, then remove it from the files the site serves. " +
  "Keep it in a server-side environment variable.";

// The payload of a JWT, or null when the token does not decode to a JSON object.
export function jwtPayload(token: string): Record<string, unknown> | null {
  const part = token.split(".")[1];
  if (part === undefined) return null;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const value: unknown = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// A random key body has digits and letters of both cases. An identifier or a word does not. Used by
// rules whose prefix is short enough to appear in minified code (`re_`).
function looksRandom(body: string): boolean {
  return /[0-9]/.test(body) && /[A-Z]/.test(body) && /[a-z]/.test(body);
}

// Rules are prefix-anchored, so a random string does not match. Each has a near-miss test.
// Rules marked "gitleaks" are ported from gitleaks' default config (MIT License, Copyright (c) 2019
// Zachary Rice; https://github.com/gitleaks/gitleaks/blob/master/config/gitleaks.toml), with word
// boundaries added where gitleaks had none. The others follow the provider's published format.
export const SECRET_RULES: SecretRule[] = [
  {
    id: "supabase-service-role-key",
    name: "Supabase service_role key",
    severity: "critical",
    pattern: /\beyJ[A-Za-z0-9_-]{8,1024}\.eyJ[A-Za-z0-9_-]{8,4096}\.[A-Za-z0-9_-]{16,1024}/g,
    // A JWT is a finding only when it is a service_role key. An anon key belongs in client code.
    accept: (token) => {
      const payload = jwtPayload(token);
      if (payload?.role !== "service_role") return null;
      const ref = typeof payload.ref === "string" && /^[a-z0-9]{20}$/.test(payload.ref) ? payload.ref : null;
      return { extra: { projectRef: ref } };
    },
    fix:
      "Rotate the service_role key now (Supabase dashboard, Project Settings, API keys), then remove it from client code. " +
      "The key bypasses every RLS policy. Client code uses the anon or publishable key only.",
    monitor: "service_role_misuse",
  },
  {
    id: "supabase-secret-key",
    name: "Supabase secret API key",
    severity: "critical",
    pattern: /\bsb_secret_[A-Za-z0-9_-]{20,}/g,
    fix:
      "Delete this secret key in the Supabase dashboard (Project Settings, API keys) and create a new one. " +
      "Client code uses an sb_publishable_ key.",
    monitor: "service_role_misuse",
  },
  {
    id: "supabase-access-token",
    name: "Supabase personal access token",
    severity: "critical",
    // Classic and OAuth tokens are 40 hex. A scoped token starts with `sbp_fc` (Supabase docs,
    // "Personal access tokens"); its length is not published, so its body only has a floor.
    pattern: /\bsbp_(?:oauth_[a-f0-9]{40}|fc[A-Za-z0-9]{32,}|[a-f0-9]{40})\b/g,
    fix: "Revoke this token in your Supabase account settings. It reaches the Management API of every project the account can open.",
  },
  {
    id: "supabase-oauth-client-secret",
    name: "Supabase OAuth app client secret",
    severity: "high",
    // The same regex as the rule of the same id in the repo's .gitleaks.toml.
    pattern: /\bsba_[a-f0-9]{40}\b/g,
    fix:
      "Regenerate this OAuth app's client secret in the Supabase dashboard (Organization settings, OAuth Apps). " +
      "With it, anyone can pose as your app when exchanging authorization codes.",
  },
  {
    id: "postgres-url-with-password",
    name: "Postgres connection string with a password",
    severity: "critical",
    pattern: /\bpostgres(?:ql)?:\/\/[^:@/\s'"`]+:([^@/\s'"`]{6,})@[^\s'"`]+/g,
    secretGroup: 1,
    accept: (password) => (/^(?:postgres|password|secret|test|pass|changeme|\[YOUR-PASSWORD\])$/i.test(password) ? null : {}),
    fix: "Reset the database password, then remove the connection string from the files the site serves.",
  },
  {
    id: "private-key",
    name: "Private key",
    severity: "critical",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----[\s\S]{32,8000}?-----END (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/g,
    fix: "Treat the key as compromised: revoke it, issue a new one, and keep it out of the files the site serves.",
  },
  {
    id: "stripe-secret-key",
    name: "Stripe live secret key",
    severity: "critical",
    pattern: /\bsk_live_[A-Za-z0-9]{20,}/g,
    fix: "Roll this key in the Stripe Dashboard (Developers, API keys). Client code uses only the publishable key (pk_live_).",
  },
  {
    id: "stripe-restricted-key",
    name: "Stripe live restricted key",
    severity: "high",
    pattern: /\brk_live_[A-Za-z0-9]{20,}/g,
    fix: "Roll this restricted key in the Stripe Dashboard (Developers, API keys).",
  },
  {
    id: "stripe-test-secret-key",
    name: "Stripe test secret key",
    severity: "low",
    pattern: /\bsk_test_[A-Za-z0-9]{20,}/g,
    fix: "Roll this test key in the Stripe Dashboard. It moves no real money, but it reads and writes your test data.",
  },
  {
    id: "stripe-webhook-secret",
    name: "Stripe webhook signing secret",
    severity: "high",
    pattern: /\bwhsec_[A-Za-z0-9+/=]{24,}/g,
    fix: "Roll the signing secret for this webhook endpoint in the Stripe Dashboard. Anyone with it can forge webhook events.",
  },
  {
    id: "openai-api-key",
    name: "OpenAI API key",
    severity: "high",
    pattern: /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}|[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})/g,
    fix: ROTATE,
  },
  {
    id: "anthropic-api-key",
    name: "Anthropic API key",
    severity: "high",
    pattern: /\bsk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{80,}/g,
    fix: ROTATE,
  },
  {
    id: "openrouter-api-key",
    name: "OpenRouter API key",
    severity: "high",
    // OpenRouter's secret-format docs: `sk-or-v1-` and 64 lowercase hex.
    pattern: /\bsk-or-v1-[a-f0-9]{64}\b/g,
    fix: ROTATE,
  },
  {
    id: "groq-api-key",
    name: "Groq API key",
    severity: "high",
    // `gsk_` and 52 alphanumerics; the floor of 48 allows for a small format change.
    pattern: /\bgsk_[A-Za-z0-9]{48,}\b/g,
    fix: ROTATE,
  },
  {
    id: "xai-api-key",
    name: "xAI API key",
    severity: "high",
    // `xai-` and 80 alphanumerics; the floor of 70 allows for a small format change.
    pattern: /\bxai-[A-Za-z0-9]{70,}\b/g,
    fix: ROTATE,
  },
  {
    id: "resend-api-key",
    name: "Resend API key",
    severity: "high",
    // `re_`, an 8-character id, `_`, a 24-character secret. The prefix is short, so the body must look random.
    pattern: /\bre_[A-Za-z0-9]{8}_[A-Za-z0-9]{24}\b/g,
    accept: (key) => (looksRandom(key.slice(3)) ? {} : null),
    fix: ROTATE,
  },
  {
    id: "google-api-key",
    name: "Google API key",
    // Firebase and Maps keys are meant for client code, so a key alone is not a leak. It matters when
    // the key is unrestricted or can call a paid API such as Gemini, which a passive scan cannot tell.
    severity: "low",
    // gitleaks `gcp-api-key`.
    pattern: /\bAIza[\w-]{35}(?![\w-])/g,
    fix:
      "Google API keys in client code are normal for Firebase and Maps, but only when restricted. In Google Cloud console " +
      "(APIs & Services, Credentials), restrict this key to your sites and to the APIs the page needs. If it can call the " +
      "Generative Language (Gemini) API or another paid API, rotate it.",
  },
  {
    id: "twilio-api-key",
    name: "Twilio API key",
    severity: "high",
    // gitleaks `twilio-api-key` (`SK` and 32 hex), with word boundaries and a digit-and-letter check.
    pattern: /\bSK[0-9a-fA-F]{32}\b/g,
    accept: (key) => (/[0-9]/.test(key.slice(2)) && /[a-fA-F]/.test(key.slice(2)) ? {} : null),
    fix: "Delete this API key in the Twilio Console (Account, API keys) and create a new one. Its secret is probably exposed with it.",
  },
  {
    id: "mailgun-api-key",
    name: "Mailgun API or signing key",
    severity: "high",
    // gitleaks `mailgun-private-api-token` and `mailgun-signing-key`: the key must follow a name that
    // says mailgun, since `key-` and 32 hex alone is common in minified code.
    pattern: /mailgun[\w.-]{0,20}["'`]?\s{0,3}(?:=|:|=>|,)\s{0,3}["'`]?(key-[a-f0-9]{32}|[a-f0-9]{32}-[a-f0-9]{8}-[a-f0-9]{8})\b/gi,
    secretGroup: 1,
    fix: "Rotate this key in the Mailgun dashboard (API Security, or Webhooks for a signing key).",
  },
  {
    id: "cloudflare-api-token",
    name: "Cloudflare API token or key",
    severity: "high",
    // Cloudflare's scannable formats ("Token formats" docs): `cfk_` (global key), `cfut_` (user token),
    // `cfat_` (account token), `cfast_` (Access service token secret), then 40 characters and a CRC32
    // checksum. Older unprefixed tokens have no distinct shape and are not matched.
    pattern: /\bcf(?:k|ut|at|ast)_[A-Za-z0-9]{46,48}\b/g,
    fix: "Roll or delete this token in the Cloudflare dashboard (My Profile or Manage Account, API Tokens).",
  },
  {
    id: "vercel-ai-gateway-key",
    name: "Vercel AI Gateway key",
    severity: "high",
    pattern: /\bvck_[A-Za-z0-9]{40,}/g,
    fix: ROTATE,
  },
  {
    id: "aws-access-key-id",
    name: "AWS access key ID",
    severity: "high",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    fix: "Deactivate this access key in AWS IAM and create a new one. Its secret key is probably exposed with it.",
  },
  {
    id: "github-token",
    name: "GitHub token",
    severity: "high",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{80,})\b/g,
    fix: "Revoke this token in GitHub (Settings, Developer settings).",
  },
  {
    id: "slack-token",
    name: "Slack token",
    severity: "high",
    pattern: /\bxox[abposr]-[A-Za-z0-9-]{20,}/g,
    fix: ROTATE,
  },
  {
    id: "sendgrid-api-key",
    name: "SendGrid API key",
    severity: "high",
    pattern: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g,
    fix: ROTATE,
  },
];

// Documentation placeholders and obvious fakes. A real key is random; these are not.
export function looksLikePlaceholder(secret: string): boolean {
  if (/x{5,}|\*{4,}|REPLACE|your[_-]|example|placeholder|dummy|changeme|<[^>]+>/i.test(secret)) return true;
  // The tail skips the fixed prefix (`sk_live_`); a random tail of 16 has far more than 6 symbols.
  return secret.length >= 24 && new Set(secret.slice(-16)).size < 6;
}

export interface SecretMatch {
  rule: SecretRule;
  severity: ScanSeverity;
  fingerprint: string;
  last4: string;
  offset: number;
  extra: Record<string, EvidenceValue>;
}

// Every rule match in one text. Pure: it never logs and never returns the secret itself.
export function matchSecrets(text: string, rules: SecretRule[] = SECRET_RULES): SecretMatch[] {
  const out: SecretMatch[] = [];
  for (const rule of rules) {
    for (const m of text.matchAll(rule.pattern)) {
      const secret = rule.secretGroup === undefined ? m[0] : m[rule.secretGroup];
      if (secret === undefined || looksLikePlaceholder(secret)) continue;
      const accepted = rule.accept ? rule.accept(secret) : {};
      if (accepted === null) continue;
      out.push({
        rule,
        severity: accepted.severity ?? rule.severity,
        fingerprint: fingerprint(secret),
        last4: secret.replace(/-----END [A-Z ]*-----$/, "").trimEnd().slice(-4),
        offset: m.index ?? 0,
        extra: accepted.extra ?? {},
      });
    }
  }
  return out;
}

// Collects findings across many files. The same secret in ten chunks is one finding.
class FindingSet {
  private readonly byKey = new Map<string, ScanFindingInput>();

  addSecrets(matches: SecretMatch[], url: string, source: SecretSource): void {
    for (const m of matches) {
      const key = `secret:${m.rule.id}:${m.fingerprint}`;
      const seen = this.byKey.get(key);
      if (seen) {
        seen.evidence.occurrences = (seen.evidence.occurrences as number) + 1;
        continue;
      }
      this.byKey.set(key, {
        severity: m.severity,
        type: `exposed-secret:${m.rule.id}`,
        endpoint: reportUrl(url),
        evidence: {
          rule: m.rule.id,
          name: m.rule.name,
          source,
          fingerprint: m.fingerprint,
          last4: m.last4,
          offset: m.offset,
          occurrences: 1,
          ...m.extra,
        },
        fix: m.rule.fix,
        supahoundMonitor: m.rule.monitor ?? null,
      });
    }
  }

  addFile(finding: ScanFindingInput): void {
    this.byKey.set(`file:${finding.endpoint}`, finding);
  }

  list(): ScanFindingInput[] {
    return [...this.byKey.values()].sort((a, b) => RANK[b.severity] - RANK[a.severity]);
  }
}

export interface SkippedUrl {
  url: string;
  reason: "third-party" | "limit" | "out-of-scope" | "bad-url" | "too-many-redirects" | "private-address";
}

export interface ScanError {
  url: string;
  reason: string;
}

export interface SecretsScanResult {
  findings: ScanFindingInput[];
  fetched: string[];
  skipped: SkippedUrl[];
  errors: ScanError[];
}

// ---- Client code ------------------------------------------------------------------------------

// Every repeat is bounded: these run over up to 5 MB of a stranger's page.
const SCRIPT_SRC = /<script\b[^>]{0,2048}?\bsrc\s{0,16}=\s{0,16}(?:"([^"]{1,2048})"|'([^']{1,2048})'|([^\s"'>]{1,2048}))/gi;
const LINK_TAG = /<link\b[^>]{0,4096}>/gi;
const ATTR = (name: string) => new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
// Script paths an app's own code names: absolute or relative `.js` paths, and Next.js chunk paths.
const SCRIPT_REF = /["'`]((?:\.{1,2}\/|\/)[A-Za-z0-9_\-./~%@]{1,512}?\.m?js|static\/chunks\/[A-Za-z0-9_\-./~%@]{1,512}?\.js)["'`]/g;
const SOURCE_MAP = /[#@]\s*sourceMappingURL=([^\s'"*]+)\s*(?:\*\/)?\s*$/;

function attr(tag: string, name: string): string | null {
  const m = ATTR(name).exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
}

// Script URLs a page loads: <script src>, and <link> tags that preload a script.
export function scriptUrlsInHtml(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(SCRIPT_SRC)) {
    const src = m[1] ?? m[2] ?? m[3];
    if (src) out.push(src);
  }
  for (const m of html.matchAll(LINK_TAG)) {
    const rel = (attr(m[0], "rel") ?? "").toLowerCase();
    const as = (attr(m[0], "as") ?? "").toLowerCase();
    const href = attr(m[0], "href");
    if (href && (rel.includes("modulepreload") || (rel.includes("preload") && as === "script"))) out.push(href);
  }
  return out;
}

// Script paths named inside a page or script, resolved against the file that names them.
export function scriptRefsInCode(code: string, fileUrl: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(SCRIPT_REF)) {
    const ref = m[1]!;
    try {
      out.push(ref.startsWith("static/chunks/") ? new URL(`/_next/${ref}`, fileUrl).toString() : new URL(ref, fileUrl).toString());
    } catch {
      // Not a URL: skip.
    }
  }
  return out;
}

export function sourceMapUrl(code: string, fileUrl: string): string | null {
  const m = SOURCE_MAP.exec(code.slice(-2000));
  if (!m || m[1]!.startsWith("data:")) return null;
  try {
    return new URL(m[1]!, fileUrl).toString();
  } catch {
    return null;
  }
}

// The text of an inline source map (`sourceMappingURL=data:application/json;base64,...`), or null.
// The map is as large as the code, so it is found by its last occurrence, not in the file's tail. A
// map cut off by the byte cap still decodes up to the cut.
const INLINE_MAP = /^data:application\/json(?:;[\w-]+=[\w-]+)*;base64,([A-Za-z0-9+/_-]*)/;

export function inlineSourceMap(code: string): string | null {
  const at = code.lastIndexOf("sourceMappingURL=data:");
  if (at < 3 || !/[#@]\s*$/.test(code.slice(Math.max(0, at - 4), at))) return null;
  const m = INLINE_MAP.exec(code.slice(at + "sourceMappingURL=".length));
  if (!m || m[1]!.length < 4) return null;
  const b64 = m[1]!.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const bytes = Uint8Array.from(atob(b64.slice(0, b64.length - (b64.length % 4))), (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function isHtml(contentType: string, text: string): boolean {
  return contentType.includes("text/html") || /^\s*<(?:!doctype|html|head|body)\b/i.test(text);
}

export interface ClientCodeOptions extends ScopedFetchOptions {
  // Called with the text of every file the scan matched (page, scripts, source maps). The anon-key
  // exposure check (supabaseExposure.ts) reads the project URL and anon key from it, in memory.
  onText?: (text: string) => void;
}

// Reads the page at `targetUrl`, every same-apex script it loads or names, and each script's public
// source map, and matches every file against the rules. A script on another host is skipped, not
// fetched. Throws only when `targetUrl` itself is outside the verified apex.
export async function scanClientCode(targetUrl: string, verifiedApex: string, opts: ClientCodeOptions = {}): Promise<SecretsScanResult> {
  const onText = opts.onText ?? (() => undefined);
  const start = scannableUrl(targetUrl, verifiedApex);
  if (start === null || start === "out-of-scope") {
    throw new Error(`${reportUrl(targetUrl) || "the target"} is not a scannable URL inside ${verifiedApex}`);
  }
  const limits = resolveLimits(opts.limits);
  const findings = new FindingSet();
  const result: Omit<SecretsScanResult, "findings"> = { fetched: [], skipped: [], errors: [] };

  const page = await scopedGet(start.toString(), verifiedApex, opts);
  if (page.kind !== "ok") {
    if (page.kind === "failed") result.errors.push({ url: page.url, reason: page.reason });
    else result.skipped.push({ url: page.url, reason: page.reason });
    return { findings: [], ...result };
  }
  result.fetched.push(reportUrl(page.url));
  findings.addSecrets(matchSecrets(page.text), page.url, "page");
  onText(page.text);

  // Breadth first: the page's own scripts before the chunks they name.
  const queue: { url: string; source: "script" | "source-map" }[] = [];
  const seen = new Set<string>([reportUrl(page.url)]);
  const enqueue = (raw: string, source: "script" | "source-map", base: string) => {
    const u = scannableUrl(raw, verifiedApex, base);
    if (u === null) return;
    const key = reportUrl(u === "out-of-scope" ? new URL(raw, base).toString() : u.toString());
    if (seen.has(key)) return;
    seen.add(key);
    if (u === "out-of-scope") result.skipped.push({ url: key, reason: "third-party" });
    else queue.push({ url: u.toString(), source });
  };
  for (const src of scriptUrlsInHtml(page.text)) enqueue(src, "script", page.url);
  for (const ref of scriptRefsInCode(page.text, page.url)) enqueue(ref, "script", page.url);

  let budget = limits.maxScripts;
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (budget <= 0) {
      result.skipped.push({ url: reportUrl(next.url), reason: "limit" });
      continue;
    }
    budget--;
    const doc = await scopedGet(next.url, verifiedApex, opts);
    if (doc.kind === "failed") {
      result.errors.push({ url: doc.url, reason: doc.reason });
      continue;
    }
    if (doc.kind === "refused") {
      result.skipped.push({ url: doc.url, reason: doc.reason });
      continue;
    }
    if (doc.status !== 200 || isHtml(doc.contentType, doc.text)) continue; // A 404 page or SPA shell.
    result.fetched.push(reportUrl(doc.url));
    findings.addSecrets(matchSecrets(doc.text), doc.url, next.source);
    onText(doc.text);
    if (next.source === "script") {
      // A source map can be inline (base64 in the script), named in a trailing comment, or named in
      // a `SourceMap` / `X-SourceMap` response header. A named map is fetched like any other URL.
      const inline = inlineSourceMap(doc.text);
      if (inline !== null) {
        findings.addSecrets(matchSecrets(inline), doc.url, "source-map");
        onText(inline);
      }
      if (doc.sourceMap) enqueue(doc.sourceMap, "source-map", doc.url);
      const map = sourceMapUrl(doc.text, doc.url);
      if (map) enqueue(map, "source-map", doc.url);
      for (const ref of scriptRefsInCode(doc.text, doc.url)) enqueue(ref, "script", doc.url);
    }
  }

  return { findings: findings.list(), ...result };
}

// ---- Leak paths -------------------------------------------------------------------------------

type LeakKind = "env" | "npmrc" | "git-config" | "git-head" | "aws-credentials";

// The fixed list (decision 026). One GET each; no guessing, no recursion, no `.git/objects`.
export const LEAK_PATHS: readonly { path: string; kind: LeakKind }[] = [
  { path: "/.env", kind: "env" },
  { path: "/.env.local", kind: "env" },
  { path: "/.env.production", kind: "env" },
  { path: "/.env.production.local", kind: "env" },
  { path: "/.env.development", kind: "env" },
  { path: "/.npmrc", kind: "npmrc" },
  { path: "/.git/config", kind: "git-config" },
  { path: "/.git/HEAD", kind: "git-head" },
  { path: "/.aws/credentials", kind: "aws-credentials" },
];

const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]{0,63})\s*=/;
// An npmrc key, optionally scoped to a registry (`//registry.npmjs.org/:_authToken`) or a package
// scope (`@acme:registry`). Only the last segment is kept, and only when it is a plain identifier.
const NPMRC_LINE = /^\s*(?:\/\/[^\s=]+:|@[a-z0-9._-]+:)?([A-Za-z_][A-Za-z0-9_-]{0,63})\s*=/;
const NPMRC_KNOWN_KEY = /^(?:registry|_authToken|_auth|_password|always-auth)$/;

function meaningfulLines(text: string): string[] {
  return text.split(/\r?\n/).filter((l) => l.trim() !== "" && !/^\s*[#;]/.test(l));
}

// The key names of a KEY=VALUE file, or null when fewer than four in five lines are KEY=VALUE.
// Values are dropped; a name is a plain identifier, so free text never reaches evidence.
export function keyValueNames(text: string, line: RegExp): string[] | null {
  const lines = meaningfulLines(text);
  if (lines.length === 0) return null;
  const names: string[] = [];
  for (const l of lines) {
    const m = line.exec(l);
    if (m) names.push(m[1]!);
  }
  return names.length > 0 && names.length * 5 >= lines.length * 4 ? names : null;
}

interface LeakShape {
  severity: ScanSeverity;
  evidence: Record<string, EvidenceValue | string[]>;
  fix: string;
}

const BLOCK_DOTFILES = "Block every path that starts with a dot at your host or CDN, and remove the file from the deployed build.";

// Whether a response body has the real shape of the file at that path. An SPA serves its HTML shell
// with status 200 for any path; that shell never passes.
export function leakShape(kind: LeakKind, text: string): LeakShape | null {
  switch (kind) {
    case "env":
    case "npmrc": {
      const keys = keyValueNames(text, kind === "env" ? ENV_LINE : NPMRC_LINE);
      if (!keys) return null;
      if (kind === "npmrc" && !keys.some((k) => NPMRC_KNOWN_KEY.test(k))) return null;
      return {
        severity: "high",
        evidence: { keyCount: keys.length, keyNames: [...new Set(keys)].slice(0, 50) },
        fix: `Anyone can download this file. Rotate every credential it holds. ${BLOCK_DOTFILES}`,
      };
    }
    case "git-config":
      if (!/^\s*\[core\]/m.test(text) || !/repositoryformatversion/.test(text)) return null;
      return {
        severity: "high",
        evidence: { hasRemote: /^\s*\[remote /m.test(text) },
        fix: `The .git directory is public, so your source code and its history can be downloaded. ${BLOCK_DOTFILES}`,
      };
    case "git-head":
      if (!/^(?:ref: refs\/[^\s]+|[0-9a-f]{40})\s*$/.test(text.trim())) return null;
      return {
        severity: "high",
        evidence: {},
        fix: `The .git directory is public, so your source code and its history can be downloaded. ${BLOCK_DOTFILES}`,
      };
    case "aws-credentials":
      if (!/^\s*\[[^\]\n]+\]/m.test(text) || !/aws_access_key_id\s*=/i.test(text)) return null;
      return {
        severity: "critical",
        evidence: { profiles: (text.match(/^\s*\[[^\]\n]+\]/gm) ?? []).length },
        fix: `Deactivate every access key in this file in AWS IAM. ${BLOCK_DOTFILES}`,
      };
  }
}

// One GET for each path on the fixed list, at the target's origin. A response is a finding only
// when it is a 200 at the same path (not a redirect elsewhere), is not HTML, and has the file's
// shape. Secrets inside the file are reported as their own findings.
export async function probeLeakPaths(targetUrl: string, verifiedApex: string, opts: ScopedFetchOptions = {}): Promise<SecretsScanResult> {
  const start = scannableUrl(targetUrl, verifiedApex);
  if (start === null || start === "out-of-scope") {
    throw new Error(`${reportUrl(targetUrl) || "the target"} is not a scannable URL inside ${verifiedApex}`);
  }
  const findings = new FindingSet();
  const result: Omit<SecretsScanResult, "findings"> = { fetched: [], skipped: [], errors: [] };

  for (const { path, kind } of LEAK_PATHS) {
    const url = new URL(path, start.origin).toString();
    const doc = await scopedGet(url, verifiedApex, opts);
    if (doc.kind === "failed") {
      result.errors.push({ url: doc.url, reason: doc.reason });
      continue;
    }
    if (doc.kind === "refused") {
      result.skipped.push({ url: doc.url, reason: doc.reason });
      continue;
    }
    result.fetched.push(reportUrl(url));
    if (doc.status !== 200 || new URL(doc.url).pathname !== path || isHtml(doc.contentType, doc.text)) continue;
    // A secret is a finding even when the file's shape is unusual; the file finding needs the shape.
    findings.addSecrets(matchSecrets(doc.text), url, "leak-path");
    const shape = leakShape(kind, doc.text);
    if (!shape) continue;
    findings.addFile({
      severity: shape.severity,
      type: `exposed-file:${kind}`,
      endpoint: reportUrl(url),
      evidence: { path, ...shape.evidence },
      fix: shape.fix,
      supahoundMonitor: null,
    });
  }

  return { findings: findings.list(), ...result };
}
