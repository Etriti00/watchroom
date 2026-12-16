// Renders the extension icons from the web app's favicon, the single source of the brand mark.
// Run after changing apps/web/public/favicon.svg: node scripts/render-icons.ts
//
// 16, 32 and 48 px fill the whole square (toolbar and extension pages). The 128 px icon follows the
// Chrome Web Store rule: 96 px artwork centred with 16 px of transparent padding on each side.
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from '@playwright/test'

const root = join(import.meta.dirname, '..')
const svg = readFileSync(join(root, 'apps/web/public/favicon.svg'), 'utf8')
const outDir = join(root, 'apps/extension/public/icon')

const ICONS: { size: number; artwork: number }[] = [
  { size: 16, artwork: 16 },
  { size: 32, artwork: 32 },
  { size: 48, artwork: 48 },
  { size: 128, artwork: 96 },
]

mkdirSync(outDir, { recursive: true })
const browser = await chromium.launch()
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 })
  for (const { size, artwork } of ICONS) {
    await page.setViewportSize({ width: size, height: size })
    const pad = (size - artwork) / 2
    await page.setContent(
      `<html><body style="margin:0;background:transparent">` +
        // CSS sizes the artwork even if the SVG ever gets its own width and height attributes.
        `<style>svg{width:${artwork}px;height:${artwork}px;display:block}</style>` +
        `<div style="width:${size}px;height:${size}px;padding:${pad}px;box-sizing:border-box">` +
        svg +
        `</div></body></html>`,
    )
    await page.screenshot({ path: join(outDir, `${size}.png`), omitBackground: true })
    console.log(`icon/${size}.png (artwork ${artwork} px)`)
  }
} finally {
  await browser.close()
}
