import { expect } from '@playwright/test';
import { test } from './test.mjs';

test.beforeEach(async ({ context, baseURL }) => {
  await context.route('**/*', (route) => {
    return new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort();
  });
});

async function openFileImport(page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Create new project' }).click();
  const dialog = page.getByRole('dialog', { name: 'New Project' });
  await dialog.getByRole('button', { name: 'Upload File' }).click();
  return dialog;
}

async function expectImportedReader(page, dialog, title, paragraphs) {
  await dialog.getByRole('button', { name: 'Create Project' }).click();
  await expect(page).toHaveURL(/\/project\//);
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible();
  await expect(page.locator('main .space-y-4 > div > p')).toHaveText(paragraphs);
}

test('the picker imports uppercase .TEXT after an unsupported file', async ({ page }) => {
  const dialog = await openFileImport(page);
  const picker = dialog.locator('input[type="file"]');
  await expect(picker).toHaveAttribute('accept', /(?:^|,)\.text(?:,|$)/);

  await picker.setInputFiles({
    name: 'Discarded.invalid',
    mimeType: 'text/plain',
    buffer: Buffer.from('Discarded cobalt.'),
  });
  const alerts = page.getByRole('alert');
  await expect(alerts.filter({ hasText: 'Unsupported file type: .invalid' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Create Project' })).toBeDisabled();
  await expect(dialog.locator('textarea')).toHaveCount(0);

  const paragraphs = ['Retry quartz.', 'Retry amber.'];
  await picker.setInputFiles({
    name: 'Field notes.TEXT',
    mimeType: 'text/plain',
    buffer: Buffer.from(`  ${paragraphs.join('\n\n')}\n`),
  });
  await expect(alerts.filter({ hasText: /Unsupported file type: \.text$|File "Field notes\.TEXT" parsed successfully!/ }))
    .toHaveText('File "Field notes.TEXT" parsed successfully!');
  await expect(dialog.getByLabel('Project Title (optional)')).toHaveValue('Field notes');
  await expect(dialog.locator('textarea')).toHaveValue(paragraphs.join('\n\n'));
  await expectImportedReader(page, dialog, 'Field notes', paragraphs);
});

test('dropping HTML imports each readable part in document order', async ({ page }) => {
  const dialog = await openFileImport(page);
  const html = `<!doctype html><html><head><title>Forest notes</title></head><body>
    Opening birch.
    <nav><p>Navigation cypress.</p></nav>
    <p>Paragraph <em>elm</em>, be<strong>fore</strong>.</p>
    <blockquote>Quote alder.<p>Quoted cedar.</p>Quote willow.</blockquote>
    <ul><li>Parent maple.<ol><li>Child spruce.</li></ol>Parent ash.</li></ul>
    Closing poplar.
  </body></html>`;
  const paragraphs = [
    'Opening birch.',
    'Paragraph elm, before.',
    'Quote alder.',
    'Quoted cedar.',
    'Quote willow.',
    'Parent maple.',
    'Child spruce.',
    'Parent ash.',
    'Closing poplar.',
  ];
  const dataTransfer = await page.evaluateHandle((source) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([source], 'forest.html', { type: 'text/html' }));
    return transfer;
  }, html);
  await dialog.getByText('Drop a file here or click to browse', { exact: true })
    .dispatchEvent('drop', { dataTransfer });
  await dataTransfer.dispose();

  await expect(dialog.getByLabel('Project Title (optional)')).toHaveValue('Forest notes');
  await expect.soft(dialog.locator('textarea')).toHaveValue(paragraphs.join('\n\n'));
  await expectImportedReader(page, dialog, 'Forest notes', paragraphs);
});
