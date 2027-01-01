export function collect(rows: string[], validate: (value: string) => boolean) {
  const unique = new Set<string>()
  let invalid = 0
  let duplicates = 0
  for (const value of rows) {
    const addr = value.trim()
    if (!addr) continue
    if (!validate(addr)) {
      invalid++
      continue
    }
    const index = addr.lastIndexOf('@')
    const clean = addr.slice(0, index) + addr.slice(index).toLowerCase()
    if (unique.has(clean)) duplicates++
    unique.add(clean)
  }
  return { recipients: [...unique], invalid, duplicates }
}
