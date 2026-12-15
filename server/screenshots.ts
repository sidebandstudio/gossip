import { crc32 } from 'node:zlib'
import { z } from 'zod'
import { screenshotLimits as limits, type Screenshot } from '../model.ts'
import { db, id, Problem } from './db.ts'

db.exec(`
  CREATE TABLE IF NOT EXISTS screenshots (
    id INTEGER PRIMARY KEY, topic INTEGER NOT NULL REFERENCES topics, reply INTEGER REFERENCES replies,
    width INTEGER NOT NULL, height INTEGER NOT NULL, alt TEXT NOT NULL, png BLOB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS images_by_message ON screenshots(topic,reply);
  CREATE TABLE IF NOT EXISTS screenshot_pins (
    reply INTEGER PRIMARY KEY REFERENCES replies, image INTEGER NOT NULL REFERENCES screenshots,
    x REAL NOT NULL, y REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pins_by_image ON screenshot_pins(image,reply);
`)

const signature = Buffer.from('89504e470d0a1a0a', 'hex')
const depths: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }
const upload = z.object({ png: z.string().max(limits.bytes * 4 / 3), alt: z.string().trim().max(limits.alt).default('') })
export const images = z.array(upload).max(limits.images).transform(files => {
  let remaining = limits.bytes
  return files.map(({ png, alt }) => {
    const data = Buffer.from(png, 'base64')
    remaining -= data.length
    if (remaining < 0) throw new Problem('Screenshots must fit in 6 MiB total.')
    const invalid = new Problem('Choose a valid PNG screenshot.')
    if (data.length < 57 || !data.subarray(0, 8).equals(signature) || data.toString('base64') !== png ||
        data.readUInt32BE(8) !== 13 || data.toString('latin1', 12, 16) !== 'IHDR') throw invalid
    const width = data.readUInt32BE(16), height = data.readUInt32BE(20)
    if (!width || !height || width > limits.edge || height > limits.edge || width * height > limits.pixels)
      throw new Problem('Use a smaller screenshot.')
    if (!depths[data[25]]?.includes(data[24]) || data[26] || data[27] || data[28] > 1) throw invalid
    // Strip ancillary metadata without inflating user-controlled pixels on the server.
    const parts = [signature]
    let content = false
    for (let i = 8, chunks = 0; i + 12 <= data.length && chunks < 4096; chunks++) {
      const end = i + 8 + data.readUInt32BE(i)
      if (end + 4 > data.length || crc32(data.subarray(i + 4, end)) !== data.readUInt32BE(end)) throw invalid
      const type = data.toString('latin1', i + 4, i + 8)
      if (['IHDR', 'PLTE', 'tRNS', 'sRGB', 'gAMA', 'cHRM', 'IDAT', 'IEND'].includes(type))
        parts.push(data.subarray(i, end + 4))
      else if (!(data[i + 4] & 32) || ['acTL', 'fcTL', 'fdAT'].includes(type)) throw invalid
      if (type === 'IEND') {
        if (!content || end !== i + 8 || end + 4 !== data.length) throw invalid
        return { width, height, alt, data: Buffer.concat(parts) }
      }
      if (type === 'IHDR' && i !== 8) throw invalid
      if (type === 'IDAT' && end > i + 8) content = true
      i = end + 4
    }
    throw invalid
  })
}).optional()

const coordinate = z.number().min(0).max(1)
export const pin = z.object({ image: id, x: coordinate, y: coordinate }).optional()

export function attach(topic: number, files: z.infer<typeof images>, reply?: number, point?: z.infer<typeof pin>) {
  if (point && reply) {
    const saved = db.prepare(`INSERT INTO screenshot_pins(reply,image,x,y)
      SELECT ?,id,?,? FROM screenshots WHERE id=? AND topic=?`).run(reply, point.x, point.y, point.image, topic)
    if (!saved.changes) throw new Problem('Screenshot not found in this thread.', 404)
  }
  if (!files?.length) return
  const insert = db.prepare('INSERT INTO screenshots(topic,reply,width,height,alt,png) VALUES (?,?,?,?,?,?)')
  for (const file of files) insert.run(topic, reply ?? null, file.width, file.height, file.alt, file.data)
}

export function screenshots(topic: number, range?: { first: number; last: number }) {
  return db.prepare(`SELECT id,reply,width,height,alt,(SELECT count(*) FROM screenshot_pins WHERE image=s.id) AS pins
    FROM screenshots s WHERE topic=? ${range ? 'AND (reply IS NULL OR reply BETWEEN ? AND ?)' : ''} ORDER BY id`)
    .all(topic, ...range ? [range.first, range.last] : []) as Screenshot[]
}

export function screenshot(project: number, image: number, offset = 0) {
  const file = db.prepare(`SELECT s.topic,s.reply,s.width,s.height,s.alt,CASE WHEN ?=0 THEN s.png END AS png FROM screenshots s
    JOIN topics t ON t.id=s.topic WHERE s.id=? AND t.project=?`).get(offset, image, project)
  if (!file) throw new Problem('Screenshot not found.', 404)
  return { ...file, png: file.png instanceof Uint8Array ? Buffer.from(file.png.buffer, file.png.byteOffset, file.png.byteLength) : null }
}
