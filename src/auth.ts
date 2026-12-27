import { randomUUID } from "node:crypto"
import { chmod, readFile, rename, rm, writeFile } from "node:fs/promises"
import { isDeepStrictEqual } from "node:util"
import { DatabaseSync } from "node:sqlite"
import type { OpenCode } from "@opencode/sdk"

type CredentialClient = OpenCode.Interface["credential"]
type CredentialValue = Parameters<CredentialClient["create"]>[0]["value"]
type SDKKey = Extract<CredentialValue, { type: "key" }>
type Key = SDKKey & { configuration?: SDKKey["metadata"] }
type Credential = Exclude<CredentialValue, { type: "key" }> | Key
export type Auth = Record<string, Credential>
type NativeEntry = { integrationID: string; active: boolean; value: Credential; id: string; label: string }
export type AuthDocument = { auth: Auth; entries?: NativeEntry[] }

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)

function parseJSON(source: string): unknown {
  try { return JSON.parse(source) } catch { throw new Error("Invalid auth JSON") }
}

/** Select only explicitly requested accounts from `opencode auth export`. */
export function importAuth(source: string, integrations: readonly string[]): Auth {
  const entries = parseJSON(source)
  if (!Array.isArray(entries) || !entries.every(object)) throw new Error("Expected an OpenCode auth export array")
  return selectActive(entries, integrations)
}

function selectActive(entries: Record<string, unknown>[], integrations: readonly string[]) {
  const selected = Object.fromEntries(integrations.map((id) => {
    const active = entries.filter((entry) => entry.integrationID === id && entry.active === true)
    if (active.length !== 1) throw new Error(`Expected exactly one active credential for ${id}`)
    return [id, active[0]!.value]
  }))
  return validateAuth(selected)
}

/** One active credential per integration, keyed by OpenCode integration ID. */
export function parseAuth(source: string): Auth {
  return parseDocument(source).auth
}

export function parseDocument(source: string): AuthDocument {
  const parsed = parseJSON(source)
  if (!Array.isArray(parsed)) return { auth: validateAuth(parsed) }
  const entries = parsed.map((entry): NativeEntry => {
    if (!object(entry) || typeof entry.integrationID !== "string" || typeof entry.active !== "boolean" ||
      typeof entry.id !== "string" || typeof entry.label !== "string")
      throw new Error("Invalid OpenCode credential entry")
    if (!entry.active) validateAuth({ [entry.integrationID]: entry.value })
    return entry as NativeEntry
  })
  const ids = [...new Set(entries.map((entry) => entry.integrationID))]
  return { auth: selectActive(entries, ids), entries }
}

function validateAuth(parsed: unknown): Auth {
  if (!object(parsed) || !Object.keys(parsed).length) throw new Error("Expected auth JSON keyed by integration ID")
  return Object.fromEntries(Object.entries(parsed).map(([integrationID, input]) => {
    if (!integrationID.trim() || !object(input)) throw new Error(`Invalid credential for ${integrationID}`)
    const value = { ...input }
    const legacy = integrationID === "openai" && value.type === "oauth" && value.methodID === undefined &&
      (value.accountId === undefined || typeof value.accountId === "string")
    if (legacy) {
      value.methodID = "chatgpt-browser"
      if (value.accountId) value.metadata = { accountID: value.accountId }
      delete value.accountId
    }
    if (value.metadata !== undefined && !object(value.metadata)) throw new Error(`Invalid metadata for ${integrationID}`)
    if (value.type === "oauth") {
      if (Object.keys(value).some((field) => !["type", "methodID", "access", "refresh", "expires", "metadata"].includes(field)) ||
        typeof value.methodID !== "string" || !value.methodID || typeof value.access !== "string" || !value.access ||
        typeof value.refresh !== "string" || typeof value.expires !== "number" ||
        !Number.isSafeInteger(value.expires) || value.expires < 0)
        throw new Error(`Invalid OAuth credential for ${integrationID} (methodID, access, refresh and expires are required)`)
      return [integrationID, value as Credential]
    }
    if (value.type === "key") {
      if (Object.keys(value).some((field) => !["type", "key", "metadata", "configuration"].includes(field)) ||
        typeof value.key !== "string" || !value.key || (value.configuration !== undefined && !object(value.configuration)))
        throw new Error(`Invalid key credential for ${integrationID}`)
      return [integrationID, value as Key]
    }
    if (value.type === "external") {
      if (Object.keys(value).some((field) => !["type", "methodID", "metadata"].includes(field)) ||
        typeof value.methodID !== "string" || !value.methodID)
        throw new Error(`Invalid external credential for ${integrationID} (methodID is required)`)
      return [integrationID, value as Credential]
    }
    throw new Error(`Unsupported credential type for ${integrationID}`)
  }))
}

