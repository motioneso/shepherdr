import { expect, test } from 'bun:test'
import { reloadsFor } from './reload.ts'

test('a page on an older build reloads for the served one', () => {
  expect(reloadsFor('assets/index-Old.js', 'assets/index-New.js', null)).toBe(true)
})

test('the same build, an unknown one or the dev server: no reload', () => {
  expect(reloadsFor('assets/index-New.js', 'assets/index-New.js', null)).toBe(false)
  expect(reloadsFor('assets/index-Old.js', undefined, null)).toBe(false)
  expect(reloadsFor('assets/index-Old.js', '', null)).toBe(false)
  expect(reloadsFor('', 'assets/index-New.js', null)).toBe(false)
})

test('once per served build: still different after reloading for it, the page stays put', () => {
  expect(reloadsFor('assets/index-Old.js', 'assets/index-New.js', 'assets/index-New.js')).toBe(false)
  expect(reloadsFor('assets/index-Old.js', 'assets/index-Newer.js', 'assets/index-New.js')).toBe(true)
})
