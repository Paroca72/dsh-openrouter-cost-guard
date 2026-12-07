import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The GUI's plugin lists read display fields the Host resolves from exported
// resources, never from evaluated plugin code (see DSH's package manifest
// contract): `<pkg>/locale/<lang>.json` -> `meta.title` / `meta.description`,
// and the package `icon` field or `<pkg>/icon`. A package that stops exporting
// them silently falls back to its technical name in Settings.
const root = new URL('../', import.meta.url)
const read = name => JSON.parse(readFileSync(new URL(name, root), 'utf8'))
const manifest = read('package.json')

test('display metadata stays exported for the Host resolver', () => {
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  assert.equal(manifest.icon, './icon.svg')
  assert.ok(manifest.files.includes('locale/*.json'))
  assert.ok(manifest.files.includes('icon.svg'))
})

test('every locale declares the plugin name and its summary', () => {
  for (const file of ['locale/en.json', 'locale/it.json']) {
    const { meta } = read(file)
    assert.ok(meta, `${file}: meta block missing`)
    assert.equal(typeof meta.title, 'string', `${file}: meta.title`)
    assert.notEqual(meta.title.trim(), '', `${file}: meta.title is empty`)
    assert.equal(typeof meta.description, 'string', `${file}: meta.description`)
    assert.notEqual(meta.description.trim(), '', `${file}: meta.description is empty`)
  }
})

test('the plugin name is a name, not a translation', () => {
  const titles = ['locale/en.json', 'locale/it.json'].map(file => read(file).meta.title)
  assert.deepEqual(new Set(titles), new Set(['OpenRouter Cost Guard']))
})
