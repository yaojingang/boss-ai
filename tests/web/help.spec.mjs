import { test,expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
test('navigates the installed help site and keeps its mobile reading width',async({page})=>{
  await page.goto('file://'+fileURLToPath(new URL('../../apps/web/dist/help/index.html',import.meta.url)));
  await expect(page.getByRole('heading',{level:1,name:'使用文档'})).toBeVisible();
  await page.getByRole('navigation',{name:'文档导航'}).getByRole('link',{name:'系统接入',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Git Webhook',exact:true})).toBeVisible();
  await page.getByRole('navigation',{name:'文档导航'}).getByRole('link',{name:'安装与升级',exact:true}).click();
  const install=page.locator('pre').filter({hasText:'npm run deploy:setup'});
  await expect(install).toBeVisible();await expect(install).toContainText('docker compose up -d --build --wait');
  mkdirSync('.local/help',{recursive:true});await page.screenshot({path:'.local/help/desktop.png',fullPage:true});
  await page.setViewportSize({width:375,height:812});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:'.local/help/mobile.png',fullPage:true});
});
