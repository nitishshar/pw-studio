import { Given, When, Then } from '@cucumber/cucumber';
import { PwCraftWorld } from 'pw-craft';

Given('the user is on the {string} page', async function(this: PwCraftWorld, relativeUrl: string) {
  await this.nav.goto(`https://timesofindia.indiatimes.com${relativeUrl}`);
  await this.smart.forPageReady({ timeout: 120_000 });
});

When('the user clicks the link labeled {string}', async function(this: PwCraftWorld, linkText: string) {
  const link = await this.find.byText(linkText);
  await this.action.click(link);
  await this.smart.forDomStability(3000);
});

When('the user clicks the link with name {string}', async function(this: PwCraftWorld, roleName: string) {
  const link = await this.find.byRole('link', { name: roleName });
  await this.action.click(link);
  await this.smart.forDomStability(3000);
});

Then('the page heading should contain {string}', async function(this: PwCraftWorld, expectedText: string) {
  const heading = await this.find.byRole('heading', { level: 1 });
  await this.assert.textContains(heading, expectedText);
});
