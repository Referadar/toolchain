#!/usr/bin/env tsx
/**
 * Offline listing-discovery helper.
 *
 * No search API, no Exa/scraper lane and no network requests: it classifies one
 * URL or parses an HTML file you already fetched yourself. Use it to inspect a
 * directory page, find same-site listing/submit links and summarize badge links.
 *
 * Usage:
 *   tsx src/cli/discover.ts --url https://example.com/tools/foo
 *   tsx src/cli/discover.ts --input page.html --base https://example.com --limit 20
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  extractBadgeLinks,
  extractListingLinks,
  extractSubmitLinks,
  hasListingPathSegment,
  looksLikeListingUrl,
  normalizeDomain,
  rankListingCandidates,
  registrableDomain,
  summarizeBadgeLinks,
} from "../core/index";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const USAGE = [
  "Usage:",
  "  tsx src/cli/discover.ts --url <url> [--base <page-url>]",
  "  tsx src/cli/discover.ts --input <html-file> --base <page-url> [--limit <n>]",
  "",
  "  --url <url>        Classify one URL (same-site + listing heuristics).",
  "  --input <file>     Parse an HTML file you fetched yourself; no network requests.",
  "  --base <page-url>  Page URL used to resolve relative links. Required with --input.",
  "  --limit <n>        Max listing links to return (default 20, max 100).",
  "",
  "Prints one JSON object. Exit codes: 0 parsed, 1 input/parse failure, 2 usage error.",
].join("\n");

const ALLOWED_FLAGS = new Set(["--url", "--input", "--base", "--limit"]);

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

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const flags = parseFlags(argv);
const rawUrl = flags.get("--url");
const rawInput = flags.get("--input");
if (rawUrl && rawInput) dieUsage("use either --url or --input, not both");
if (!rawUrl && !rawInput) dieUsage("--url or --input is required");

const rawLimit = flags.get("--limit");
const limit = rawLimit === undefined ? DEFAULT_LIMIT : Number(rawLimit);
if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
  dieUsage(`--limit must be an integer between 1 and ${MAX_LIMIT}`);
}

const baseFlag = flags.get("--base");
if (baseFlag !== undefined && !toAbsoluteUrl(baseFlag)) {
  dieUsage(`--base is not a valid http(s) URL: ${baseFlag}`);
}

if (rawUrl) {
  const url = toAbsoluteUrl(rawUrl);
  if (!url) dieUsage(`--url is not a valid http(s) URL: ${rawUrl}`);
  const base = toAbsoluteUrl(baseFlag ?? rawUrl);
  if (!base) dieUsage(`--base is not a valid http(s) URL: ${baseFlag}`);
  const normalized = normalizeDomain(url.toString());
  if (!normalized) failJson({ url: url.toString(), error: "invalid domain" }, 1);
  console.log(
    JSON.stringify(
      {
        url: url.toString(),
        baseUrl: base.toString(),
        normalizedDomain: normalized,
        registrableDomain: registrableDomain(normalized),
        listingPathSegment: hasListingPathSegment(url.toString()),
        looksLikeListing: looksLikeListingUrl(url.toString(), base.toString()),
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

if (!baseFlag) dieUsage("--base is required with --input");
const pageUrl = toAbsoluteUrl(baseFlag);
if (!pageUrl) dieUsage(`--base is not a valid http(s) URL: ${baseFlag}`);

const inputPath = resolve(rawInput!);
let html: string;
try {
  html = readFileSync(inputPath, "utf8");
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  failJson({ input: inputPath, error: { code: "read_failed", message } }, 1);
}

const listingLinks = extractListingLinks(html, pageUrl.toString(), limit);
const submitLinks = extractSubmitLinks(html, pageUrl.toString());
const badges = extractBadgeLinks(html, pageUrl.toString());
const badgeSummary = summarizeBadgeLinks([{ pageUrl: pageUrl.toString(), badges }], 3);

console.log(
  JSON.stringify(
    {
      input: inputPath,
      pageUrl: pageUrl.toString(),
      counts: {
        listingLinks: listingLinks.length,
        submitLinks: submitLinks.length,
        badgeLinks: badges.length,
        badgeDomains: badgeSummary.length,
      },
      listingLinks,
      rankedListingLinks: rankListingCandidates(listingLinks, pageUrl.toString(), limit),
      submitLinks,
      badgeLinks: badges.slice(0, limit),
      badgeSummary,
    },
    null,
    2,
  ),
);
