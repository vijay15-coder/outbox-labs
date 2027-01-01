import Papa from 'papaparse'
import isEmail from 'validator/lib/isEmail.js'

export async function readLeads(file: File) {
  if (file.size > 2_000_000 || !/\.(txt|csv)$/i.test(file.name)) {
    throw new Error('Select a CSV or TXT file up to 2 MB.')
  }
  const text = (await file.text()).replace(/^\uFEFF/, '')
  if (text.includes('\0') || text.includes('\uFFFD')) throw new Error('Upload a UTF-8 text file without binary data.')
  let rows: string[]
  if (/\.txt$/i.test(file.name)) {
    rows = text.split(/[,;\s]+/).filter(Boolean)
  } else {
    const { data, errors } = Papa.parse<string[]>(text, { skipEmptyLines: 'greedy' })
    if (errors.some(error => error.type !== 'Delimiter')) throw new Error('CSV formatting error. Check quotes and separators.')
    const headings = data[0] || []
    const columns = headings.flatMap((v,i) => /^e[-_ ]?mail([ _]address)?$/i.test(v.trim()) ? [i] : [])
    if (columns.length > 1) throw new Error('Keep just one email column in this CSV.')
    if (!columns.length && data.some(row => row.length > 1)) throw new Error('Add an email column header to this CSV.')
    const bad = data.findIndex(row => row.length !== headings.length)
    if (bad >= 0) throw new Error('CSV record ' + (bad+1) + ' has the wrong number of fields.')
    rows = data.slice(columns.length).map(row => row[columns[0] ?? 0])
  }
  if (rows.length > 10000) throw new Error('Please upload at most 10,000 rows.')
  if (!rows.some(row => isEmail(row.trim()))) throw new Error('This list contains no valid email addresses.')
  return rows
}

// Failed or empty replacements invalidate the old file, even with typed addresses.
export async function replacement(file: File) {
  try {
    return { rows: await readLeads(file), error: '' }
  } catch (error) {
    return { rows: [], error: (error as Error).message }
  }
}

export function skipped(rows: string[]) {
  const seen = new Set<string>()
  const issues: string[] = []
  rows.forEach((row,i) => {
    const value = row.trim()
    const at = value.lastIndexOf('@')
    const address = value.slice(0,at) + value.slice(at).toLowerCase()
    if (!isEmail(value)) issues.push('Entry ' + (i+1) + ': invalid or empty address')
    else if (seen.has(address)) issues.push('Entry ' + (i+1) + ': duplicate address')
    else seen.add(address)
  })
  return issues
}
