/**
 * Parser for the TOS application language file (`<appid>.lang`).
 *
 * The language file is an INI-like document: a bracketed language section
 * followed by `key = "value"` entries. Both the packaging build and the
 * package verification read this file, so the parser lives here to make sure
 * they can never disagree about what the file contains.
 */

/**
 * Parse a language file into a map of language section to its entries.
 */
export function parseLang(content) {
  const sections = new Map()
  let current = undefined
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const section = line.match(/^\[([^\]]+)\]$/)
    if (section) {
      current = section[1]
      sections.set(current, {})
      continue
    }
    if (!current) continue
    const entry = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!entry) continue
    let value = entry[2].trim()
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
      value = value.slice(1, -1)
    sections.get(current)[entry[1]] = value
  }
  return sections
}

/**
 * Read the display name declared for one language.
 *
 * The platform treats the application name as a proper noun in most cases, so
 * the English section is the reference for the name used across the package.
 */
export function langDisplayName(content, language = 'en-us') {
  const sections = parseLang(content)
  const section = sections.get(language)
  const name = section?.name?.trim()
  if (!name)
    throw new Error(`the language file has no name for ${language}`)
  return name
}
