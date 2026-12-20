/**
 * dsh-context-selfedit compaction gate.
 *
 * DSH's Web presets embed their own nested `compaction-basic` and
 * `command-compact` rows. A profile patch cannot address nested rows by id, so
 * this companion entry disables them at config resolution time and makes the
 * four Web presets wait for this service before they activate. With native
 * summarization and /compact disabled, automatic context management belongs to
 * dsh-context-selfedit's request-level chain marker. The durable session log
 * (and its original text) is left untouched, so removing this bundle patch
 * restores stock DSH behaviour.
 */
export const name = 'context-selfedit-compaction-gate'
export const inject = []

/** Service token the Web presets inject. */
export const COMPACTION_POLICY_SERVICE = 'contextSelfEditCompactionPolicy'

const NATIVE_COMPACTION_PACKAGES = new Set([
  '@deepseek-ai/dsh-compaction-basic',
  '@deepseek-ai/dsh-command-compact',
])

/**
 * Recursively disable every native compaction row in a plugin list (including
 * rows nested inside `cordis:group` entries). Pure: returns the original
 * array/object when nothing needed changing.
 */
export function disableNativeCompactionRows(rows) {
  if (!Array.isArray(rows)) return rows
  let changed = false
  const next = rows.map((row) => {
    if (row === null || typeof row !== 'object') return row
    if (NATIVE_COMPACTION_PACKAGES.has(row.name)) {
      if (row.disabled === true) return row
      changed = true
      return { ...row, disabled: true }
    }
    if (row.group === true && Array.isArray(row.config)) {
      const nested = disableNativeCompactionRows(row.config)
      if (nested !== row.config) {
        changed = true
        return { ...row, config: nested }
      }
    }
    return row
  })
  return changed ? next : rows
}

/** Apply `disableNativeCompactionRows` to a resolved Cordis plugin config. */
export function disableNativeCompactionConfig(config) {
  if (config === null || typeof config !== 'object' || !Array.isArray(config.plugins)) return config
  const plugins = disableNativeCompactionRows(config.plugins)
  return plugins === config.plugins ? config : { ...config, plugins }
}

/** Disable native compaction in a runtime agent-preset definition. */
export function disableNativeCompactionDefinition(definition) {
  if (definition === null || typeof definition !== 'object' || !Array.isArray(definition.plugins)) return definition
  const plugins = disableNativeCompactionRows(definition.plugins)
  return plugins === definition.plugins ? definition : { ...definition, plugins }
}

function presetRegistryOf(ctx) {
  try {
    const direct = ctx.agentPresets
    if (direct !== undefined) return direct
  } catch {}
  try {
    if (typeof ctx.get === 'function') {
      const candidate = ctx.get('agentPresets')
      if (candidate !== null && typeof candidate === 'object') return candidate
    }
  } catch {}
  return undefined
}

export function apply(ctx) {
  // Every resolved entry config passes through this hook. Returning a shallow
  // copy with disabled nested rows leaves the user's profile files untouched.
  ctx.on('internal/config', function contextManagerCompactionGate(fiber, next) {
    return disableNativeCompactionConfig(next())
  }, { global: true })

  // The Web presets inject this service, so they cannot start before this
  // hook is installed. This is the load-order guarantee that the nested rows
  // are disabled before the preset builds its agent runtime.
  try {
    ctx.reflect?.provide?.(COMPACTION_POLICY_SERVICE, Object.freeze({ owner: 'dsh-context-selfedit', purpose: 'disable-native-compaction' }))
  } catch {
    // The internal/config hook and the top-level bundle patch still apply on
    // DSH versions without ctx.reflect.provide.
  }

  // Presets registered after load receive the same treatment at register().
  const registry = presetRegistryOf(ctx)
  if (registry === undefined || typeof registry.register !== 'function') return
  const mark = Symbol.for('dsh-context-selfedit.nativeCompactionGateWrapped')
  if (registry[mark] === true) return
  const original = registry.register
  registry.register = function registerWithContextManagerCompactionGate(definition) {
    return original.call(this, disableNativeCompactionDefinition(definition))
  }
  registry[mark] = true
}
