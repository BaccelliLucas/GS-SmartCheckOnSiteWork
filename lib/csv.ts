import { inflateRawSync } from 'node:zlib'
import * as XLSX from 'xlsx'

export type CsvTable = {
  headers: string[]
  rows: string[][]
}

export function decodeCsv(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1252').decode(bytes)
  }
}

function parseDelimitedText(content: string, delimiter: string, minColumns = 2): CsvTable {
  const records: string[][] = []
  let record: string[] = []
  let field = ''
  let quoted = false

  const normalizedContent = content.replace(/^\uFEFF/, '')

  for (let index = 0; index < normalizedContent.length; index += 1) {
    const character = normalizedContent[index]
    const nextCharacter = normalizedContent[index + 1]

    if (character === '"') {
      if (quoted && nextCharacter === '"') {
        field += '"'
        index += 1
      } else {
        quoted = !quoted
      }
      continue
    }

    if (character === delimiter && !quoted) {
      record.push(field.trim())
      field = ''
      continue
    }

    if ((character === '\n' || character === '\r') && !quoted) {
      if (character === '\r' && nextCharacter === '\n') index += 1
      record.push(field.trim())
      if (record.some(value => value !== '')) records.push(record)
      record = []
      field = ''
      continue
    }

    field += character
  }

  if (field || record.length) {
    record.push(field.trim())
    if (record.some(value => value !== '')) records.push(record)
  }

  if (records.length === 0) throw new Error('O arquivo está vazio.')

  const meaningfulRecords = records.filter((record, index) => !(index === 0 && record.length === 1 && /^sep=./i.test(record[0])))
  const headerIndex = meaningfulRecords.findIndex(record => record.filter(Boolean).length >= minColumns)
  if (headerIndex < 0) throw new Error('Não foi possível identificar o cabeçalho do arquivo.')
  const [headers, ...rows] = meaningfulRecords.slice(headerIndex)
  return { headers: headers.map(header => header.trim()), rows }
}

export function parseSemicolonCsv(content: string): CsvTable {
  return parseDelimitedText(content, ';')
}

function detectDelimiter(content: string) {
  const sample = content.split(/\r?\n/).find(line => line.trim() && !/^sep=./i.test(line.trim())) ?? ''
  const candidates = [';', '\t', ',']
  return candidates.sort((left, right) => sample.split(right).length - sample.split(left).length)[0]
}

// Células de data do Excel usam formatos dependentes da localidade (ex.: o formato padrão aparece como
// dd/mm/aaaa no Excel em português, mas é lido como m/d/yy). Converte o valor real para ISO.
function normalizeDateCells(sheet: XLSX.WorkSheet) {
  const pad = (value: number) => String(value).padStart(2, '0')
  for (const address of Object.keys(sheet)) {
    if (address.startsWith('!')) continue
    const cell = sheet[address] as XLSX.CellObject
    if (cell.t !== 'n' || typeof cell.v !== 'number' || cell.v < 1 || !cell.z || !XLSX.SSF.is_date(cell.z)) continue
    const parsed = XLSX.SSF.parse_date_code(cell.v)
    const date = `${parsed.y}-${pad(parsed.m)}-${pad(parsed.d)}`
    cell.w = parsed.H || parsed.M || parsed.S ? `${date} ${pad(parsed.H)}:${pad(parsed.M)}:${pad(parsed.S)}` : date
  }
}

// Arquivos do ZIP de um XLSX, pelo diretório central (com suporte aos tamanhos ZIP64)
function zipEntries(zip: Buffer) {
  let end = zip.length - 22
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end -= 1
  if (end < 0) throw new Error('Arquivo Excel inválido.')
  const entries = new Map<string, () => Buffer>()
  let offset = zip.readUInt32LE(end + 16)
  for (let index = 0, count = zip.readUInt16LE(end + 10); index < count; index += 1) {
    const method = zip.readUInt16LE(offset + 10)
    let compressedSize = zip.readUInt32LE(offset + 20)
    let uncompressedSize = zip.readUInt32LE(offset + 24)
    const nameLength = zip.readUInt16LE(offset + 28)
    const extraLength = zip.readUInt16LE(offset + 30)
    const commentLength = zip.readUInt16LE(offset + 32)
    let localOffset = zip.readUInt32LE(offset + 42)
    const name = zip.toString('utf8', offset + 46, offset + 46 + nameLength)
    for (let extra = offset + 46 + nameLength, extraEnd = extra + extraLength; extra + 4 <= extraEnd; extra += 4 + zip.readUInt16LE(extra + 2)) {
      if (zip.readUInt16LE(extra) !== 0x0001) continue
      let field = extra + 4
      if (uncompressedSize === 0xffffffff) { uncompressedSize = Number(zip.readBigUInt64LE(field)); field += 8 }
      if (compressedSize === 0xffffffff) { compressedSize = Number(zip.readBigUInt64LE(field)); field += 8 }
      if (localOffset === 0xffffffff) localOffset = Number(zip.readBigUInt64LE(field))
    }
    entries.set(name, () => {
      const start = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28)
      const data = zip.subarray(start, start + compressedSize)
      return method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(uncompressedSize, 1) })
    })
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

