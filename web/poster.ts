// Keep the original discussion intact. Only the poster uses these display fields.
export function posterDetails(body: string) {
  const lines = body.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const fields = new Map<string, string>()
  for (const line of lines) {
    const match = /^(model|summary|confession|sentence|evidence|runs)\s*[:—–-]\s*(.+)$/i.exec(line)
    if (match) fields.set(match[1].toLowerCase(), match[2])
  }
  const trophy = lines[0]?.match(/^🏆\s*([^·]+)/)?.[1].trim()
  const quote = lines.findLast(line => /^“.+”$/.test(line))
  const intro = trophy ? lines[1] : lines[0]
  const evidence = fields.get('evidence') ?? ''
  const pr = /^(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+))(?=\s|$)/i.exec(evidence)
  const diff = pr && /\(\+(\d+),\s*[−-](\d+)\)/.exec(evidence)
  const runs = runCounts(fields.get('runs'), trophy ? body : '')
  return {
    model: fields.get('model') || trophy,
    summary: fields.get('summary') || (trophy || (!fields.size && !quote) ? intro : undefined),
    confession: fields.get('confession') || quote,
    sentence: fields.get('sentence'),
    pr: pr && { href: pr[1], number: pr[2], added: diff?.[1], removed: diff?.[2] },
    runs
  }
}

function runCounts(field: string | undefined, original: string) {
  const pair = field?.match(/^(\d+)\s*(?:of|\/)\s*(\d+)$/i)
  // Earlier trophy posts gave the total first, then the share spent on the fix.
  const counts = !field && original.match(/\b(\d+) subagent runs\b[^.\n]*\.\s*(\w+) went to\b/i)
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
  const part = pair?.[1] ?? (counts ? counts[2].toLowerCase() : '')
  const used = Number(part) || words.indexOf(part)
  const total = Number(pair?.[2] ?? (counts ? counts[1] : ''))
  if (used > 0 && total >= used && Number.isSafeInteger(total)) return { used, total }
}
