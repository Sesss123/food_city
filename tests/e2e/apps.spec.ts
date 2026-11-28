import { test, expect } from '@playwright/test';
for (const [port, title] of [[5173, 'Point of sale'], [5174, 'Administration'], [5175, 'Warehouse']] as const) {
    test(`${title} loads and reports API failure honestly`, async ({ page }) => { const exceptions: string[] = []; page.on('pageerror', error => exceptions.push(error.message)); await page.route('**/api/v1/health/ready', route => route.abort()); await page.goto(`http://127.0.0.1:${port}`); await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible(); await page.getByRole('link', { name: 'Check system status' }).click(); await expect(page.getByRole('alert')).toContainText('API unavailable'); expect(exceptions).toEqual([]); });
}
