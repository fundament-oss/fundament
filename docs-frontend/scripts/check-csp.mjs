#!/usr/bin/env node
/**
 * Checks the built site against the Content-Security-Policy in nginx.conf. It
 * changes nothing: the policy is written by hand, and this fails when the site
 * and the policy have drifted apart.
 *
 * Usage: node scripts/check-csp.mjs [--site dist] [--nginx nginx.conf]
 *
 * It fails when a page
 * - has an inline <script> whose SHA-256 hash is not in script-src,
 * - has an inline <style> element, which style-src does not allow,
 * - loads a script from an origin that is not in script-src,
 * and when script-src lists a hash that no page uses.
 *
 * The pages are read with htmlparser2, which ends a <script> where a browser
 * does, so each hash covers the text the browser checks.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { Parser } from 'htmlparser2';

const { values } = parseArgs({
  options: {
    site: { type: 'string', default: 'dist' },
    nginx: { type: 'string', default: 'nginx.conf' },
  },
});

// The policy for pages is the `default` entry of the $csp map.
const conf = await readFile(values.nginx, 'utf8');
const policy = conf.match(/^\s*default\s+"(default-src [^"]*)";/m)?.[1];
if (!policy) {
  throw new Error(`no default Content-Security-Policy found in ${values.nginx}`);
}
const directives = new Map(
  policy.split(';').map((directive) => {
    const [name, ...sources] = directive.trim().split(/\s+/);
    return [name, sources];
  })
);
const scriptSrc = directives.get('script-src') ?? [];
const allowedHashes = new Set(scriptSrc.filter((source) => source.startsWith("'sha256-")));
const allowedOrigins = new Set(scriptSrc.filter((source) => /^https?:\/\//.test(source)));

// Browsers turn CRLF and lone CR into LF before parsing, and hash the result.
const hash = (text) =>
  `'sha256-${createHash('sha256').update(text.replace(/\r\n?/g, '\n'), 'utf8').digest('base64')}'`;

// A URL with a scheme or starting with `//` names an origin; anything else is
// a path on this site.
const namesOrigin = (url) => /^([a-z][a-z\d+.-]*:|\/\/)/i.test(url.trim());

const problems = new Set();
const usedHashes = new Set();

const scan = (file, text) => {
  // The element being read: 'script' or 'style' with its text so far, or null.
  let inline = null;
  const parser = new Parser({
    onopentag(name, attribs) {
      if (name === 'style') {
        inline = { tag: name, text: '' };
      } else if (name === 'script' && attribs.src === undefined) {
        inline = { tag: name, text: '' };
      } else if (name === 'script' && namesOrigin(attribs.src)) {
        const url = new URL(attribs.src, 'https://site.invalid');
        if (!/^https?:$/.test(url.protocol) || !allowedOrigins.has(url.origin)) {
          problems.add(`script from ${attribs.src}, which script-src does not allow (${file})`);
        }
      }
    },
    ontext(chunk) {
      if (inline) inline.text += chunk;
    },
    onclosetag(name) {
      if (!inline || name !== inline.tag) return;
      if (inline.tag === 'style') {
        problems.add(`inline <style> element (${file})`);
      } else if (allowedHashes.has(hash(inline.text))) {
        usedHashes.add(hash(inline.text));
      } else {
        const start = inline.text.trim().replace(/\s+/g, ' ').slice(0, 60);
        problems.add(`inline script ${hash(inline.text)} is not in script-src: ${start} (${file})`);
      }
      inline = null;
    },
  });
  parser.write(text);
  parser.end();
};

const entries = await readdir(values.site, { withFileTypes: true, recursive: true });
const pages = entries
  .filter((entry) => entry.isFile() && entry.name.endsWith('.html'))
  .map((entry) => join(entry.parentPath, entry.name));
if (pages.length === 0) {
  throw new Error(`no HTML files under ${values.site}`);
}
for (const page of pages) {
  scan(page, await readFile(page, 'utf8'));
}
for (const unused of [...allowedHashes].filter((allowed) => !usedHashes.has(allowed))) {
  problems.add(`script-src lists ${unused}, which no page uses: take it out of ${values.nginx}`);
}

if (problems.size > 0) {
  // One line per distinct problem, without the file it was first seen in
  // repeating for every page.
  const lines = new Map();
  for (const problem of problems) {
    const key = problem.replace(/ \([^()]*\)$/, '');
    lines.set(key, (lines.get(key) ?? 0) + 1);
  }
  const list = [...lines].map(([line, count]) => `  ${line} [${count} page(s)]`).join('\n');
  process.stderr.write(`The site does not fit the Content-Security-Policy:\n${list}\n`);
  process.exit(1);
}

process.stdout.write(
  `check-csp: ${pages.length} pages fit the policy (${allowedHashes.size} inline script hashes)\n`
);
