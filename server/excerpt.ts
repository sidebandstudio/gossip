const size = 4000
const lead = 400

// Positions are in the original text. A search matches where lowercase(text) contains lowercase(q), finds the
// first occurrence starting at or after offset, and returns as nextOffset the start of the first later occurrence
// this excerpt does not show whole, or the text's length when there is none.
export function excerpt(text: string, q: string, offset: number) {
  if (!q) {
    const end = offset + size
    return { body: text.slice(offset, end), offset, nextOffset: end < text.length ? end : null }
  }
  const lower = text.toLowerCase()
  const needle = q.toLowerCase()
  const map = lower.length === text.length ? null : positions(text, lower.length)
  const toLower = (i: number) => map ? map.toLower[i] : i
  const toText = (i: number) => map ? map.toText[i] : i
  const found = lower.indexOf(needle, toLower(Math.min(offset, text.length)))
  if (found < 0) return null
  const match = toText(found)
  const start = Math.max(0, match - lead)
  const end = Math.min(text.length, start + size)
  // An occurrence is whole in this excerpt when its lower-cased end is at or before the excerpt's end.
  const next = lower.indexOf(needle, Math.max(found + 1, toLower(end) - needle.length + 1))
  return { body: text.slice(start, end), offset: start, nextOffset: next < 0 ? text.length : toText(next), match }
}

// Lower-casing one code point at a time gives the same lengths as lower-casing the whole string.
function positions(text: string, lowerLength: number) {
  const toLower = new Int32Array(text.length + 1)
  const toText = new Int32Array(lowerLength + 1)
  const known = new Map<number, number>()
  let at = 0
  for (let i = 0; i < text.length;) {
    const point = text.codePointAt(i)!
    const units = point > 0xffff ? 2 : 1
    let length = point < 0x80 ? units : known.get(point)
    if (length === undefined) known.set(point, length = String.fromCodePoint(point).toLowerCase().length)
    for (let j = 0; j < units; j++) toLower[i + j] = at + (length === units ? j : 0)
    for (let j = 0; j < length; j++) toText[at + j] = i + (length === units ? j : 0)
    i += units
    at += length
  }
  toLower[text.length] = lowerLength
  toText[lowerLength] = text.length
  return { toLower, toText }
}
