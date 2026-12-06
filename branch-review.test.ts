import { describe, expect, it } from 'vitest'
import { parseCommits, pathOfPart, splitDiff, summaryOf, LOG_FORMAT } from './branch-reads.ts'
import { branchStatus, sizeText } from './branch-review.ts'
import type { Branch } from './stacks.ts'

const branch: Branch = { name: 'ux/a', tip: 'f'.repeat(40), date: 0, subject: 'A', local: true, pushed: true, adds: 1, merged: false }

describe('reading a branch for review', () => {
  it('reads each commit’s body, and sums them up by their first paragraphs, newest first, once each', () => {
    expect(LOG_FORMAT).toContain('%x1e')
    const commits = parseCommits('abc\0Two\0Why two.\nMore on two.\n\nDetail.\n\x1e\ndef\0One\0\n\x1e\nghi\0Zero\0Why two.\nMore on two.\x1e\n')
    expect(commits).toEqual([
      { sha: 'abc', subject: 'Two', body: 'Why two.\nMore on two.\n\nDetail.' },
      { sha: 'def', subject: 'One', body: '' },
      { sha: 'ghi', subject: 'Zero', body: 'Why two.\nMore on two.' },
    ])
    expect(summaryOf(commits)).toBe('Why two. More on two.')
    // The old one-line form still reads.
    expect(parseCommits('abc\0Two\ndef\0One\n')).toEqual([
      { sha: 'abc', subject: 'Two' },
      { sha: 'def', subject: 'One' },
    ])
    expect(summaryOf([{ sha: 'a', subject: 'x', body: 'word '.repeat(200) }]).length).toBeLessThanOrEqual(601)
  })

  it('cuts a whole diff into each file’s part: changed, renamed, deleted, binary and a name with spaces', () => {
    const text = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1..2 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      'diff --git a/old.ts b/new.ts',
      'similarity index 90%',
      'rename from old.ts',
      'rename to new.ts',
      'diff --git a/gone.txt b/gone.txt',
      'deleted file mode 100644',
      '--- a/gone.txt',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-bye',
      'diff --git a/logo.png b/logo.png',
      'Binary files a/logo.png and b/logo.png differ',
      'diff --git a/my file.md b/my file.md',
      '--- a/my file.md\t',
      '+++ b/my file.md\t',
      '@@ -1 +1 @@',
      '-x',
      '+y',
      '',
    ].join('\n')
    const parts = splitDiff(text)
    expect([...parts.keys()]).toEqual(['src/a.ts', 'new.ts', 'gone.txt', 'logo.png', 'my file.md'])
    expect(parts.get('src/a.ts')).toContain('+b')
    expect(parts.get('src/a.ts')).not.toContain('rename')
    expect(pathOfPart('diff --git "a/q\\"x" "b/q\\"x"\n--- "a/q\\"x"\n+++ "b/q\\"x"\n')).toBe('q"x')
  })

  it('says what a branch needs first: a clash, failing checks, then not pushed', () => {
    expect(branchStatus(branch, {})).toEqual({ text: 'Ready', tone: 'success' })
    expect(branchStatus({ ...branch, pushed: false }, {}).text).toBe('Not pushed')
    expect(branchStatus({ ...branch, ahead: 2 }, {}).text).toBe('Not pushed')
    const pr = { number: 1, title: 't', url: 'u', checks: 'failing' as const }
    expect(branchStatus({ ...branch, pushed: false }, { pr }).text).toBe('Checks failing')
    expect(branchStatus(branch, { pr, clash: true, below: 'ux/base' })).toMatchObject({ text: 'Clashes', tone: 'error', hint: expect.stringContaining('ux/base') })
    expect(branchStatus({ ...branch, merged: true }, { clash: true, baseName: 'trunk' }).text).toBe('Already in trunk')
    expect(sizeText({ commits: [{ sha: 'a', subject: 'x' }], more: 2, files: [{ path: 'a', added: 3, removed: 1 }, { path: 'b', binary: true }] })).toBe('2 files · +3 −1 · 3 commits')
  })
})
