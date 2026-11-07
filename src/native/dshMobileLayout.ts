import styles from './dshMobileLayout.css?inline'

const TOGGLE = [
  'button[aria-label="Open sidebar"]', 'button[aria-label="Collapse sidebar"]',
  'button[aria-label="打开侧边栏"]', 'button[aria-label="收起侧边栏"]',
].join(',')

/** Adapt the same-origin embedded document without changing DSH on disk. */
export function installDshMobileLayout(document: Document, onState: (ready: boolean, open: boolean) => void) {
  const view = document.defaultView
  if (!view) return { toggleSidebar() {}, dispose() {} }
  const media = view.matchMedia('(max-width: 767px)')
  const style = document.createElement('style')
  style.dataset.codexDshMobile = ''
  style.textContent = styles
  document.head.appendChild(style)

  let frame: HTMLElement | null = null
  let sidebar: HTMLElement | null = null
  let center: HTMLElement | null = null
  let originalInert = false
  const backdrop = document.createElement('button')
  backdrop.type = 'button'
  backdrop.dataset.codexDshBackdrop = ''
  backdrop.setAttribute('aria-label', '关闭 DSH 侧边栏')

  function toggleSidebar() { sidebar?.querySelector<HTMLButtonElement>(TOGGLE)?.click() }
  function sync() {
    const open = !!frame && !frame.hasAttribute('data-sidebar-collapsed')
    if (center) center.inert = originalInert || media.matches && open
    onState(!!frame, media.matches && open)
  }
  function close() {
    if (media.matches && frame && !frame.hasAttribute('data-sidebar-collapsed')) toggleSidebar()
  }
  function onKey(event: KeyboardEvent) {
    if (event.key === 'Escape' && media.matches && frame && !frame.hasAttribute('data-sidebar-collapsed')) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }
  const frameObserver = new MutationObserver(sync)
  function attach() {
    const nextCenter = document.querySelector<HTMLElement>('[data-dsh-center-col]')
    const nextFrame = nextCenter?.parentElement
    const nextSidebar = nextFrame?.querySelector<HTMLElement>('[data-slot="sidebar"]')?.parentElement
    // If a future native UI changes this contract, keep its original sidebar
    // visible instead of hiding controls that the host cannot toggle.
    if (!nextFrame || !nextSidebar?.querySelector(TOGGLE)) return
    frame = nextFrame; sidebar = nextSidebar; center = nextCenter!
    originalInert = center.inert
    frame.dataset.codexDshFrame = ''
    sidebar.dataset.codexDshSidebar = ''
    frame.appendChild(backdrop)
    bootstrapObserver.disconnect()
    frameObserver.observe(frame, { attributes: true, attributeFilter: ['data-sidebar-collapsed'] })
    sync()
  }
  // iframe.onload can precede React's root. Observe only until the public
  // layout anchors appear, then watch one state attribute, not chat content.
  const bootstrapObserver = new MutationObserver(attach)
  bootstrapObserver.observe(document.body, { childList: true, subtree: true })
  backdrop.addEventListener('click', close)
  document.addEventListener('keydown', onKey, true)
  media.addEventListener('change', sync)
  attach()
  return {
    toggleSidebar,
    dispose() {
      bootstrapObserver.disconnect(); frameObserver.disconnect()
      document.removeEventListener('keydown', onKey, true)
      media.removeEventListener('change', sync)
      backdrop.removeEventListener('click', close)
      backdrop.remove(); style.remove()
      if (center) center.inert = originalInert
      if (frame) delete frame.dataset.codexDshFrame
      if (sidebar) delete sidebar.dataset.codexDshSidebar
      onState(false, false)
    },
  }
}
