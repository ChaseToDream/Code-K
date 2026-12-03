import { describe, expect, it } from 'vitest'
import { escapeCsvCell } from './export'

describe('escapeCsvCell', () => {
  it('quotes cells and doubles embedded quotes', () => {
    expect(escapeCsvCell('a"b')).toBe('"a""b"')
    expect(escapeCsvCell('src/App.tsx')).toBe('"src/App.tsx"')
  })

  it('neutralizes formula prefixes for text columns', () => {
    expect(escapeCsvCell('=SUM(A1)')).toBe('"\'=SUM(A1)"')
    expect(escapeCsvCell('+1')).toBe('"\'+1"')
    expect(escapeCsvCell('-x')).toBe('"\'-x"')
    expect(escapeCsvCell('@cmd')).toBe('"\'@cmd"')
  })

  it('keeps numeric columns untouched when formula guard is off', () => {
    expect(escapeCsvCell('-1.23', false)).toBe('"-1.23"')
  })
})
