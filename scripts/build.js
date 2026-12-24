#!/usr/bin/env node

/**
 * Build script — copies all static files into /dist for deployment.
 * No bundler needed: this is a vanilla static site.
 *
 * Usage: node scripts/build.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

// Each Lambda is packaged on its own, so the confirmation-button module is copied
// into each one. Fail fast if the copies drift apart.
const syncedLambdaModules = ['orders', 'payments', 'scheduler', 'admin']
  .map((fn) => path.join(ROOT, 'infra', 'lambda', fn, 'confirmation-text.mjs'));
const syncedContents = syncedLambdaModules.map((file) => fs.readFileSync(file, 'utf-8'));
if (syncedContents.some((c) => c !== syncedContents[0])) {
  console.error('infra/lambda/*/confirmation-text.mjs copies differ. Edit one and copy it to the others.');
  process.exit(1);
}

// Directories to clean
function cleanDist() {
  if (fs.existsSync(DIST)) {
    fs.rmSync(DIST, { recursive: true });
  }
  fs.mkdirSync(DIST, { recursive: true });
}

// Recursively copy a directory
function copyDir(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

// Copy a single file
function copyFile(src, dest) {
  if (!fs.existsSync(src)) return;
  const destDir = path.dirname(dest);
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(src, dest);
}

console.log('Building Knead & Bake TX site...\n');

// 1. Clean dist
cleanDist();
console.log('  Cleaned /dist');

// 2. Copy HTML pages from /src/pages to /dist root
const pagesDir = path.join(ROOT, 'src', 'pages');
for (const file of fs.readdirSync(pagesDir)) {
  if (file.endsWith('.html')) {
    fs.copyFileSync(path.join(pagesDir, file), path.join(DIST, file));
  }
}
console.log('  Copied HTML pages');

// 3. Concatenate CSS into a single main.css (eliminates @import chain at runtime)
const cssDir = path.join(ROOT, 'src', 'css');
const cssOrder = ['variables.css', 'reset.css', 'layout.css', 'components.css', 'pages.css'];
const concatenatedCss = cssOrder
  .map(f => fs.readFileSync(path.join(cssDir, f), 'utf-8'))
  .join('\n');
const distCssDir = path.join(DIST, 'src', 'css');
fs.mkdirSync(distCssDir, { recursive: true });
fs.writeFileSync(path.join(distCssDir, 'main.css'), concatenatedCss);
console.log('  Concatenated CSS into single main.css');
// Standalone stylesheets (e.g. home.css) are loaded directly by their page, so copy them as-is
for (const f of fs.readdirSync(cssDir)) {
  if (f.endsWith('.css') && f !== 'main.css' && !cssOrder.includes(f)) {
    fs.copyFileSync(path.join(cssDir, f), path.join(distCssDir, f));
  }
}

// 4. Copy JS
copyDir(path.join(ROOT, 'src', 'js'), path.join(DIST, 'src', 'js'));
console.log('  Copied JS');

// 5. Copy content (JSON data)
copyDir(path.join(ROOT, 'content'), path.join(DIST, 'content'));
console.log('  Copied content data');

// 6. Copy public assets (images, fonts, downloads)
copyDir(path.join(ROOT, 'public'), path.join(DIST));
console.log('  Copied public assets');

// 7. Generate recipe and news detail pages by copying the template
// Recipe details
const recipesData = JSON.parse(fs.readFileSync(path.join(ROOT, 'content', 'recipes.json'), 'utf-8'));
const recipeTemplate = path.join(DIST, 'recipe-detail.html');
if (fs.existsSync(recipeTemplate)) {
  fs.mkdirSync(path.join(DIST, 'recipes'), { recursive: true });
  for (const recipe of recipesData.recipes) {
    if (!/^[a-z0-9-]+$/.test(recipe.slug)) {
      throw new Error(`Invalid recipe slug: "${recipe.slug}" — only lowercase letters, numbers, hyphens allowed`);
    }
    fs.copyFileSync(recipeTemplate, path.join(DIST, 'recipes', `${recipe.slug}.html`));
  }
  console.log(`  Generated ${recipesData.recipes.length} recipe detail pages`);
}

// 8. Clean up templates (recipe-detail shouldn't be accessible at root; news-detail stays as a routable page)
try { fs.unlinkSync(path.join(DIST, 'recipe-detail.html')); } catch {}

// 9. Generate sitemap.xml
const siteUrl = 'https://www.kneadandbaketx.com';
const today = new Date().toISOString().split('T')[0];
const sitemapPages = [
  { path: '',             priority: '1.0', freq: 'weekly'  },
  { path: 'menu',         priority: '0.9', freq: 'weekly'  },
  { path: 'market',       priority: '0.9', freq: 'weekly'  },
  { path: 'about',        priority: '0.7', freq: 'monthly' },
  { path: 'recipes',      priority: '0.8', freq: 'monthly' },
  { path: 'starter-kit',  priority: '0.7', freq: 'monthly' },
  { path: 'news',         priority: '0.8', freq: 'weekly'  },
  { path: 'social',       priority: '0.5', freq: 'monthly' },
];
const sitemapEntries = [
  ...sitemapPages.map(p => [
    `  <url>`,
    `    <loc>${siteUrl}/${p.path ? p.path + '.html' : ''}</loc>`,
    `    <lastmod>${today}</lastmod>`,
    `    <changefreq>${p.freq}</changefreq>`,
    `    <priority>${p.priority}</priority>`,
    `  </url>`,
  ].join('\n')),
  ...recipesData.recipes.map(r => [
    `  <url>`,
    `    <loc>${siteUrl}/recipes/${r.slug}.html</loc>`,
    `    <lastmod>${today}</lastmod>`,
    `    <changefreq>monthly</changefreq>`,
    `    <priority>0.6</priority>`,
    `  </url>`,
  ].join('\n')),
];
const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemapEntries.join('\n')}
</urlset>`;
fs.writeFileSync(path.join(DIST, 'sitemap.xml'), sitemap);
console.log('  Generated sitemap.xml');

// 10. Generate robots.txt
const robotsTxt = `User-agent: *
Allow: /
Disallow: /admin.html
Disallow: /preorder.html
Disallow: /text.html
Disallow: /special-preorder.html
Disallow: /home-preview.html

