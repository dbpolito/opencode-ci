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

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)

/** One active credential per integration, keyed by OpenCode integration ID. */
export function parseAuth(source: string): Auth {
  let parsed: unknown
  try { parsed = JSON.parse(source) } catch { throw new Error("Invalid auth JSON") }
  if (!object(parsed) || !Object.keys(parsed).length) throw new Error("Expected auth JSON keyed by integration ID")
  return Object.fromEntries(Object.entries(parsed).map(([integrationID, input]) => {
    if (!integrationID.trim() || !object(input)) throw new Error(`Invalid credential for ${integrationID}`)
    const value = input as Record<string, unknown>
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

/** Write a new secret file atomically with owner-only permissions. */
export async function saveAuth(path: string, auth: Auth) {
  const current = await loadAuthIfExists(path)
  if (current && Object.keys(current).length === Object.keys(auth).length &&
    Object.entries(current).every(([id, value]) => auth[id] && isDeepStrictEqual(currentCredential(value), currentCredential(auth[id])))) {
    await chmod(path, 0o600)
    return
  }
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(auth) + "\n", { mode: 0o600, flag: "wx" })
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

export async function loadAuth(path: string) {
  return parseAuth(await readFile(path, "utf8"))
}

export async function loadAuthIfExists(path: string) {
  try { return await loadAuth(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}
