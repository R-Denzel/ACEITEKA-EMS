import { test, expect } from '@playwright/test';

async function signIn(page, email) {
  await page.goto('/login');
  await page.getByLabel('Email address').fill(email);
  await page.getByLabel('Password').fill('Demo-Pass-2026');
  await page.getByRole('button', { name: 'Sign in' }).click({ force: true });
  await expect(page).not.toHaveURL(/\/login$/, { timeout: 20000 });
}

// A one-page PDF. Readers rebuild the missing cross-reference table.
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<<>>>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');

test('a manager shares an exam with a school, and the school sees it only after accepting the terms', async ({ page, browser }) => {
  const room = `Mock papers ${Date.now()}`;
  await signIn(page, 'examadmin@aceiteka.test');
  await page.getByRole('link', { name: 'Data Rooms' }).first().click();
  await expect(page.getByRole('heading', { name: 'Exam papers and marking guides' })).toBeVisible();
  await page.getByRole('button', { name: 'Create a data room' }).click();
  await page.getByLabel('Room name *').fill(room);
  await page.getByRole('button', { name: 'Create room' }).click();
  await expect(page.getByRole('heading', { name: room })).toBeVisible();

  await page.getByRole('button', { name: 'Add a document' }).click();
  await page.getByLabel('Title *').fill('Mathematics Paper 1');
  await page.getByLabel('File *').setInputFiles({ name: 'math-p1.pdf', mimeType: 'application/pdf', buffer: PDF });
  await page.getByRole('button', { name: 'Add document', exact: true }).click();
  await expect(page.getByText('Document added.')).toBeVisible();

  await page.getByLabel('Find a person').fill('St. Mary');
  const person = page.getByLabel('Person *');
  await expect(person.locator('option', { hasText: 'St. Mary Administrator' })).toHaveCount(1);
  await person.selectOption({ label: 'St. Mary Administrator (St. Mary Secondary School)' });
  await page.getByRole('button', { name: 'Give access' }).click();
  await expect(page.getByText(/^Access given\./)).toBeVisible();

  const school = await (await browser.newContext()).newPage();
  await signIn(school, 'school1@aceiteka.test');
  await school.goto('/data-rooms');
  await school.getByRole('heading', { name: room }).click();
  await expect(school.getByText('Mathematics Paper 1')).toHaveCount(0);
  await school.getByRole('button', { name: 'I accept, show the documents' }).click();
  await expect(school.getByText('Mathematics Paper 1')).toBeVisible();
  await expect(school.getByRole('button', { name: 'Download' })).toHaveCount(0);
  await school.getByRole('button', { name: 'View' }).click();
  await expect(school.getByRole('dialog', { name: 'Mathematics Paper 1' })).toBeVisible();

  await page.reload();
  await expect(page.getByText('Viewed Mathematics Paper 1')).toBeVisible();
  await page.getByLabel('Reason for locking').fill('Suspected leak');
  await page.getByRole('button', { name: 'Lock room now' }).click();
  await expect(page.getByText('Room locked.')).toBeVisible();
  await school.reload();
  await expect(school.getByText('This data room is locked.')).toBeVisible();
  await expect(school.getByRole('button', { name: 'View' })).toHaveCount(0);
});
