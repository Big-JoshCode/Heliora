import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const BUILD_DIR = path.join(process.cwd(), '.next');
const SCRIPT_TAG = /<script\b[^>]*>/gi;
const INTEGRITY_ATTR = /\bintegrity=["']sha384-[A-Za-z0-9+/=]+["']/i;
const CROSSORIGIN_ATTR = /\bcrossorigin=["']anonymous["']/i;

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walk(full));
    else files.push(full);
  }
  return files;
}

async function main() {
  const files = (await walk(BUILD_DIR)).filter((f) => f.endsWith('.html'));
  let scriptCount = 0;
  const missing = [];

  for (const file of files) {
    const html = await readFile(file, 'utf8');
    const scripts = html.match(SCRIPT_TAG) || [];
    for (const tag of scripts) {
      // Inline scripts don't load external bytes and don't use SRI.
      if (!/\bsrc=/.test(tag)) continue;
      scriptCount += 1;
      if (!INTEGRITY_ATTR.test(tag) || !CROSSORIGIN_ATTR.test(tag)) {
        missing.push({ file: path.relative(process.cwd(), file), tag });
      }
    }
  }

  if (scriptCount === 0) {
    console.error('SRI check failed: no external script tags found in .next HTML output.');
    process.exit(1);
  }

  if (missing.length > 0) {
    console.error(`SRI check failed: ${missing.length} external script tag(s) missing sha384 integrity/crossorigin.`);
    for (const m of missing.slice(0, 10)) {
      console.error(`- ${m.file}: ${m.tag}`);
    }
    process.exit(1);
  }

  console.log(`SRI check passed: ${scriptCount} external script tag(s) include sha384 integrity and crossorigin="anonymous".`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
