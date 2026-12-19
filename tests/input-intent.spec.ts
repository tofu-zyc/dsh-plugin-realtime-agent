import { describe, expect, it } from 'vitest'
import { classifyInputChange, extractSearchQuery, isNegatedStopPhrase, stripLeadingCorrection } from '../src/input-intent.ts'

describe('input-intent classification', () => {
  it('ignores identical text and treats an emptied draft as cancel', () => {
    expect(classifyInputChange('搜索 ACL', '搜索 ACL', { final: true })).toMatchObject({ kind: 'ignored', revisionBump: false, intentEpochBump: false })
    expect(classifyInputChange('搜索 ACL', '', { final: false })).toMatchObject({ kind: 'cancel', intentEpochBump: true })
  })

  it('refines compatible text without bumping the intent epoch', () => {
    expect(classifyInputChange('打开', '打开浏览器', { final: false })).toMatchObject({ kind: 'refine', revisionBump: true, intentEpochBump: false })
    expect(classifyInputChange('搜索', '搜索 ACL', { final: false })).toMatchObject({ kind: 'refine', revisionBump: true, intentEpochBump: false })
    expect(classifyInputChange('搜索 ACL', '搜索 EMNLP', { final: false })).toMatchObject({ kind: 'refine', intentEpochBump: false })
    expect(classifyInputChange('搜索 ACL', '搜索 EMNLP', { final: true })).toMatchObject({ kind: 'refine', intentEpochBump: false })
  })

  it('bumps the intent epoch on explicit corrections, cancellations and a different final instruction', () => {
    expect(classifyInputChange('搜索 ACL', '不对，搜索 EMNLP', { final: false })).toMatchObject({ kind: 'replace', intentEpochBump: true })
    expect(classifyInputChange('搜索 ACL', '不对，EMNLP', { final: false })).toMatchObject({ kind: 'replace', intentEpochBump: true })
    expect(classifyInputChange('搜索 ACL', '算了，打开 Steam', { final: false })).toMatchObject({ kind: 'cancel', intentEpochBump: true })
    expect(classifyInputChange('打开浏览器', '打开 Steam', { final: true })).toMatchObject({ kind: 'replace', intentEpochBump: true })
  })

  it('detects negated stop phrases and never cancels on them', () => {
    for (const text of ['不要停止录制', "don't stop recording", '不用暂停', 'do not stop']) {
      expect(isNegatedStopPhrase(text), text).toBe(true)
      expect(classifyInputChange('打开浏览器', text, { final: true }).intentEpochBump, text).toBe(false)
    }
    expect(isNegatedStopPhrase('停止')).toBe(false)
    expect(classifyInputChange('打开浏览器', '停止录制', { final: false })).toMatchObject({ kind: 'refine', intentEpochBump: false })
  })

  it('extracts the search query from refinements and corrections', () => {
    expect(extractSearchQuery('再搜索 ACL')).toBe('ACL')
    expect(extractSearchQuery('搜索 EMNLP', 'ACL', true)).toBe('EMNLP')
    expect(extractSearchQuery('不对，EMNLP', 'ACL', true)).toBe('EMNLP')
    expect(extractSearchQuery('不对，搜 EMNLP', 'ACL', true)).toBe('EMNLP')
    expect(stripLeadingCorrection('不对，搜索 EMNLP')).toBe('EMNLP')
  })
})
