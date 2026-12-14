import { createHash } from 'node:crypto'
import { AppError } from '@techspar/core'
import { AnnotationMode, getDocument, OPS, type PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs'
import type { TextItem } from 'pdfjs-dist/types/src/display/api'

type Glyph = { originalCharCode: number; fontChar: string; unicode: string }

// 旧版 WebKit 打印时，Quartz 用子集编码本身当作部分数字的 Unicode。
// 同一字体里的两个“+”可能分别画出 0 和 +，只能核对实际字形，不能替换字符串。
// 下列各行按 0..9 排序，来自 tests-ts/fixtures/quartz-noto-digits.pdf
// 前五行各自的前十个字形（@fontsource Noto SC 5.3.0，未指定文档语言）。
const digitOutlines: Record<string, string[]> = {
  'NotoSansSCThin-Regular': [
    '3942876657948b26ef703deb', '626a2aa94db4f7d6fe8f0891', 'f7994bf7afcd0effdb21c8bf', 'c9426b7a4edf8e41e4e932e7', '85283e098e49c444cb9f3c8b',
    '4d50782bd23ddd959aacc410', '49fc77e89a5ce99c77caa67f', 'e6f430f790eec68029d603e8', '27b9d5cb6d03fd060e646b3f', 'af6601dca4fe06c5e21ed0dd',
  ],
  'NotoSansSCThin-Medium': [
    '7dad62d71ddce869bd550722', '8b2213cfa12688c8ba2081a3', '5cc969acffc4db0b87261df9', 'b71adc41039c542d5431dc7d', 'b68551cd185f18c9763fa974',
    'ec7b822aec2f346bf98473f7', '6a1a7549158cda4bcd75e946', 'c7f4704a3966beffcff7b917', 'e4ea1ace3d08f4489eb13cf1', 'd7ce8f94e6930177db71ae70',
  ],
  'NotoSansSCThin-Bold': [
    '952f2792df80d384bb0b999b', 'fb0bfec21ab1615b382b52fb', 'cc6db8bc030efdab7bb4983e', '94e1a787ec6ebace482a4284', 'cf08a2f41686dd8fa8a8c350',
    '020627bbc51ef546b74c38d7', 'e82cf9854004b1465a297b7a', '2b0378d74efaa0ed04771506', '87aa8590b1bd7a2fd456d2d3', '4373959c4da2bca728b8559a',
  ],
  'NotoSerifSCExtraLight-Regular': [
    '86dc18c91a61b27222bf1ac7', '3e80625a4231a29d5006614e', '93b87c81aa8b59a3a80c5055', '9ae0c8437bf2529ab6c6235c', '807922d4b41c7ff2facdc61c',
    '352328cf0de7a938c9a2b65c', '016f35153511b2d6ea79c9ec', '5f2499a749ad91ce920a2320', '257dd3c5bc33234879a7031c', '3bdd0199d4ed48d6f18531b9',
  ],
  'NotoSerifSCExtraLight-Bold': [
    'a6c22a0db3084df12f9dbcd1', '266a25feb7b140baa677acaf', 'e88697907d39edc603418562', '83685cef74b519019db3b08b', '05a0aef334a7a6d851d34c5b',
    '6d4814693d4bf3673e2d428a', '02699a9f735916040a5ef24e', 'e72da6b5afaceefaf15febf7', '6dbc144c4e4b82137d7e3464', '99f0bc59f3d3866c264e85e3',
  ],
}

function digitForGlyph(page: PDFPageProxy, fontId: string, glyph: Glyph, outlines: string[]): string | undefined {
  if (glyph.unicode !== String.fromCharCode(glyph.originalCharCode)) return
  const key = `${fontId}_path_${glyph.fontChar}`
  if (!page.commonObjs.has(key)) return
  const path: ArrayLike<number> = page.commonObjs.get(key).path
  // Noto 的 em 为 1000 单位。用半单位坐标统一 PDF.js 的 Float16 / Float32 轮廓。
  const commands = Array.from(path, value => Math.round(value * 2000)).join(',')
  const fingerprint = createHash('sha256').update(commands).digest('hex').slice(0, 24)
  const digit = outlines.indexOf(fingerprint)
  return digit === -1 ? undefined : String(digit)
}

async function restoreQuartzDigits(page: PDFPageProxy, items: TextItem[]) {
  const { fnArray, argsArray } = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE })
  const fonts = new Map<string, { original: string; corrected: string; outlines: string[] }>()
  const digits = new Map<string, string | undefined>()
  const stack: (string | undefined)[] = []
  let fontId: string | undefined
  for (const [i, op] of fnArray.entries()) {
    const args = argsArray[i]
    if (op === OPS.save || op === OPS.paintFormXObjectBegin) stack.push(fontId)
    if (op === OPS.restore || op === OPS.paintFormXObjectEnd) fontId = stack.pop()
    if (op === OPS.setFont) {
      const id: string = args[0]
      fontId = id
      if (!fonts.has(id)) {
        const name = page.commonObjs.get(id).name?.replace(/^[A-Z]{6}\+/, '')
        if (Object.hasOwn(digitOutlines, name)) fonts.set(id, { original: '', corrected: '', outlines: digitOutlines[name] })
      }
    }
    if (op !== OPS.showText || !fontId) continue
    const font = fonts.get(fontId)
    if (!font) continue
    for (const glyph of args[0] as (Glyph | number)[]) {
      if (typeof glyph === 'number' || !glyph.unicode.trim()) continue
      const key = `${fontId}:${glyph.originalCharCode}`
      if (!digits.has(key)) digits.set(key, digitForGlyph(page, fontId, glyph, font.outlines))
      font.original += glyph.unicode
      font.corrected += digits.get(key) ?? glyph.unicode
    }
  }

  // PDF.js 可能按排版插入空白或合并文本块。仅在该字体的完整字符序列对齐时按位置还原。
  for (const [id, font] of fonts) {
    if (font.original === font.corrected) continue
    const runs = items.filter(item => item.fontName === id)
    if (runs.map(run => run.str).join('').replace(/\s/g, '') !== font.original) {
      throw new AppError('PDF 数字字形与文本顺序不一致，无法可靠提取，请从原文重新导出 PDF', 400, 'pdf_text_mismatch')
    }
    let offset = 0
    for (const run of runs) run.str = run.str.replace(/\S/g, () => font.corrected[offset++])
  }
}

export async function extractPdfText(bytes: Uint8Array): Promise<string> {
  // 只读取文本和字形，不解码页面图片。
  const task = getDocument({ data: bytes, disableFontFace: true, maxImageSize: 0 })
  try {
    const document = await task.promise
    const { info } = await document.getMetadata()
    const quartz = 'Producer' in info && typeof info.Producer === 'string' && info.Producer.endsWith('Quartz PDFContext')
    const pages: string[] = []
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      const page = await document.getPage(pageNumber)
      const text = await page.getTextContent()
      const items = text.items.filter((item): item is TextItem => 'str' in item)
      if (quartz && items.length) await restoreQuartzDigits(page, items)
      // 一个中文词可能跨多个字体切片。保留 PDF.js 识别出的真实空格与换行。
      pages.push(items.map(item => item.str + (item.hasEOL ? '\n' : '')).join(''))
      page.cleanup()
    }
    return pages.join('\n')
  } finally {
    await task.destroy()
  }
}
