import * as path from 'node:path'

function localPath(value) {
  // Drive-qualified paths only on Windows: no UNC shares or device paths.
  return (
    typeof value === 'string' &&
    !value.includes('\0') &&
    (process.platform === 'win32'
      ? /^[a-z]:[\\/]/i.test(value)
      : path.isAbsolute(value))
  )
}

export async function projectFolderPath(cwd, fs) {
  if (!localPath(cwd)) throw new Error('Expected an absolute local folder')
  const folder = await fs.realpath(cwd)
  if (!localPath(folder) || !(await fs.stat(folder)).isDirectory())
    throw new Error('Not a project folder')
  // Keep directory semantics when handing the resolved target to the OS.
  return folder.endsWith(path.sep) ? folder : folder + path.sep
}
