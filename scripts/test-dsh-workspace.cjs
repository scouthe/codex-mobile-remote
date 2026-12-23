const { chromium, expect } = require('@playwright/test')
const fs = require('node:fs/promises')
const base = process.env.DSH_TEST_BASE || 'http://127.0.0.1:4173'

async function main() {
  await fs.mkdir('output/playwright', { recursive: true })
  const browser = await chromium.launch({ headless: true })
  const results = []
  try {
    for (const viewport of [{ width: 320, height: 812 }, { width: 375, height: 812 }, { width: 768, height: 1024 }, { width: 1280, height: 900 }]) for (const theme of ['light', 'dark']) {
      const context = await browser.newContext({ viewport, colorScheme: theme, isMobile: viewport.width < 768, hasTouch: viewport.width < 768 })
      const page = await context.newPage(), errors = [], calls = [], sockets = []
      async function switchTool(value) {
        const picker = page.locator('.content-header .workspace-tool-compact')
        await picker.locator('.composer-dropdown-trigger').click()
        await picker.locator('.composer-dropdown-option', { hasText: value }).click()
      }
      await page.addInitScript(theme => localStorage.setItem('codex-web-local.dark-mode.v1', theme), theme)
      page.on('pageerror', error => errors.push(error.message))
      page.on('request', request => {
        const url = new URL(request.url())
        if (/^\/(agent-api|dsh-api)\//.test(url.pathname)) calls.push(url.pathname)
        expect(url.port).not.toBe('8080')
        expect(url.searchParams.has('token')).toBe(false)
      })
      page.on('websocket', socket => {
        if (!new URL(socket.url()).pathname.startsWith('/dsh/')) return
        const row = { path: new URL(socket.url()).pathname, closed: false }
        sockets.push(row); socket.on('close', () => { row.closed = true })
      })
      try {
        const started = Date.now()
        await page.goto(base + '/#/dsh')
        await expect(page.locator('.dsh-frame')).toBeVisible()
        const frame = page.frameLocator('.dsh-frame')
        await expect(frame.locator('textarea,[contenteditable="true"]').first()).toBeVisible({ timeout: 45000 })
        const nativeFrame = await (await page.locator('.dsh-frame').elementHandle()).contentFrame()
        expect(await nativeFrame.title()).toBe('DeepSeek Harness')
        await expect.poll(() => sockets.some(row => row.path === '/dsh/api/remote.mux')).toBe(true)
        const readyMs = Date.now() - started
        let mobileGeometry
        if (viewport.width < 768) {
          // The native desktop rail used to consume 56px on phones. Opening
          // it squeezed the conversation into the remaining 95px instead of
          // displaying a drawer over a full-width conversation.
          await expect.poll(() => frame.locator('[data-dsh-center-col]').evaluate(element => element.getBoundingClientRect().x)).toBe(0)
          const sidebarToggle = page.getByRole('button', { name: 'DSH 侧边栏', exact: true })
          await expect(sidebarToggle).toBeEnabled()
          await sidebarToggle.click()
          await expect(sidebarToggle).toHaveAttribute('aria-expanded', 'true')
          await expect(frame.getByRole('button', { name: /^(Collapse sidebar|收起侧边栏)$/ })).toBeVisible()
          expect(await frame.locator('[data-dsh-center-col]').evaluate(element => element.getBoundingClientRect().width)).toBe(viewport.width)
          expect(await frame.locator('[data-dsh-center-col]').evaluate(element => element.inert)).toBe(true)
          await frame.getByRole('button', { name: '关闭 DSH 侧边栏', exact: true }).click({ position: { x: viewport.width - 5, y: 100 } })
          await expect(sidebarToggle).toHaveAttribute('aria-expanded', 'false')
          await expect(frame.locator('[data-codex-dsh-sidebar]')).not.toBeVisible()
          const card = await frame.locator('[data-composer-card]').boundingBox()
          expect(card.width).toBeGreaterThanOrEqual(viewport.width - 36)
          expect(card.height).toBeLessThanOrEqual(110)
          const input = frame.locator('[data-composer-input]')
          await expect(input).toBeVisible()
          await input.fill(Array.from({ length: 15 }, (_, index) => `布局验证 ${index}`).join('\n'))
          expect(await frame.locator('[data-input-scroll]').evaluate(element => element.getBoundingClientRect().height)).toBeLessThanOrEqual(161)
          await input.fill('')
          await sidebarToggle.click()
          await page.keyboard.press('Escape')
          await expect(sidebarToggle).toHaveAttribute('aria-expanded', 'false')
          await sidebarToggle.click()
          await page.setViewportSize({ width: 1280, height: 900 })
          await expect.poll(() => frame.locator('[data-dsh-center-col]').evaluate(element => element.inert)).toBe(false)
          expect(await frame.locator('[data-codex-dsh-sidebar]').evaluate(element => getComputedStyle(element).position)).not.toBe('absolute')
          await page.setViewportSize(viewport)
          // DSH can collapse its native sidebar on the breakpoint change.
          // Wait for its ResizeObserver/rAF update before inspecting state.
          await frame.locator('[data-codex-dsh-frame]').evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
          if (await sidebarToggle.getAttribute('aria-expanded') === 'true') await sidebarToggle.click()
          await expect(sidebarToggle).toHaveAttribute('aria-expanded', 'false')
          expect(await frame.locator('[data-dsh-center-col]').evaluate(element => element.inert)).toBe(false)
          mobileGeometry = { conversationWidth: viewport.width, cardWidth: card.width, cardHeight: card.height, desktopResizeRestoresFocus: true, multilineInput: true }
        }
        await expect(page.locator('.agent-sidebar,.agent-composer,.desktop-sidebar,.dsh-toolbar')).toHaveCount(0)
        expect(calls.filter(path => path.startsWith('/agent-api/'))).toHaveLength(0)
        expect(calls.filter(path => path === '/dsh-api/status')).toHaveLength(1)
        const outer = await page.locator('.dsh-native-workspace').evaluate(element => {
          const canvas = document.createElement('canvas'), context = canvas.getContext('2d')
          context.fillStyle = getComputedStyle(element.querySelector('.content-header')).backgroundColor
          context.fillRect(0, 0, 1, 1)
          return {
          width: element.getBoundingClientRect().width,
          height: element.getBoundingClientRect().height,
          frame: element.querySelector('iframe').getBoundingClientRect().height,
          overflow: document.documentElement.scrollWidth > innerWidth + 1,
          headerColor: [...context.getImageData(0, 0, 1, 1).data],
          }
        })
        expect(outer.width).toBe(viewport.width)
        expect(outer.frame).toBeGreaterThan(viewport.height - 120)
        expect(outer.overflow).toBe(false)
        if (theme === 'dark') expect(Math.max(...outer.headerColor.slice(0, 3))).toBeLessThan(64)
        else expect(Math.min(...outer.headerColor.slice(0, 3))).toBeGreaterThan(240)
        await page.getByRole('button', { name: '更多 DSH 操作', exact: true }).click()
        await expect(page.getByRole('link', { name: '独立打开 ↗', exact: true })).toHaveAttribute('href', '/dsh/')
        await page.getByRole('button', { name: '更多 DSH 操作', exact: true }).click()
        await page.waitForTimeout(2200)
        const screenshot = `output/playwright/dsh-embedded-${viewport.width}-${theme}.png`
        await page.screenshot({ path: screenshot, fullPage: true })
        if (viewport.width === 1280 && theme === 'light') {
          await page.getByRole('button', { name: '更多 DSH 操作', exact: true }).click()
          await page.getByRole('button', { name: '重新加载', exact: true }).click()
          await expect(frame.locator('textarea,[contenteditable="true"]').first()).toBeVisible({ timeout: 45000 })
          expect(calls.filter(path => path === '/dsh-api/status')).toHaveLength(2)
          await page.goto(base + '/#/dsh/session/00000000-0000-4000-a000-000000000071')
          await expect(page).toHaveURL(/#\/dsh$/)
          await page.goto(base + '/#/dsh/native')
          await expect(page).toHaveURL(/#\/dsh$/)
        }
        expect(errors).toEqual([])
        await switchTool('Codex')
        await expect(page.locator('.dsh-frame')).toHaveCount(0)
        await expect.poll(() => sockets.every(row => row.closed), { timeout: 10000 }).toBe(true)
        expect(calls.filter(path => path.startsWith('/agent-api/'))).toHaveLength(0)
        results.push({ url: base + '/#/dsh', viewport, theme, readyMs, mobileGeometry, acpRequests: 0, outer, socketsClosedOnLeave: true, modelPrompts: 0, errors, screenshot })
      } finally { await context.close() }
    }
    // Explicit offline/retry fixture. It does not contact or modify the native engine.
    const page = await browser.newPage({ viewport: { width: 375, height: 812 } })
    let attempts = 0
    await page.route('**/dsh-api/status', route => route.fulfill({ json: ++attempts === 1 ? { available: false, message: '测试服务离线' } : { available: true, message: '' } }))
    await page.route('**/dsh/', route => route.fulfill({ contentType: 'text/html', body: '<textarea aria-label="原生输入框"></textarea>' }))
    await page.goto(base + '/#/dsh')
    await expect(page.getByRole('alert')).toContainText('测试服务离线')
    await expect(page.locator('.dsh-frame')).toHaveCount(0)
    await page.getByRole('button', { name: '重试', exact: true }).click()
    await expect(page.frameLocator('.dsh-frame').getByRole('textbox', { name: '原生输入框' })).toBeVisible()
    expect(attempts).toBe(2)
    await page.close()
    await fs.writeFile('output/playwright/dsh-embedded-results.json', JSON.stringify({ results, unavailableRetry: true }, null, 2))
    console.log(JSON.stringify({ results, unavailableRetry: true }, null, 2))
  } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exit(1) })
