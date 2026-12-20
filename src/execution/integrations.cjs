// Shared by electron-builder and the bundled SSH deployer. The manifest is
// local to the agent installation, never the project opened by the user.
const fs = require('node:fs')
const path = require('node:path')

// Source checkouts keep the manifest and implementations together. Installed
// apps and remote workers only have the staged integrations/ runtime tree.
function integrationRoot(root) {
  const source = path.join(root, 'enterprise')
  const stat = fs.lstatSync(source, { throwIfNoEntry: false })
  if (!stat) return root
  if (!stat.isDirectory())
    throw new Error('Expected a real enterprise directory')
  return source
}

function directoryNames(value) {
  if (
    !Array.isArray(value) ||
    value.some(
      name =>
        typeof name !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name) ||
        /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name),
    ) ||
    new Set(value.map(name => name.toLowerCase())).size !== value.length
  )
    throw new Error(
      'Invalid integration directory list in integrations/private.json',
    )
  return value
}

/** @returns {{ directories: string[], sshDirectories: string[] }} */
function readIntegrationManifest(root) {
  const dir = path.join(integrationRoot(root), 'integrations')
  const empty = { directories: [], sshDirectories: [] }
  const parent = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (!parent) return empty
  if (!parent.isDirectory())
    throw new Error('Expected a real integrations directory')
  const file = path.join(dir, 'private.json')
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return empty
  if (!stat.isFile())
    throw new Error('Expected a regular integrations/private.json')
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
  const directories = directoryNames(manifest?.directories)
  const { sshDirectories: uploads = [] } = manifest
  const sshDirectories = directoryNames(uploads)
  if (sshDirectories.some(name => !directories.includes(name)))
    throw new Error(
      'sshDirectories must be a subset of approved integration directories',
    )
  return { directories, sshDirectories }
}

// Build the same runtime-only tree for packaging and scp. Never recursively
// upload the source directory (it can contain development files or symlinks).
function stageIntegration(root, name, destination) {
  const source = path.join(integrationRoot(root), 'integrations', name)
  const target = path.join(destination, name)
  if (!fs.lstatSync(path.dirname(source)).isDirectory())
    throw new Error('Expected a real integrations directory')
  fs.cpSync(source, target, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter(file) {
      const stat = fs.lstatSync(file)
      if (stat.isSymbolicLink())
        throw new Error('Integration symlinks are not supported')
      if (file === source) return stat.isDirectory()
      const base = path.basename(file)
      if (base.startsWith('.')) return false
      if (stat.isDirectory())
        return !/^(?:node_modules|scripts|tests?|specs?|__tests__|__mocks__|__fixtures__|fixtures|coverage|docs|examples)$/i.test(
          base,
        )
      return (
        stat.isFile() &&
        !/(?:^|[._-])(?:test|spec)[._-]/i.test(base) &&
        (base === 'package.json' || /\.(?:[cm]?js|java)$/.test(base))
      )
    },
  })
  if (
    !fs
      .lstatSync(path.join(target, 'index.js'), { throwIfNoEntry: false })
      ?.isFile()
  )
    throw new Error(`Missing integration entry point: ${name}/index.js`)
  return target
}

module.exports = { integrationRoot, readIntegrationManifest, stageIntegration }
