import type { Request, Response } from '@salplabs/protocol'
import { SERVICE_ROUTES } from '@salplabs/protocol'

export type ServiceClient = {
  readonly transport: ServiceTransport
  /** Send a request and get back its response payload, typed per `SERVICE_ROUTES`. */
  request<K extends Request>(req: K, signal?: AbortSignal): Promise<ResponseFor<K>>
}

/** Shared typed client for every host transport (desktop Tauri, browser WASM, tests). */
export function createServiceClient(transport: ServiceTransport): ServiceClient {
  return {
    transport,
    request: (req, signal) => request(transport, req, signal)
  }
}

/** Keep wire discriminators out of the public filesystem/editor facade DTOs. */
export function servicePayload<T extends { type: string }>(response: T): Omit<T, 'type'> {
  const { type: _type, ...payload } = response
  return payload
}

export type { Request }

type Domain = Request['domain']
type DomainResponse<D extends Domain> = Extract<Response, { domain: D }>['response']
type Routes = typeof SERVICE_ROUTES
type Accepted<D extends Domain, T> = T extends keyof Routes[D]
  ? Routes[D][T] extends readonly (infer A)[]
    ? A
    : never
  : never

/** The response payload a request is answered with, per `SERVICE_ROUTES`. */
export type ResponseFor<K extends Request> = K extends {
  domain: infer D extends Domain
  request: { type: infer T }
}
  ? Extract<DomainResponse<D>, { type: Accepted<D, T> }>
  : never

export interface ServiceTransport {
  invoke(request: Request, signal?: AbortSignal): Promise<Response>
}

/** Send `req` and return its response payload, checked against `SERVICE_ROUTES`. */
export async function request<K extends Request>(
  transport: ServiceTransport,
  req: K,
  signal?: AbortSignal
): Promise<ResponseFor<K>> {
  signal?.throwIfAborted()
  const response = await (signal ? transport.invoke(req, signal) : transport.invoke(req))
  const routes: Record<string, Record<string, readonly string[]>> = SERVICE_ROUTES
  const expected = routes[req.domain]?.[req.request.type] ?? []
  if (response.domain !== req.domain || !expected.includes(response.response.type)) {
    throw new Error(
      `service answered ${req.domain}/${req.request.type} with ${response.domain}/${response.response.type}`
    )
  }
  return response.response as ResponseFor<K>
}
