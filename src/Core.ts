import showdown from "showdown";
import showdownHighlight from "showdown-highlight";
import prettier from "prettier";
import fs from 'fs';
import path, * as Path from 'path';
import chalk from 'chalk';
import { parseFragment, serialize } from 'parse5';

import { spawnSync } from "child_process";

import Config from './Config';
import { PageMeta, FrontMatter } from './SSTypes';

const PAGE_FM_OPEN = '```/front';
const PAGE_FM_CLOSE = '```';
const TEMPLATE_OPEN = '```/';
const TEMPLATE_CLOSE = '```';

const DIR_CONTENT = 'content/';
const DIR_TEMPLATES = 'templates/';
const DIR_CHROME = 'chrome/';
const DIR_TS_DIST = 'ts-dist/';

const HEAD = `
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link rel="stylesheet" href="/css/hljs-theme.css">
    <link rel="stylesheet" href="/css/site.css">
    <link rel="stylesheet" href="/css/colors.css">
`

type ChromeLocations = 'header' | 'footer' | 'top' | 'bottom';

class SSCore {
  constructor(inputRoot: string, outputRoot: string, baseURLOverride?: string) {
    this.inputRoot = inputRoot;
    this.outputRoot = outputRoot;
    this.baseURLOverride = baseURLOverride;
    this.converter = new showdown.Converter({
      extensions: [showdownHighlight({ pre: true })],
      tables: true,
    });
    this.templates = {};
    this.chrome = {};
    this.config = {} as Config;
  }
  public async build() {
    // Config
    this.log('Loading config', 'step');
    const cfgRaw = fs.readFileSync(Path.join(this.inputRoot, 'ssconfig.json'), 'utf-8');
    this.config = JSON.parse(cfgRaw) as Config;
    if (this.baseURLOverride) {
      this.config.baseURL = this.baseURLOverride;
    }
    this.log(JSON.stringify(this.config, null, 2), 'info');

    // Compile TS files in the inputRoot
    if (this.config.compileTs) {
      this.log('Compiling TypeScript files in input directory', 'step');
      const tscPath = Path.join(__dirname, '..', 'node_modules', '.bin', 'tsc');
      const tscConfigPath = Path.join(this.inputRoot, 'tsconfig.json');
      if (fs.existsSync(tscConfigPath)) {
        const result = spawnSync(tscPath, ['-p', tscConfigPath], { stdio: 'inherit' });
        if (result.status !== 0) {
          this.log('TypeScript compilation failed', 'error');
          process.exit(1);
        }
      } else {
        this.log('No tsconfig.json found in input directory, skipping TypeScript compilation', 'warn');
      }
    }

    // Load templates into memory, so they can be used when converting content files
    this.log('Loading templates files', 'step');
    const templateFiles = this.listFiles(DIR_TEMPLATES);
    for (const filePath of templateFiles) {
      const ext = Path.extname(filePath);
      if (ext === '.md') {
        const templateName = Path.basename(filePath, ext);
        const templateContent = fs.readFileSync(filePath, 'utf-8');
        this.templates[templateName] = templateContent;
        this.log(`Found template: ${templateName}`);
      } else {
        this.copyFile(filePath);
      }
    }

    // Load the chrome
    // It is not converted from markdown until final render
    this.log('Loading chrome', 'step');
    const chromePath = Path.join(this.inputRoot, DIR_CHROME);
    const chromeListing = this.listFiles(chromePath);
    for (const filePath of chromeListing) {
      const ext = Path.extname(filePath);
      const name = Path.basename(filePath, ext);
      if (ext === '.md') {
        const content = fs.readFileSync(filePath, 'utf-8');
        this.chrome[name] = content;
        this.log(`Loaded chrome ${name} from ${filePath}`);
      }
    }
    console.log(this.chrome);

    // Then we process all content files
    const contentList = this.listFiles(DIR_CONTENT);
    this.log('Processing content files', 'step');
    const skippedMdFiles = this.detectOutputCollisions(contentList);
    const pageMetas: PageMeta[] = [];
    for (const filePath of contentList) {
      const ext = Path.extname(filePath);
      if (skippedMdFiles.has(filePath)) {
        this.log(`Skipping file: ${Path.relative(this.inputRoot, filePath)} (output collides with a directory index page)`, 'warn');
        continue;
      }
      let pageMeta: PageMeta;
      if (ext === '.md') {
        pageMeta = await this.convertFile(filePath);
      } else {
        pageMeta = this.copyFile(filePath);
      }
      pageMetas.push(pageMeta);
    }

    // Copy the highlight style
    const hljsStyleSrc = Path.join(__dirname, '..', 'node_modules', 'highlight.js', 'styles', `${this.config.highlightStyle}.css`);
    const hljsStyleDest = Path.join(this.outputRoot, 'css', 'hljs-theme.css');
    fs.mkdirSync(Path.dirname(hljsStyleDest), { recursive: true });
    this.log(`Copying highlight style`, 'step');
    this.log(`Copying from ${hljsStyleSrc} to ${hljsStyleDest}`);
    fs.copyFileSync(hljsStyleSrc, hljsStyleDest);

    // Write page metas to output directory for later use (e.g. sitemap, RSS, etc.)
    this.log('Writing page metas to output directory', 'step');
    const pageMetaOutputPath = Path.join(this.outputRoot, 'listing.json');
    fs.writeFileSync(pageMetaOutputPath, JSON.stringify(pageMetas, null, 2), 'utf-8');

    // Generate an RSS feed based on the page metas
    // Each page in `/posts/` with a date in the front matter is considered a blog post and will be included in the RSS feed
    // The section index page itself is not a post: content/posts.md with directoryIndex maps to /posts/, content/posts/index.md maps to /posts/index.html
    this.log('Generating RSS feed', 'step');
    const posts = pageMetas.filter(meta => meta.path.startsWith('/posts/') && meta.date && meta.path !== '/posts/' && meta.path !== '/posts/index.html');
    const baseURL = this.config.baseURL || '';
    const rssItems = posts.map(post => `
      <item>
        <title>${post.title}</title>
        <link>${baseURL}${post.path}</link>
        <description>${post.description}</description>
        <pubDate>${new Date(post.date).toUTCString()}</pubDate>
      </item>
    `).join('\n').trim();
    let rssContent = `
      <rss version="2.0">
        <channel>
          <title>${this.config.siteTitle}</title>
          <description>${this.config.siteDescription}</description>
          <link>/</link>
          ${rssItems}
        </channel>
      </rss>
    `.trim();
    const rssOutputPath = Path.join(this.outputRoot, 'rss.xml');
    fs.writeFileSync(rssOutputPath, rssContent, 'utf-8');

    // Cleanup
    this.log('Cleaning up temporary files', 'step');
    // Remove the dist folder where compiled JS files are stored
    const distPath = Path.join(this.inputRoot, DIR_TS_DIST);
    if (fs.existsSync(distPath)) {
      fs.rmSync(distPath, { recursive: true, force: true });
      this.log('Removed temporary dist folder', 'info');
    }

    // Done!
    this.log('Build completed', 'ok');
  }
  public remove(target: string): { removedListingEntries: number; removedFile: string | null } {
    const normalized = target.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    if (!normalized) {
      throw new Error('Target path must not be empty');
    }
    const segments = normalized.split('/').filter(Boolean);
    if (segments.includes('..')) {
      throw new Error(`Invalid target path (must stay inside output directory): ${target}`);
    }

    const configPath = Path.join(this.inputRoot, 'ssconfig.json');
    if (fs.existsSync(configPath)) {
      this.config = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as Config;
    }

    const outputRootResolved = Path.resolve(this.outputRoot);
    const isInsideOutput = (candidate: string) => {
      const rel = Path.relative(outputRootResolved, Path.resolve(candidate));
      return rel !== '' && !rel.startsWith('..') && !Path.isAbsolute(rel);
    };

    const listingPaths = new Set<string>();
    const fileCandidates: string[] = [];

    const cleanRel = normalized.replace(/\/+$/, '');
    const addUrlCandidate = (urlPath: string) => {
      listingPaths.add(urlPath);
      const urlRel = urlPath.replace(/^\/+/, '');
      if (urlRel.endsWith('/')) {
        fileCandidates.push(Path.join(outputRootResolved, urlRel, 'index.html'));
      } else if (urlRel) {
        fileCandidates.push(Path.join(outputRootResolved, urlRel));
      }
    };

    if (normalized.endsWith('/')) {
      addUrlCandidate('/' + cleanRel + '/');
    } else {
      addUrlCandidate('/' + cleanRel);
      addUrlCandidate('/' + cleanRel + '/');
    }

    if (cleanRel.endsWith('/index.html')) {
      listingPaths.add('/' + cleanRel.slice(0, -'index.html'.length));
    }

    if (cleanRel.endsWith('.md')) {
      const contentRel = cleanRel.startsWith(DIR_CONTENT) ? cleanRel : DIR_CONTENT + cleanRel;
      const mdOutRel = this.mdOutputRelPath(contentRel);
      const mdUrl = this.mdPagePath(contentRel);
      listingPaths.add(mdUrl);
      fileCandidates.push(Path.join(outputRootResolved, mdOutRel));
    }

    let removedListingEntries = 0;
    const listingPath = Path.join(outputRootResolved, 'listing.json');
    if (fs.existsSync(listingPath)) {
      const raw = fs.readFileSync(listingPath, 'utf-8');
      const entries = JSON.parse(raw) as PageMeta[];
      const kept = entries.filter((entry) => {
        if (listingPaths.has(entry.path)) {
          if (entry.path.endsWith('/')) {
            fileCandidates.push(Path.join(outputRootResolved, entry.path.replace(/^\/+/, ''), 'index.html'));
          } else {
            fileCandidates.push(Path.join(outputRootResolved, entry.path.replace(/^\/+/, '')));
          }
          return false;
        }
        return true;
      });
      removedListingEntries = entries.length - kept.length;
      if (removedListingEntries > 0) {
        fs.writeFileSync(listingPath, JSON.stringify(kept, null, 2), 'utf-8');
        this.log(`Removed ${removedListingEntries} entr${removedListingEntries === 1 ? 'y' : 'ies'} from listing.json`, 'ok');
      } else {
        this.log(`No matching entry found in listing.json for: ${target}`, 'warn');
      }
    } else {
      this.log(`listing.json not found in ${outputRootResolved}`, 'warn');
    }

    let removedFile: string | null = null;
    for (const candidate of fileCandidates) {
      if (!isInsideOutput(candidate)) {
        continue;
      }
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        fs.unlinkSync(candidate);
        removedFile = candidate;
        this.log(`Removed file: ${candidate}`, 'ok');
        const parent = Path.dirname(candidate);
        if (
          Path.basename(candidate) === 'index.html' &&
          isInsideOutput(parent) &&
          fs.readdirSync(parent).length === 0
        ) {
          fs.rmdirSync(parent);
        }
        break;
      }
    }
    if (!removedFile) {
      this.log(`No matching output file found for: ${target}`, 'warn');
    }

