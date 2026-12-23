import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { renderEmail } from '../apps/api/src/email.ts';

const api = createRequire(new URL('../apps/api/package.json', import.meta.url));
const site = createRequire(new URL('../apps/site/package.json', import.meta.url));

test('ORGFOLD-165: the email parser extracts text from deeply nested documents', () => {
  const renderer = createRequire(api.resolve('@react-email/render'));
  const converter = createRequire(renderer.resolve('html-to-text'));
  const { parseDocument, DomUtils } = converter('htmlparser2');
  const document = parseDocument(
    `${'<div>'.repeat(20_000)}Caf&eacute; &amp; tea${'</div>'.repeat(20_000)}`,
  );
  assert.equal(DomUtils.textContent(document), 'Café & tea');
});

test('ORGFOLD-165: invitation mail preserves escaped HTML and readable plain text', async () => {
  const mail = await renderEmail('invitation', 'en', 'https://app.example.com', {
    inviter: 'Alice & Bob',
    org: 'Café <Team>',
  });
  assert.match(mail.html, /Café &lt;Team&gt;/);
  assert.match(mail.text, /Café <Team>/);
  assert.match(mail.text, /Alice & Bob/);
});

test('ORGFOLD-165: Astro SVG optimization still inlines matching styles', () => {
  const { optimize } = createRequire(site.resolve('astro'))('svgo');
  const result = optimize(
    '<svg xmlns="http://www.w3.org/2000/svg"><style>.icon{fill:red}</style><rect class="icon" width="10" height="10"/></svg>',
  );
  assert.match(result.data, /style="fill:red"/);
  assert.doesNotMatch(result.data, /<style|class=/);
});
