import type { OpenCode } from "@opencode/sdk"

export async function listModels(
  client: Pick<OpenCode.Interface, "model">,
  options: { directory: string; provider?: string; json?: boolean; signal?: AbortSignal },
) {
  const location = { directory: options.directory }
  const request = { signal: options.signal }
  const result = await client.model.list({ location }, request)
  const models = result.data
    .filter((model) => !options.provider || model.providerID === options.provider)
    // Do not dump provider settings, headers, or bodies: they can contain secrets.
    .map((model) => ({ id: `${model.providerID}/${model.id}`, name: model.name }))
    .sort((a, b) => a.id.localeCompare(b.id))
  if (options.json) return `${JSON.stringify(models, null, 2)}\n`
  return models.map((model) => `${model.id}\n`).join("")
}
