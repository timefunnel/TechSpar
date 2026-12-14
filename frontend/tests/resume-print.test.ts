import { expect, spyOn, test } from 'bun:test'
import { exportResumeToBrowserPrint } from '../src/resume/utils/print'

test('prints the resume in a Chinese document so WebKit uses the mapped Noto digits', async () => {
  const preview = document.createElement('div')
  preview.id = 'resume-preview'
  preview.textContent = '金额 12,345.00 元'
  const append = document.body.appendChild.bind(document.body)
  const insert = spyOn(document.body, 'appendChild').mockImplementation(node => {
    const added = append(node)
    if (node instanceof window.HTMLIFrameElement) {
      // happy-dom has no document.images or print dialog. Inspect the document before printing.
      Object.defineProperty(node.contentDocument, 'images', { value: [] })
      node.contentWindow!.requestAnimationFrame = () => 1
    }
    return added
  })
  try {
    await exportResumeToBrowserPrint(preview, 16)
    const printed = document.querySelector('iframe')?.contentDocument
    expect(printed?.documentElement.lang).toBe('zh-CN')
    expect(printed?.getElementById('resume-preview')?.textContent).toBe(preview.textContent)
  } finally {
    insert.mockRestore()
    document.querySelector('iframe')?.remove()
  }
})
