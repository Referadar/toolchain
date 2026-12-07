#!/usr/bin/env tsx
/**
 * Verify one public URL against one target domain.
 *
 * Read-only: issues exactly one GET, sends no credentials and follows redirects.
 * robots.txt is NOT fetched in v0.1 — operators are responsible for respecting
 * robots.txt, site terms and rate limits. Run this only against URLs you are
 * allowed to fetch, and keep the interval polite when verifying many pages.
 *
 * Usage:
 *   tsx src/cli/verify-url.ts --url https://example.com/tools --domain example.com
 *   tsx src/cli/verify-url.ts --url https://example.com --timeout-ms 5000
 */
import {
  extractAnchors,
  findAnchorsToDomain,
  hasListingPathSegment,
  looksLikeListingUrl,
  normalizeDomain,
  parseIndexability,
  pickListingObservation,
  registrableDomain,
} from "../core/index";

const USER_AGENT = "ReferradarToolchain/0.1 (+https://referradar.app/bot)";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_BODY_CHARACTERS = 2_000_000;

const USAGE = [
  "Usage: tsx src/cli/verify-url.ts --url <url> --domain <domain> [--timeout-ms <ms>]",
  "",
  "  --url <url>          Page to fetch and inspect (http or https).",
  "  --domain <domain>    Target site to look for (required; the product being checked).",
  "  --timeout-ms <ms>    Abort the request after N ms (default 10000, max 60000).",
  "",
  "Prints one JSON object. Exit codes: 0 observed, 1 fetch/HTTP failure, 2 usage error.",
].join("\n");

const ALLOWED_FLAGS = new Set(["--url", "--domain", "--timeout-ms"]);

function dieUsage(message: string): never {
  console.error(`error: ${message}\n\n${USAGE}`);
  process.exit(2);
}

const parseFlags = (argv: readonly string[]): Map<string, string> => {
  const flags = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) dieUsage(`unexpected argument: ${argument}`);
    const equals = argument.indexOf("=");
    const flag = equals >= 0 ? argument.slice(0, equals) : argument;
    const inline = equals >= 0 ? argument.slice(equals + 1) : undefined;
    if (!ALLOWED_FLAGS.has(flag)) dieUsage(`unknown flag: ${flag}`);
    if (flags.has(flag)) dieUsage(`duplicate flag: ${flag}`);
    if (inline !== undefined) {
      if (!inline) dieUsage(`missing value for ${flag}`);
      flags.set(flag, inline);
      continue;
    }
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) dieUsage(`missing value for ${flag}`);
    flags.set(flag, next);
    index += 1;
  }
  return flags;
};

const toAbsoluteUrl = (value: string): URL | null => {
  const candidate = value.trim().includes("://") ? value.trim() : `https://${value.trim()}`;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
};

function failJson(payload: Record<string, unknown>, exitCode: number): never {
  console.log(JSON.stringify(payload, null, 2));
  process.exit(exitCode);
}

/** Node 的 fetch 把 DNS/TLS 细节放在 `cause` 里，拼进来才能解释 "fetch failed"。 */
function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause;
  if (cause instanceof Error) return `${error.message}: ${cause.message}`;
  return error.message;
}

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const flags = parseFlags(argv);
const rawUrl = flags.get("--url");
if (!rawUrl) dieUsage("--url is required");
const startUrl = toAbsoluteUrl(rawUrl);
if (!startUrl) dieUsage(`--url is not a valid http(s) URL: ${rawUrl}`);

const rawDomain = flags.get("--domain");
if (!rawDomain) dieUsage("--domain is required (the product site to look for)");
const targetDomain = normalizeDomain(rawDomain);
if (!targetDomain) dieUsage(`--domain is not a valid domain: ${rawDomain}`);

const rawTimeout = flags.get("--timeout-ms");
const timeoutMs = rawTimeout === undefined ? DEFAULT_TIMEOUT_MS : Number(rawTimeout);
if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
  dieUsage(`--timeout-ms must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
}

const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), timeoutMs);
let response: Response;
let body: string;
try {
  response = await fetch(startUrl, {
    method: "GET",
    redirect: "follow",
    signal: controller.signal,
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
    },
  });
  body = await response.text();
} catch (error) {
  const message = describeFetchError(error);
  failJson(
    {
      requestedUrl: startUrl.toString(),
      status: null,
      observedRel: "unknown",
      observedOnUrl: null,
      indexable: null,
      evidence: null,
      error: { code: "fetch_failed", message },
    },
    1,
  );
} finally {
  clearTimeout(timer);
}

const finalUrl = response!.url || startUrl.toString();
if (!response!.ok) {
  failJson(
    {
      requestedUrl: startUrl.toString(),
      url: finalUrl,
      status: response!.status,
      observedRel: "unknown",
      observedOnUrl: null,
      indexable: null,
      evidence: null,
      error: {
        code: "http_error",
        message: `unexpected HTTP status ${response!.status}`,
      },
    },
    1,
  );
}

const truncated = body!.length > MAX_BODY_CHARACTERS;
const html = truncated ? body!.slice(0, MAX_BODY_CHARACTERS) : body!;
const anchors = extractAnchors(html, finalUrl);
const matches = findAnchorsToDomain(anchors, targetDomain);
const observation = pickListingObservation(anchors, targetDomain);
const indexability = parseIndexability(html, finalUrl);

const output = {
  requestedUrl: startUrl.toString(),
  url: finalUrl,
  status: response!.status,
  contentType: response!.headers.get("content-type"),
  targetDomain,
  targetRegistrableDomain: registrableDomain(targetDomain),
  observedRel: observation?.attribute ?? "unknown",
  observedOnUrl: observation ? finalUrl : null,
  indexable: indexability.noindex === null ? null : !indexability.noindex,
  evidence: {
    anchorsScanned: anchors.length,
    anchorsToTarget: matches.length,
    anchorText: observation?.text ?? null,
    anchorHref: observation?.href ?? null,
    relTokens: observation?.rel ?? [],
    listingPage: looksLikeListingUrl(finalUrl, finalUrl),
    listingPathSegment: hasListingPathSegment(finalUrl),
    indexability,
    bodyCharacters: html.length,
    bodyTruncated: truncated,
    robotsChecked: false,
  },
};

console.log(JSON.stringify(output, null, 2));
