import { readFileSync, existsSync } from 'fs'
import { join } from 'path'

export function loadTemplate(filename: string): string {
  const fromAssets = join(process.cwd(), 'assets', 'morning-report', 'default-templates', filename)
  if (existsSync(fromAssets)) return readFileSync(fromAssets, 'utf-8')
  return readFileSync(join(process.cwd(), 'data', 'morning-report', 'default-templates', filename), 'utf-8')
}
