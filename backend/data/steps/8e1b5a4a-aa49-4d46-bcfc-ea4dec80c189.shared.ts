When('the user clicks the link labeled {string}', async function(this: PwCraftWorld, linkText: string) {
  const link = await this.find.byText(linkText);
  await this.action.click(link);
  await this.smart.forDomStability(3000);
});

Then('the page heading should contain {string}', async function(this: PwCraftWorld, expectedText: string) {
  const heading = await this.find.byRole('heading', { level: 1 });
  await this.assert.textContains(heading, expectedText);
});
