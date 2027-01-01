import { test, expect } from '@playwright/test';

test('an administrator resets a password, and that person must choose their own before continuing', async ({ page, browser, baseURL }) => {
  const signIn = async (target, email, password) => {
    await target.goto(`${baseURL}/login`);
    await target.getByLabel('Email address').fill(email);
    await target.getByLabel('Password').fill(password);
    await target.getByRole('button', { name: 'Sign in' }).click();
    await expect(target).not.toHaveURL(/login/);
  };
  await signIn(page, 'sysadmin@aceiteka.test', 'Demo-Pass-2026');
  await page.goto('/accounts');
  page.on('dialog', (dialog) => dialog.accept());
  await page.getByRole('row', { name: /examiners@aceiteka\.test/ }).getByRole('button', { name: 'Reset password' }).click();
  await expect(page.getByText('Password reset for examiners@aceiteka.test')).toBeVisible();
  const oneTime = await page.locator('code').innerText();

  const person = await (await browser.newContext()).newPage();
  await signIn(person, 'examiners@aceiteka.test', oneTime);
  await expect(person).toHaveURL(/change-password/);
  await person.getByLabel('Current password').fill(oneTime);
  await person.getByLabel('New password', { exact: true }).fill('Demo-Pass-2026');
  await person.getByLabel('Type the new password again').fill('Demo-Pass-2026');
  await person.getByRole('button', { name: 'Change password' }).click();
  await expect(person.getByText('Your password has been changed.')).toBeVisible();
  await person.goto(`${baseURL}/examiners`);
  await expect(person.getByRole('heading', { name: 'Recommended Examiners' })).toBeVisible();
});