    return { removedListingEntries, removedFile };
  }
  //
  // Private
  //
  private config: Config;
  private inputRoot: string;
  private outputRoot: string;
  private chrome: { [key: string]: string };
  private converter: showdown.Converter;
  private templates: Record<string, string>;
  private baseURLOverride: string | undefined;
  private log(message: string, mode: 'info' | 'step' | 'warn' | 'ok' | 'error' = 'info') {
    const prefix = `[${mode.toUpperCase()}]`;
    let color;
    if (mode === 'info') {
      color = chalk.white;
    } else if (mode === 'step') {
      color = chalk.cyan;
    } else if (mode === 'warn') {
      color = chalk.yellow;
    } else if (mode === 'ok') {
      color = chalk.green;
    } else if (mode === 'error') {
      color = chalk.red;
    } else {
      color = chalk.reset; // fallback for unknown modes
    }
    console.log(color(`${prefix} ${message}`));
  }
  private newFrontMatter(): FrontMatter {
    return {
      title: this.config.siteTitle,
      description: this.config.siteDescription,
      image: this.config.siteImage,
      date: new Date().toISOString(),
    };
  }
  private newPageMeta(): PageMeta {
    return {
      ...this.newFrontMatter(),
      path: '',
      ext: '',
    };
  }
  // Recursively list all files in a directory
  private listFiles(dir: string): string[] {
    let results: string[] = [];
    // If dir is already absolute (starts with inputRoot), don't join again
    const listDir = Path.isAbsolute(dir) || dir.startsWith(this.inputRoot)
      ? dir
      : Path.join(this.inputRoot, dir);
    const list = fs.readdirSync(listDir);
    list.forEach((file) => {
      const filePath = Path.join(listDir, file);
      const stat = fs.statSync(filePath);
      if (stat && stat.isDirectory()) {
        results = results.concat(this.listFiles(filePath));
      } else {
        results.push(filePath);
      }
    });
    return results;
  }
  private handleFrontMatter(content: string): FrontMatter {
    const fmStart = content.indexOf(PAGE_FM_OPEN);
    const fmEnd = content.indexOf(PAGE_FM_CLOSE, fmStart + PAGE_FM_OPEN.length);
    let fm = this.newFrontMatter();
    if (fmStart !== -1 && fmEnd !== -1) {
      const fmContent = content.substring(fmStart + PAGE_FM_OPEN.length, fmEnd).trim();
      const lines = fmContent.split('\n');
      for (const line of lines) {
        const sepIdx = line.indexOf('=');
        if (sepIdx !== -1) {
          const key = line.slice(0, sepIdx).trim();
          const value = line.slice(sepIdx + 1).trim();
          if (key && value) {
            // Assign any key here
            // End users can add custom keys in the front matter and they will be available in the page meta
            (fm as any)[key] = value;
          }
        }
      }
    }
    return fm;
  }
  private removeFrontMatter(content: string): string {
    const fmStart = content.indexOf(PAGE_FM_OPEN);
    const fmEnd = content.indexOf(PAGE_FM_CLOSE, fmStart + PAGE_FM_OPEN.length);
    if (fmStart !== -1 && fmEnd !== -1) {
      return content.substring(0, fmStart) + content.substring(fmEnd + PAGE_FM_CLOSE.length);
    }
    return content;
  }
  private handlePageMeta(filePath: string, content: string): PageMeta {
    const pageMeta = this.newPageMeta();
    pageMeta.ext = '.html';
    pageMeta.path = this.mdPagePath(Path.relative(this.inputRoot, filePath));
    // Look for page meta
    const frontMatter = this.handleFrontMatter(content);
    // Override page meta full with page meta
    Object.assign(pageMeta, frontMatter);
    // We now have the full page meta
    return pageMeta;
  }
  private directoryIndexEnabled(): boolean {
    return this.config.directoryIndex === true;
  }
  // Output path (relative to outputRoot) for a markdown content file.
  // With directoryIndex enabled, non-index.md pages build into a directory:
  //   content/faq.md -> output/faq/index.html -> URL /faq/
  // index.md files are untouched:
  //   content/index.md -> output/index.html
  //   content/dolos/index.md -> output/dolos/index.html
  private mdOutputRelPath(relativePath: string): string {
    const htmlRel = relativePath.replace(/\.md$/, '.html').replace(DIR_CONTENT, '');
    if (!this.directoryIndexEnabled()) {
      return htmlRel;
    }
    if (Path.basename(relativePath, '.md') === 'index') {
      return htmlRel;
    }
    return `${relativePath.replace(/\.md$/, '').replace(DIR_CONTENT, '')}/index.html`;
  }
  // URL for a markdown content file, following the same convention as the output path
  private mdPagePath(relativePath: string): string {
    const urlPath = '/' + relativePath.replace(/\\/g, '/').replace(DIR_CONTENT, '').replace(/\.md$/, '');
    if (!this.directoryIndexEnabled() || Path.basename(relativePath, '.md') === 'index') {
      return urlPath + '.html';
    }
    return urlPath + '/';
  }
  // With directoryIndex enabled, content/foo.md and content/foo/index.md would
  // both map to output/foo/index.html. The directory index wins: foo.md is
  // skipped (not built, not listed in listing.json).
  private detectOutputCollisions(contentList: string[]): Set<string> {
    const skipped = new Set<string>();
    if (!this.directoryIndexEnabled()) {
      return skipped;
    }
    const seenOutputs = new Map<string, string>();
    for (const filePath of contentList) {
      if (Path.extname(filePath) !== '.md') {
        continue;
      }
      const relativePath = Path.relative(this.inputRoot, filePath);
      const outputRel = this.mdOutputRelPath(relativePath);
      const existing = seenOutputs.get(outputRel);
      if (existing) {
        const currentIsIndex = Path.basename(relativePath, '.md') === 'index';
        const keep = currentIsIndex ? relativePath : existing;
        const skip = currentIsIndex ? existing : relativePath;
        this.log(`Output collision: '${existing}' and '${relativePath}' both map to '${outputRel}'. Directory wins: keeping '${keep}', skipping '${skip}'.`, 'warn');
        skipped.add(Path.join(this.inputRoot, skip));
        seenOutputs.set(outputRel, keep);
      } else {
        seenOutputs.set(outputRel, relativePath);
      }
    }
    return skipped;
  }
  // Templates usage look like this:
  // {{templateName param1="value1" param2="value2"}}
  // Template defs look like this:
  // This is my template: {{param1}} and {{param2}}
  // Renders a single template usage (fence body) into its final HTML.
  // Accumulates css/js include links in the shared `includedCss` set.
  private renderTemplateUsage(
    templateName: string,
    paramString: string,
    includedCss: Set<string>
  ): { html: string; links: string } {    let templateContent = this.templates[templateName];
    let links = '';
    if (!templateContent) {
      this.log(`Template not found: ${templateName}`, 'warn');
      return { html: '', links };
    }
    const cssFileName = `${templateName}.css`;
    const cssFilePath = Path.join(this.inputRoot, DIR_TEMPLATES, cssFileName);
    if (!includedCss.has(cssFileName) && fs.existsSync(cssFilePath)) {
      links += `<link rel="stylesheet" href="/templates/${cssFileName}">\n`;
      includedCss.add(cssFileName);
    }
    const jsFileName = `${templateName}.js`;
    const jsFilePath = Path.join(this.inputRoot, DIR_TEMPLATES, jsFileName);
    const jsFileDistPath = Path.join(this.inputRoot, DIR_TS_DIST, DIR_TEMPLATES, jsFileName);
    if (fs.existsSync(jsFilePath)) {
      links += `<script type="module" src="/templates/${jsFileName}" defer></script>\n`;
      templateContent = `<div class="template-${templateName}">\n${templateContent}\n</div>`;
    }
    if (fs.existsSync(jsFileDistPath)) {
      links += `<script type="module" src="/templates/${jsFileName}" defer></script>\n`;
      templateContent = `<div class="template-${templateName}">\n${templateContent}\n</div>`;
    }

    // Parse params from usage
    const params: Record<string, string> = {};
    const paramRegex = /(\w+)=(["'])((?:\\.|(?!\2)[^\\])*)\2/g;
    let paramMatch;
    while ((paramMatch = paramRegex.exec(paramString)) !== null) {
      const [, key, , value] = paramMatch;
      params[key] = value.replace(/\\(["'\\])/g, '$1');
    }

    // Parse default values from template definition: {{param = value}}
    const defaultParams: Record<string, string> = {};
    templateContent = templateContent.replace(/{{\s*(\w+)\s*=\s*([^}]+)\s*}}/g, (m, key, value) => {
      let v = value.trim();
      // Strip a matching pair of surrounding quotes, e.g. 'cta' -> cta
      const quoteMatch = v.match(/^(["'])([\s\S]*)\1$/);
      if (quoteMatch) v = quoteMatch[2];
      defaultParams[key] = v.replace(/\\(["'\\])/g, '$1');
      // Replace with a normal param placeholder for later replacement
      return `{{${key}}}`;
    });

    // Merge params: usage > default
    const mergedParams = { ...defaultParams, ...params };

    // Replace all {{param}} with merged values
    let renderedTemplate = templateContent;
    for (const [key, value] of Object.entries(mergedParams)) {
      renderedTemplate = renderedTemplate.replace(
        new RegExp(`{{\\s*${key}\\s*}}`, 'g'),
        this.renderParamValue(value)
      );
    }
    // Normalize the rendered template the way a browser parses it (HTML5 rules:
    // <p> auto-closes before block content, orphan end tags are parse errors and
    // are dropped). This keeps the output valid HTML that the formatter accepts.
    return { html: serialize(parseFragment(renderedTemplate)), links };
  }
  // Converts a param value into final HTML. Only multi-line values (content-style
  // params) are run through markdown/a single <p> unwrap, so block/rich content
  // renders. Single-line scalar values (urls, text, ids, classes) are kept
  // verbatim so markdown syntax like underscores in URLs isn't interpreted.
  private renderParamValue(value: string): string {
    if (value.trim() === '' || (!value.includes('\n') && !value.includes('\r'))) {
      return value;
    }
    const html = this.converter.makeHtml(value);
    const singlePara = html.match(/^<p>([\s\S]*)<\/p>$/);
    return singlePara ? singlePara[1] : html;
  }
  // Renders templates into already-converted HTML (templates render after markdown
  // conversion, so their block HTML is never re-processed by the markdown pass).
  private renderTemplates(
    html: string,
    usages: Array<{ templateName: string; paramString: string }>
  ): string {
    const includedCss = new Set<string>();
    let includeLinks = '';
    let result = html;
    for (let i = 0; i < usages.length; i++) {
      const rendered = this.renderTemplateUsage(usages[i].templateName, usages[i].paramString, includedCss);
      includeLinks += rendered.links;
      result = result.replace(`<!--__SS_TPL_${i}__-->`, rendered.html);
    }
    if (includeLinks) {
      result = includeLinks + result;
    }
    return result;
  }
  // Renders templates before markdown conversion. Used for chrome, where template
  // references live inside markdown (e.g. ```/front:title) and must be substituted
  // before the markdown pass.
  private handleTemplates(content: string, pageMeta: PageMeta): string {
    let result = content;

    // 0. Replace any front matter references in the content with actual values from the page meta
    result = result.replace(/```\/front:([\w-]+)```/g, (_, key) => {
      // Support nested keys if needed, for now just top-level
      return (pageMeta as any)[key] ?? '';
    });

    // 1. Find all markdown code blocks and replace them with placeholders
    const codeBlocks: string[] = [];
    result = result.replace(/```(markdown|md)\n[\s\S]*?```/g, (match) => {
      codeBlocks.push(match);
      return `__CODEBLOCK_PLACEHOLDER_${codeBlocks.length - 1}__`;
    });

    // 2. Render templates
    const templateRegex = new RegExp(`${TEMPLATE_OPEN}(\\w+)([^${TEMPLATE_CLOSE}]*)${TEMPLATE_CLOSE}`, 'g');
    let match;
    const includedCss = new Set<string>();
    let includeLinks = '';

    while ((match = templateRegex.exec(result)) !== null) {
      const [fullMatch, templateName, paramString] = match;
      const rendered = this.renderTemplateUsage(templateName, paramString, includedCss);
      includeLinks += rendered.links;
      result = result.replace(fullMatch, rendered.html);
    }

    // 3. Prepend CSS/JS links if any
    if (includeLinks) {
      result = includeLinks + result;
    }

    // 4. Restore code blocks
    result = result.replace(/__CODEBLOCK_PLACEHOLDER_(\d+)__/g, (_, idx) => codeBlocks[Number(idx)]);

    return result;
  }
  // Returns processed crhome for the given location
  private getChrome(loc: ChromeLocations, pageMeta: PageMeta): string {
    const basePath = Path.dirname(pageMeta.path).slice(1);
    let pathChrome = '';
    const chromeTarget = `${basePath}.${loc}`;
    if (this.chrome[chromeTarget]) {
      pathChrome = this.chrome[chromeTarget];
    }
    pathChrome = this.handleTemplates(pathChrome, pageMeta);
    pathChrome = this.converter.makeHtml(pathChrome);
    return pathChrome;
  }
  private buildHeader(pageMeta: PageMeta): string {
    // Check if we have a header for this path
    const pathHeader = this.getChrome('header', pageMeta);

    const baseURL = this.config.baseURL || '';
    const imgURL = pageMeta.image ? `${baseURL}${pageMeta.image}` : '';
    return `
      ${HEAD}
      <title>${pageMeta.title}</title>
      <meta name="description" content="${pageMeta.description}">
      <meta property="og:title" content="${pageMeta.title}">
      <meta property="og:description" content="${pageMeta.description}">
      <meta property="og:image" content="${imgURL}">
      <meta property="og:url" content="${pageMeta.path}">
      <meta name="twitter:card" content="summary_large_image">
      <meta name="twitter:title" content="${pageMeta.title}">
      <meta name="twitter:description" content="${pageMeta.description}">
      <meta name="twitter:image" content="${imgURL}">
      </head>
      <script>
          // Add pageMeta to window for later use
          window.pageMeta = ${JSON.stringify(pageMeta)};
      </script>
      <body>
      ${this.chrome.header}
      ${pathHeader}
      <div id="page-content">
      `.trim();
  }
  private async convertFile(filePath: string): Promise<PageMeta> {
    this.log(`Converting file: ${filePath}`);
    let content = fs.readFileSync(filePath, 'utf-8');
    // Get the page meta based on front matter and file path
    const pageMeta = this.handlePageMeta(filePath, content);
    // We are done with the front matter, we can remove it from the content
    content = this.removeFrontMatter(content);
    // Protect template usages from the markdown pass: replace each ```/name...```
    // fence with a marker, convert the markdown, then render templates into the
    // converted HTML (templates render after markdown conversion).
    const usages: Array<{ templateName: string; paramString: string }> = [];
    const usageRegex = new RegExp(`${TEMPLATE_OPEN}(\\w+)([^${TEMPLATE_CLOSE}]*)${TEMPLATE_CLOSE}`, 'g');
    content = content.replace(usageRegex, (m, templateName, paramString) => {
      usages.push({ templateName, paramString });
      return `<!--__SS_TPL_${usages.length - 1}__-->`;
    });
    // Markdown conversion first
    const converted = this.converter.makeHtml(content);
    // Render templates into the converted HTML
    content = this.renderTemplates(converted, usages);
    const header = this.buildHeader(pageMeta);
    const pathTop = this.getChrome('top', pageMeta);
    const pathBottom = this.getChrome('bottom', pageMeta);
    const pathFooter = this.getChrome('footer', pageMeta);
    let fullContent = `
        ${header}
        ${pathTop}
        ${content}
        ${pathBottom}
        </div> <!-- #page-content -->
        ${pathFooter}
        ${this.chrome.footer}
        </body>
        </html>`;
    fullContent = await prettier.format(fullContent, { parser: 'html' });
    // Write the full content to the output directory
    const relativePath = Path.relative(this.inputRoot, filePath);
    const outputPath = Path.join(this.outputRoot, this.mdOutputRelPath(relativePath));
    fs.mkdirSync(Path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, fullContent, 'utf-8');
    return pageMeta;

  }
  private copyFile(filePath: string): PageMeta {
    // Just copy the file to the output directory
    const ext = Path.extname(filePath);
    // Instead of copying ts files directly from source
    // Transfer them from the `dist` folder where tsc outputs them
    if (ext === '.ts') {
      const relativePath = Path.relative(this.inputRoot, filePath);
      const distPath = Path.join(this.inputRoot, DIR_TS_DIST, relativePath.replace(/\.ts$/, '.js'));
      if (fs.existsSync(distPath)) {
        return this.copyFile(distPath);
      } else {
        this.log(`Compiled JS file not found for ${filePath}, expected at ${distPath}`, 'error');
        process.exit(1);
      }
    }
    const relativePath = Path.relative(this.inputRoot, filePath);
    const outputPath = Path.join(this.outputRoot, relativePath).replace(DIR_CONTENT, '').replace(DIR_TS_DIST, '');
    this.log(`Copying file: ${relativePath} -> ${outputPath}`);
    fs.mkdirSync(Path.dirname(outputPath), { recursive: true });
    fs.copyFileSync(filePath, outputPath);
    const meta = this.newPageMeta();
    meta.title = Path.basename(filePath);
    meta.description = '';
    meta.image = '';
    meta.path = '/' + relativePath.replace(/\\/g, '/').replace(DIR_CONTENT, '').replace(DIR_TS_DIST, '');
    meta.ext = ext;
    return meta;
  }
}

export default SSCore;