export async function seedAuth(client: CredentialClient, auth: Auth, signal?: AbortSignal) {
  for (const [integrationID, value] of Object.entries(auth)) {
    await client.create({ integrationID, label: integrationID, value: currentCredential(value), activate: true }, { signal })
  }
}

function currentCredential(value: Credential): CredentialValue {
  if (value.type !== "key" || value.configuration === undefined) return value
  const { configuration, ...key } = value
  // OpenCode now keeps setup-form answers in metadata. Legacy answers take precedence.
  return { ...key, metadata: { ...key.metadata, ...configuration } }
}

export function getAuth(path: string, integrations: ReadonlyArray<string>): Auth {
  const reader = openAuthReader(path, integrations)
  try { return reader.read() } finally { reader.close() }
}

/** Keep one read-only connection for synchronous, pre-output token masking. */
export function openAuthReader(path: string, integrations: ReadonlyArray<string>) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    // Match OpenCode's preferred connection: active first, then newest.
    const query = db.prepare("SELECT value FROM credential WHERE integration_id = ? ORDER BY active DESC, time_created DESC, id DESC LIMIT 1")
    return {
      read(allowMissing = false): Auth {
        const result: Auth = Object.create(null)
        for (const integrationID of integrations) {
          const row = query.get(integrationID) as { value: string } | undefined
          if (!row) {
            if (allowMissing) continue
            throw new Error(`Credential missing after run: ${integrationID}`)
          }
          Object.defineProperty(result, integrationID, { value: JSON.parse(row.value), enumerable: true, configurable: true, writable: true })
        }
        if (allowMissing && !Object.keys(result).length) return result
        return parseAuth(JSON.stringify(result))
      },
      close() { db.close() },
    }
  } catch (error) {
    db.close()
    throw error
  }
}

function sameCredential(a: Credential, b: Credential) {
  return isDeepStrictEqual(currentCredential(a), currentCredential(b))
}

// Apply only the rotations made by this run to the latest on-disk accounts.
function mergeRefresh(source: AuthDocument, refreshed: Auth, current: AuthDocument): Auth {
  if (!!source.entries !== !!current.entries) throw new Error("Auth file format changed during the run")
  const auth = { ...current.auth }
  for (const [id, before] of Object.entries(source.auth)) {
    const after = refreshed[id]
    if (!after) throw new Error(`Missing refreshed credential for ${id}`)
    if (sameCredential(before, after)) continue
    const activeID = (doc: AuthDocument) => doc.entries?.find(entry => entry.integrationID === id && entry.active)?.id
    const latest = current.auth[id]
    if (activeID(source) !== activeID(current) || !latest ||
      (!sameCredential(before, latest) && !sameCredential(after, latest)))
      throw new Error(`Credential for ${id} changed during the run; refusing to overwrite it`)
    auth[id] = after
  }
  return auth
}

/** Write a new secret file atomically with owner-only permissions. */
export async function saveAuth(path: string, auth: Auth, source?: AuthDocument, inPlace = false) {
  const existing = await loadDocument(path, true)
  if (inPlace && source) {
    if (!existing) throw new Error("Auth file was removed during the run")
    auth = mergeRefresh(source, auth, existing)
    source = existing
  }
  const current = existing?.auth
  const entries = source?.entries?.map((entry) => {
    if (!entry.active) return entry
    const value = auth[entry.integrationID]
    if (!value) throw new Error(`Missing refreshed credential for ${entry.integrationID}`)
    return sameCredential(source.auth[entry.integrationID]!, value)
      ? entry : { ...entry, value }
  })
  if (existing?.entries && !entries) throw new Error("Refusing to replace a native export with CI credentials; use a different output path")
  const unchanged = entries
    ? isDeepStrictEqual(existing?.entries, entries)
    : current && Object.keys(current).length === Object.keys(auth).length &&
      Object.entries(current).every(([id, value]) => auth[id] && sameCredential(value, auth[id]))
  if (unchanged) {
    await chmod(path, 0o600)
    return
  }
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(entries ?? auth) + "\n", { mode: 0o600, flag: "wx" })
    if (inPlace && !isDeepStrictEqual(existing, await loadDocument(path, true)))
      throw new Error("Auth file changed during write-back; refusing to overwrite it")
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

export async function loadAuthIfExists(path: string) {
  return (await loadDocument(path, true))?.auth
}

export async function loadDocument(path: string, optional = false) {
  try { return parseDocument(await readFile(path, "utf8")) } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}