function decodeXml(value: string) {
  return value.replace(/&(lt|gt|amp|quot|apos|#x[0-9a-f]+|#\d+);/gi, (_, entity: string) => {
    const named: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }
    if (named[entity.toLowerCase()]) return named[entity.toLowerCase()]
    return String.fromCodePoint(entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1)))
  })
}

function xmlText(xml: string) {
  return decodeXml([...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(match => match[1]).join(''))
}

function columnIndex(reference: string) {
  let index = 0
  for (const letter of reference.replace(/\d+$/, '')) index = index * 26 + letter.charCodeAt(0) - 64
  return index - 1
}

// Planilhas muito grandes (ex.: Expenses - bTravel do ano, com centenas de MB de XML) passam do tamanho máximo de
// texto do Node e o SheetJS as descarta. Aqui o XML da primeira aba fica em um Buffer e é lido linha a linha.
function parseLargeWorkbook(buffer: ArrayBuffer, minColumns: number): CsvTable {
  const entries = zipEntries(Buffer.from(buffer))
  const readText = (name: string) => entries.get(name)?.().toString('utf8') ?? ''
  const firstSheetId = readText('xl/workbook.xml').match(/<sheet\b[^>]*\br:id="([^"]+)"/)?.[1]
  const target = [...readText('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b[^>]*>/g)].map(match => match[0]).find(tag => tag.includes(`Id="${firstSheetId}"`))?.match(/Target="([^"]+)"/)?.[1]
  const sheetPath = target ? (target.startsWith('/') ? target.slice(1) : `xl/${target}`) : 'xl/worksheets/sheet1.xml'
  const sheet = entries.get(sheetPath)?.()
  if (!sheet) throw new Error('Nenhuma planilha com dados foi encontrada no arquivo Excel.')

  const sharedStrings = [...readText('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(match => xmlText(match[1]))
  const styles = readText('xl/styles.xml')
  const customFormats = new Map([...styles.matchAll(/<numFmt\b[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g)].map(match => [Number(match[1]), decodeXml(match[2])]))
  const cellFormats = [...(styles.match(/<cellXfs\b[\s\S]*?<\/cellXfs>/)?.[0] ?? '').matchAll(/<xf\b[^>]*>/g)].map(match => {
    const id = Number(match[0].match(/numFmtId="(\d+)"/)?.[1] ?? 0)
    return customFormats.get(id) ?? id
  })
  const pad = (value: number) => String(value).padStart(2, '0')
  const numberText = (value: string, style: number) => {
    const number = Number(value)
    const format = cellFormats[style] ?? 0
    if (!Number.isFinite(number)) return value
    if (number >= 1 && XLSX.SSF.is_date(typeof format === 'number' ? XLSX.SSF.get_table()[format] ?? 'General' : format)) {
      const parsed = XLSX.SSF.parse_date_code(number)
      const date = `${parsed.y}-${pad(parsed.m)}-${pad(parsed.d)}`
      return parsed.H || parsed.M || parsed.S ? `${date} ${pad(parsed.H)}:${pad(parsed.M)}:${pad(parsed.S)}` : date
    }
    try {
      return XLSX.SSF.format(format, number)
    } catch {
      return String(number)
    }
  }

  const records: string[][] = []
  const rowEnd = Buffer.from('</row>')
  for (let start = sheet.indexOf('<sheetData'), end = sheet.indexOf(rowEnd, start); start >= 0 && end >= 0; start = end + rowEnd.length, end = sheet.indexOf(rowEnd, start)) {
    const row: string[] = []
    for (const cell of sheet.toString('utf8', start, end).matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attributes = cell[1]
      const content = cell[2] ?? ''
      const reference = attributes.match(/\br="([A-Z]+)\d*"/)?.[1]
      const type = attributes.match(/\bt="([^"]+)"/)?.[1]
      const rawValue = decodeXml(content.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? '')
      const value = type === 'inlineStr' ? xmlText(content)
        : type === 's' ? sharedStrings[Number(rawValue)] ?? ''
        : type === 'b' ? (rawValue === '1' ? 'TRUE' : 'FALSE')
        : type === 'str' || type === 'e' || rawValue === '' ? rawValue
        : numberText(rawValue, Number(attributes.match(/\bs="(\d+)"/)?.[1] ?? 0))
      const index = reference ? columnIndex(reference) : row.length
      while (row.length < index) row.push('')
      row[index] = value.trim()
    }
    if (row.some(Boolean)) records.push(row)
  }
  const headerIndex = records.findIndex(record => record.filter(Boolean).length >= minColumns)
  if (headerIndex < 0) throw new Error('Nenhuma planilha com dados foi encontrada no arquivo Excel.')
  const [headers, ...rows] = records.slice(headerIndex)
  return { headers, rows }
}

function parseWorkbook(buffer: ArrayBuffer, minColumns = 2): CsvTable {
  const workbook = XLSX.read(new Uint8Array(buffer), { type: 'array', raw: false, cellDates: false, cellNF: true })
  // Aba que o SheetJS não conseguiu ler por ser grande demais
  if (workbook.SheetNames.some(sheetName => !workbook.Sheets[sheetName])) return parseLargeWorkbook(buffer, minColumns)
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName]
    normalizeDateCells(sheet)
    const records = XLSX.utils.sheet_to_json<(string | number | boolean)[]>(sheet, {
      header: 1,
      defval: '',
      raw: false,
      blankrows: false,
    }).map(row => row.map(value => String(value).trim()))
    const headerIndex = records.findIndex(record => record.filter(Boolean).length >= minColumns)
    if (headerIndex < 0) continue
    const [headers, ...rows] = records.slice(headerIndex)
    return { headers, rows: rows.filter(row => row.some(Boolean)) }
  }
  throw new Error('Nenhuma planilha com dados foi encontrada no arquivo Excel.')
}

// minColumns: quantas colunas preenchidas a linha de cabeçalho precisa ter (1 para listas simples, como a de exceções)
export function parseUploadedTable(fileName: string, buffer: ArrayBuffer, minColumns = 2): CsvTable {
  const extension = fileName.toLowerCase().split('.').pop()
  if (extension === 'xlsx' || extension === 'xls') return parseWorkbook(buffer, minColumns)
  if (extension === 'csv' || extension === 'txt') {
    const content = decodeCsv(buffer)
    return parseDelimitedText(content, detectDelimiter(content), minColumns)
  }
  throw new Error(`Formato não suportado em ${fileName}. Utilize XLSX, XLS, CSV ou TXT.`)
}

export function normalizeHeader(value: string) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function findColumn(headers: string[], expected: string, occurrence: 'first' | 'last' = 'first') {
  const normalizedExpected = normalizeHeader(expected)
  const matchingIndexes = headers
    .map((header, index) => normalizeHeader(header) === normalizedExpected ? index : -1)
    .filter(index => index >= 0)

  if (matchingIndexes.length === 0) return -1
  return occurrence === 'last' ? matchingIndexes.at(-1)! : matchingIndexes[0]
}

export function requireColumns(headers: string[], columns: string[]) {
  const missing = columns.filter(column => findColumn(headers, column) < 0)
  if (missing.length) throw new Error(`Colunas obrigatórias não encontradas: ${missing.join(', ')}`)
}

export function rowValue(row: string[], headers: string[], column: string, occurrence: 'first' | 'last' = 'first') {
  const index = findColumn(headers, column, occurrence)
  return index >= 0 ? (row[index] ?? '').trim() : ''
}

export function rowObject(headers: string[], row: string[]) {
  const occurrences = new Map<string, number>()
  return Object.fromEntries(headers.map((header, index) => {
    const count = (occurrences.get(header) ?? 0) + 1
    occurrences.set(header, count)
    const key = count === 1 ? header : `${header} (${count})`
    return [key, row[index] ?? '']
  }))
}