Sitemap: ${siteUrl}/sitemap.xml`;
fs.writeFileSync(path.join(DIST, 'robots.txt'), robotsTxt);
console.log('  Generated robots.txt');

// 11. Bundle markdown.js with npm deps (markdown-it + dompurify) for browser
const esbuild = require('esbuild');
esbuild.buildSync({
  entryPoints: [path.join(ROOT, 'src', 'js', 'markdown.js')],
  bundle: true,
  format: 'esm',
  outfile: path.join(DIST, 'src', 'js', 'markdown.js'),
  platform: 'browser',
  allowOverwrite: true,
});
console.log('  Bundled markdown.js with npm dependencies');

// Printable order checklists: shared with the scheduler Lambda, plus pdfkit
esbuild.buildSync({
  entryPoints: [path.join(ROOT, 'src', 'js', 'checklist-pdf.js')],
  bundle: true,
  format: 'esm',
  outfile: path.join(DIST, 'src', 'js', 'checklist-pdf.js'),
  platform: 'browser',
  allowOverwrite: true,
});
console.log('  Bundled checklist-pdf.js with pdfkit');

// 12. Minify CSS and JS with esbuild

function getFilesRecursive(dir, ext) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...getFilesRecursive(fullPath, ext));
    } else if (entry.name.endsWith(ext)) {
      results.push(fullPath);
    }
  }
  return results;
}

const cssFiles = getFilesRecursive(path.join(DIST, 'src', 'css'), '.css');
const jsFiles = getFilesRecursive(path.join(DIST, 'src', 'js'), '.js');

let totalSaved = 0;
for (const file of [...cssFiles, ...jsFiles]) {
  const original = fs.readFileSync(file, 'utf-8');
  const loader = file.endsWith('.css') ? 'css' : 'js';
  const { code } = esbuild.transformSync(original, { minify: true, loader });
  fs.writeFileSync(file, code);
  const saved = original.length - code.length;
  totalSaved += saved;
}
console.log(`  Minified ${cssFiles.length} CSS + ${jsFiles.length} JS files (saved ~${(totalSaved / 1024).toFixed(1)} KB)`);

// 13. Cache-bust JS/CSS: S3 serves them as "immutable" for a year, so every URL must
// change when its content does. Each file gets ?v=<content hash>, and a module's hash
// covers the hashes of the modules it imports, so a change deep in the import chain
// still changes the URL the page loads. Replaces any hand-written ?v=N.
const { createHash } = require('crypto');
const shortHash = (s) => createHash('sha256').update(s).digest('hex').slice(0, 10);
const JS_IMPORT_RE = /((?:\bfrom|\bimport)\s*\(?\s*)(['"])(\.{1,2}\/[\w./-]+\.js)(?:\?v=\w+)?\2/g;
const ASSET_REF_RE = /(['"])(\/src\/(?:js|css)\/[\w./-]+\.(?:js|css))(?:\?v=\w+)?\1/g;

const assetHashes = new Map();
const inProgress = new Set();
function versionOf(file) {
  if (assetHashes.has(file)) return assetHashes.get(file);
  if (!fs.existsSync(file)) throw new Error(`Cache-bust: referenced asset not found: ${path.relative(DIST, file)}`);
  let code = fs.readFileSync(file, 'utf-8');
  if (file.endsWith('.js')) {
    if (inProgress.has(file)) return shortHash(code); // import cycle: fall back to own content
    inProgress.add(file);
    code = code.replace(JS_IMPORT_RE, (_, pre, q, spec) =>
      `${pre}${q}${spec}?v=${versionOf(path.resolve(path.dirname(file), spec))}${q}`);
    inProgress.delete(file);
    fs.writeFileSync(file, code);
  }
  const v = shortHash(code);
  assetHashes.set(file, v);
  return v;
}

const htmlFiles = getFilesRecursive(DIST, '.html');
for (const file of htmlFiles) {
  const html = fs.readFileSync(file, 'utf-8');
  const out = html.replace(ASSET_REF_RE, (_, q, ref) => `${q}${ref}?v=${versionOf(path.join(DIST, ref))}${q}`);
  if (out !== html) fs.writeFileSync(file, out);
}
for (const file of jsFiles) versionOf(file); // stamp imports in modules not referenced from HTML
console.log(`  Cache-busted ${assetHashes.size} JS/CSS files across ${htmlFiles.length} HTML pages`);

console.log('\nBuild complete! Output: /dist');
console.log(`  ${fs.readdirSync(DIST).length} top-level files/dirs`);
