import { readFile } from 'node:fs/promises'
import { dirname, relative, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'lightningcss'
import { Rolldown } from 'tsdown'
import manifest from '../package.json' with { type: 'json' }

export const CLIENT_ID = manifest.name
/** Host-provided client modules; must stay within the DSH web shell's platform modules. */
export const CLIENT_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
]

export const CLIENT_STYLE_MARKER = '/* __DSH_CLIENT_META__ */'

const PACKAGE_ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), '..')
const REQUESTED_EXTERNALS = new Set(CLIENT_EXTERNALS)
const CSS_VIRTUAL_PREFIX = '\0dsh-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'

export function isClientExternal(specifier: string): boolean {
  return REQUESTED_EXTERNALS.has(specifier.replace(/\/client$/, ''))
}

interface CompiledStyle {
  readonly path: string
  readonly text: string
}

export function createCssModulesPlugin() {
  const styles = new Map<string, CompiledStyle>()

  return {
    name: 'dsh-css-modules-inline',
    resolveId(source: string, importer: string | undefined) {
      if (!source.endsWith('.module.css')) return null
      const absolute = importer === undefined ? source : resolvePath(dirname(importer), source)
      return CSS_VIRTUAL_PREFIX + absolute + CSS_VIRTUAL_SUFFIX
    },
    async load(this: { addWatchFile(path: string): void }, virtualId: string) {
      if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
      const fileId = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      this.addWatchFile(fileId)
      const source = await readFile(fileId)
      const { code, exports: cssExports } = transform({
        filename: fileId,
        code: source,
        cssModules: { pattern: 'dshm_[hash]_[local]' },
        minify: true,
      })
      const classMap: Record<string, string> = {}
      for (const [local, value] of Object.entries(cssExports ?? {}).sort(([left], [right]) => left.localeCompare(right))) {
        classMap[local] = value.name
      }
      styles.set(virtualId, {
        path: relative(PACKAGE_ROOT, fileId).replaceAll('\\', '/'),
        text: code.toString(),
      })
      return `export default ${JSON.stringify(classMap)};`
    },
    renderChunk(code: string, chunk: { modules: Record<string, unknown> }) {
      const markerIndex = code.indexOf(CLIENT_STYLE_MARKER)
      if (markerIndex < 0 || code.indexOf(CLIENT_STYLE_MARKER, markerIndex + CLIENT_STYLE_MARKER.length) !== -1) {
        throw new Error(`dsh-css-modules-inline: missing or repeated meta marker in client chunk`)
      }
      const chunkStyles: CompiledStyle[] = []
      for (const moduleId of Object.keys(chunk.modules)) {
        const compiled = styles.get(moduleId)
        if (compiled !== undefined) chunkStyles.push(compiled)
      }
      chunkStyles.sort((left, right) => left.path.localeCompare(right.path))
      const entries = chunkStyles.map(style => `${JSON.stringify(style.path)}: { text: () => ${JSON.stringify(style.text)} }`).join(',')
      const insertion = chunkStyles.length === 0 ? '' : `, meta: () => ({ stylesheets: {${entries}} })`
      const output = new Rolldown.RolldownMagicString(code)
      output.overwrite(markerIndex, markerIndex + CLIENT_STYLE_MARKER.length, insertion)
      return output
    },
  }
}

export const cssModulesPlugin = createCssModulesPlugin()
