const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

const cliPath = path.resolve(__dirname, '..', 'dist', 'cli.js');
const SSCore = require('../dist/Core').default;

function makeOutputFixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steelsky-rm-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const inputDir = path.join(dir, 'site');
  const outputDir = path.join(dir, 'output');
  fs.mkdirSync(inputDir, { recursive: true });
  fs.mkdirSync(path.join(outputDir, 'css'), { recursive: true });
  fs.mkdirSync(path.join(outputDir, 'posts'), { recursive: true });

  fs.writeFileSync(
    path.join(inputDir, 'ssconfig.json'),
    JSON.stringify({
      baseURL: 'http://localhost:3000',
      siteTitle: 'Test',
      siteDescription: 'Test',
      siteImage: '',
      highlightStyle: 'a11y-dark',
      compileTs: false,
      directoryIndex: options.directoryIndex === true,
    }),
  );

  const listing = [];
  const writeOut = (rel, urlPath, content = 'x') => {
    const full = path.join(outputDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf-8');
    listing.push({
      title: path.basename(rel),
      description: '',
      image: '',
      date: '2026-01-01T00:00:00.000Z',
      path: urlPath,
      ext: path.extname(rel),
    });
  };

  if (options.directoryIndex) {
    writeOut('about/index.html', '/about/', '<h1>about</h1>');
    writeOut('posts/post1/index.html', '/posts/post1/', '<h1>post1</h1>');
  } else {
    writeOut('about.html', '/about.html', '<h1>about</h1>');
    writeOut('posts/post1.html', '/posts/post1.html', '<h1>post1</h1>');
  }
  writeOut('css/site.css', '/css/site.css', 'body{}');

  fs.writeFileSync(path.join(outputDir, 'listing.json'), JSON.stringify(listing, null, 2));
  return { dir, inputDir, outputDir };
}

function readListing(outputDir) {
  return JSON.parse(fs.readFileSync(path.join(outputDir, 'listing.json'), 'utf-8'));
}

describe('steelsky rm', () => {
  it('removes an HTML page and static file by URL path via CLI', (t) => {
    const { inputDir, outputDir } = makeOutputFixture(t);

    execFileSync(process.execPath, [cliPath, 'rm', '/about.html', '-i', inputDir, '-o', outputDir]);
    assert.equal(fs.existsSync(path.join(outputDir, 'about.html')), false);
    assert.deepEqual(
      readListing(outputDir).map((e) => e.path),
      ['/posts/post1.html', '/css/site.css'],
    );

    execFileSync(process.execPath, [cliPath, 'rm', 'css/site.css', '-i', inputDir, '-o', outputDir]);
    assert.equal(fs.existsSync(path.join(outputDir, 'css/site.css')), false);
    assert.deepEqual(
      readListing(outputDir).map((e) => e.path),
      ['/posts/post1.html'],
    );
  });

  it('removes a markdown source path mapped to its built HTML output', (t) => {
    const { inputDir, outputDir } = makeOutputFixture(t);

    const result = new SSCore(inputDir, outputDir).remove('content/posts/post1.md');
    assert.equal(result.removedListingEntries, 1);
    assert.equal(result.removedFile, path.join(outputDir, 'posts', 'post1.html'));
    assert.equal(fs.existsSync(path.join(outputDir, 'posts', 'post1.html')), false);
  });

  it('removes directoryIndex pages and prunes the empty directory', (t) => {
    const { inputDir, outputDir } = makeOutputFixture(t, { directoryIndex: true });

    const r1 = new SSCore(inputDir, outputDir).remove('/about/');
    assert.equal(r1.removedListingEntries, 1);
    assert.equal(fs.existsSync(path.join(outputDir, 'about')), false);

    const r2 = new SSCore(inputDir, outputDir).remove('content/posts/post1.md');
    assert.equal(r2.removedListingEntries, 1);
    assert.equal(fs.existsSync(path.join(outputDir, 'posts', 'post1')), false);

    assert.deepEqual(
      readListing(outputDir).map((e) => e.path),
      ['/css/site.css'],
    );
  });

  it('removes listing entry even when file is already absent', (t) => {
    const { inputDir, outputDir } = makeOutputFixture(t);
    fs.unlinkSync(path.join(outputDir, 'about.html'));

    const result = new SSCore(inputDir, outputDir).remove('/about.html');
    assert.equal(result.removedListingEntries, 1);
    assert.equal(result.removedFile, null);
    assert.equal(readListing(outputDir).some((e) => e.path === '/about.html'), false);
  });

  it('removes output file even when listing.json is missing', (t) => {
    const { inputDir, outputDir } = makeOutputFixture(t);
    fs.unlinkSync(path.join(outputDir, 'listing.json'));

    const result = new SSCore(inputDir, outputDir).remove('/about.html');
    assert.equal(result.removedListingEntries, 0);
    assert.equal(fs.existsSync(path.join(outputDir, 'about.html')), false);
  });

  it('rejects path traversal and empty targets', (t) => {
    const { dir, inputDir, outputDir } = makeOutputFixture(t);
    const outsideFile = path.join(dir, 'keep.txt');
    fs.writeFileSync(outsideFile, 'safe');

    assert.throws(() => new SSCore(inputDir, outputDir).remove('../keep.txt'), /Invalid target path/);
    assert.throws(() => new SSCore(inputDir, outputDir).remove(''), /must not be empty/);
    assert.equal(fs.existsSync(outsideFile), true);
  });
});
