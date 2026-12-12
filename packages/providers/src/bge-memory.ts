import { BertTokenizer } from '@huggingface/transformers'
import definition from './bge-large-zh-v1.5.tokenizer.json'

// BAAI/bge-large-zh-v1.5 tokenizer.json (MIT, Beijing Academy of Artificial Intelligence).
// https://modelscope.cn/models/BAAI/bge-large-zh-v1.5/files
// Original SHA256 7dfbf1966ebf99d471c3796e9b457329d2b2182b817e144f1e904b957745c839 (JSON compacted).
const tokenizer = new BertTokenizer(definition, {
  do_lower_case: true, cls_token: '[CLS]', sep_token: '[SEP]', mask_token: '[MASK]', pad_token: '[PAD]', unk_token: '[UNK]',
})
const budget = 512 - 2 // [CLS] and [SEP]
type Part = { text: string; tokens: number }

function split(text: string): Part[] {
  const tokens = tokenizer.tokenize(text, { add_special_tokens: false }).length
  if (!tokens) throw new Error('Empty BGE memory input')
  if (tokens <= budget) return [{ text, tokens }]

  // Prefer a sentence or paragraph break near the middle. Re-tokenize both halves
  // because a WordPiece boundary can change when a word crosses the cut.
  const chars = Array.from(text)
  const middle = Math.floor(chars.length / 2)
  let cut = middle
  for (let i = 0; i < chars.length / 4; i++) {
    const boundary = [middle - i, middle + i].find(n => /[。！？；.!?;\s]/u.test(chars[n - 1]!))
    if (boundary) { cut = boundary; break }
  }
  return [...split(chars.slice(0, cut).join('').trimEnd()), ...split(chars.slice(cut).join('').trimStart())]
}

export async function embedBgeMemory(
  texts: readonly string[],
  embed: (inputs: string[]) => Promise<number[][]>,
): Promise<number[][]> {
  const groups = texts.map(text => split(text.trim()))
  const parts = groups.flat()
  const vectors = await embed(parts.map(part => part.text))
  const dimension = vectors[0]?.length
  if (!dimension || vectors.length !== parts.length || vectors.some(v => v.length !== dimension || !v.every(Number.isFinite))) {
    throw new Error('Invalid BGE memory embeddings')
  }
  let offset = 0
  return groups.map(group => {
    if (group.length === 1) return vectors[offset++]!
    const sum = new Array<number>(dimension).fill(0)
    for (const { tokens } of group) {
      const vector = vectors[offset++]!
      for (let i = 0; i < dimension; i++) sum[i] += vector[i]! * tokens
    }
    const norm = Math.sqrt(sum.reduce((total, value) => total + value * value, 0))
    if (!Number.isFinite(norm) || norm === 0) throw new Error('Invalid pooled BGE memory embedding')
    return sum.map(value => value / norm)
  })
}
